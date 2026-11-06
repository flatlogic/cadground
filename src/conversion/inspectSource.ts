import { open, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type {
  ConversionBounds,
  ConversionDimension,
  PointCloudSourceFormat,
} from "./types";

export const SUPPORTED_POINT_CLOUD_INPUT_EXTENSIONS = [
  ".pcd",
  ".ply",
  ".glb",
  ".e57",
  ".las",
  ".laz",
  ".rwp",
  ".rwcx",
  ".db1",
  ".dmt",
  ".lay",
  ".zip",
] as const;

const REALWORKS_EXTENSIONS = new Set([
  ".rwp",
  ".rwcx",
  ".db1",
  ".dmt",
  ".lay",
]);

export interface BasicSourceInspection {
  pointCount?: number;
  dimensions: ConversionDimension[];
  bounds?: ConversionBounds;
  metadata: Record<string, unknown>;
}

export const sourceFormatForPath = (path: string): PointCloudSourceFormat => {
  const extension = extname(path).toLowerCase();
  switch (extension) {
    case ".pcd":
      return "PCD";
    case ".ply":
      return "PLY";
    case ".glb":
      return "GLB";
    case ".e57":
      return "E57";
    case ".las":
      return "LAS";
    case ".laz":
      return "LAZ";
    case ".zip":
      return "ARCHIVE";
    default:
      return REALWORKS_EXTENSIONS.has(extension)
        ? "REALWORKS"
        : "UNKNOWN";
  }
};

interface GlbAccessor {
  componentType?: number;
  count?: number;
  type?: string;
}

interface GlbPrimitive {
  attributes?: Record<string, number>;
  indices?: number;
  mode?: number;
}

interface GlbDocument {
  asset?: {
    version?: string;
    generator?: string;
  };
  scene?: number;
  scenes?: Array<{ nodes?: number[] }>;
  nodes?: Array<{ children?: number[]; mesh?: number }>;
  meshes?: Array<{ primitives?: GlbPrimitive[] }>;
  accessors?: GlbAccessor[];
  buffers?: Array<{ uri?: string }>;
  images?: Array<{ uri?: string }>;
  materials?: unknown[];
  textures?: unknown[];
  animations?: unknown[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
}

const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;

const glbTriangleCount = (mode: number, indexCount: number): number => {
  if (mode === 4) {
    return Math.floor(indexCount / 3);
  }
  if (mode === 5 || mode === 6) {
    return Math.max(indexCount - 2, 0);
  }
  return 0;
};

const glbSceneMeshInstances = (document: GlbDocument): number[] => {
  const scenes = document.scenes ?? [];
  const nodes = document.nodes ?? [];
  const scene = scenes[document.scene ?? 0] ?? scenes[0];
  if (!scene) {
    return (document.meshes ?? []).map((_mesh, index) => index);
  }

  const meshIndices: number[] = [];
  const active = new Set<number>();
  const visit = (nodeIndex: number): void => {
    if (active.has(nodeIndex)) {
      throw new Error("The GLB scene graph contains a node cycle.");
    }
    const node = nodes[nodeIndex];
    if (!node) {
      throw new Error(`The GLB references missing node ${nodeIndex}.`);
    }
    active.add(nodeIndex);
    if (node.mesh !== undefined) {
      if (!document.meshes?.[node.mesh]) {
        throw new Error(`The GLB references missing mesh ${node.mesh}.`);
      }
      meshIndices.push(node.mesh);
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
    active.delete(nodeIndex);
  };
  for (const nodeIndex of scene.nodes ?? []) {
    visit(nodeIndex);
  }
  return meshIndices;
};

export const inspectGlb = async (
  path: string,
): Promise<BasicSourceInspection> => {
  const details = await stat(path);
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(20);
    const headerRead = await handle.read(header, 0, header.length, 0);
    if (headerRead.bytesRead !== header.length) {
      throw new Error("The GLB header is incomplete.");
    }
    if (header.readUInt32LE(0) !== GLB_MAGIC) {
      throw new Error("The GLB magic header is invalid.");
    }
    const version = header.readUInt32LE(4);
    if (version !== 2) {
      throw new Error(`Unsupported GLB version ${version}; CADground requires GLB 2.`);
    }
    const declaredLength = header.readUInt32LE(8);
    if (declaredLength !== details.size) {
      throw new Error(
        `The GLB declares ${declaredLength.toLocaleString()} bytes but contains ${details.size.toLocaleString()} bytes.`,
      );
    }
    const jsonLength = header.readUInt32LE(12);
    const jsonType = header.readUInt32LE(16);
    if (jsonType !== GLB_JSON_CHUNK) {
      throw new Error("The GLB does not begin with a JSON chunk.");
    }
    if (jsonLength < 2 || 20 + jsonLength > declaredLength) {
      throw new Error("The GLB JSON chunk length is invalid.");
    }

    const jsonBytes = Buffer.alloc(jsonLength);
    const jsonRead = await handle.read(jsonBytes, 0, jsonLength, 20);
    if (jsonRead.bytesRead !== jsonLength) {
      throw new Error("The GLB JSON chunk is incomplete.");
    }
    let document: GlbDocument;
    try {
      document = JSON.parse(
        jsonBytes.toString("utf8").replace(/[\0\x20]+$/g, ""),
      ) as GlbDocument;
    } catch (error) {
      throw new Error("The GLB JSON chunk is invalid.", { cause: error });
    }
    if (document.asset?.version !== "2.0") {
      throw new Error("The GLB asset does not declare glTF 2.0.");
    }

    const accessors = document.accessors ?? [];
    const meshInstances = glbSceneMeshInstances(document);
    const semantics = new Map<string, ConversionDimension>();
    let pointCount = 0;
    let faceCount = 0;
    let primitiveCount = 0;
    for (const meshIndex of meshInstances) {
      const mesh = document.meshes?.[meshIndex]!;
      for (const primitive of mesh.primitives ?? []) {
        const mode = primitive.mode ?? 4;
        if (mode !== 4 && mode !== 5 && mode !== 6) {
          continue;
        }
        const positionAccessorIndex = primitive.attributes?.POSITION;
        const positionAccessor =
          positionAccessorIndex === undefined
            ? undefined
            : accessors[positionAccessorIndex];
        if (!positionAccessor || !Number.isInteger(positionAccessor.count)) {
          throw new Error("A GLB triangle primitive has no valid POSITION accessor.");
        }
        primitiveCount += 1;
        pointCount += positionAccessor.count!;
        const indexAccessor =
          primitive.indices === undefined
            ? undefined
            : accessors[primitive.indices];
        if (primitive.indices !== undefined && !indexAccessor) {
          throw new Error(
            `The GLB references missing index accessor ${primitive.indices}.`,
          );
        }
        const indexCount = indexAccessor?.count ?? positionAccessor.count!;
        faceCount += glbTriangleCount(mode, indexCount);
        for (const [semantic, accessorIndex] of Object.entries(
          primitive.attributes ?? {},
        )) {
          const accessor = accessors[accessorIndex];
          if (!accessor) {
            throw new Error(
              `The GLB references missing ${semantic} accessor ${accessorIndex}.`,
            );
          }
          semantics.set(semantic, {
            sourceName: semantic,
            scalarType:
              accessor.componentType === undefined
                ? accessor.type
                : `${accessor.type ?? "SCALAR"}/${accessor.componentType}`,
            preservedInPreview: true,
          });
        }
      }
    }
    if (primitiveCount === 0 || pointCount === 0 || faceCount === 0) {
      throw new Error("The GLB contains no renderable triangle mesh.");
    }

    const externalResourceUris = [
      ...(document.buffers ?? []),
      ...(document.images ?? []),
    ]
      .map(({ uri }) => uri)
      .filter(
        (uri): uri is string =>
          typeof uri === "string" && !uri.startsWith("data:"),
      );

    return {
      pointCount,
      dimensions: [...semantics.values()],
      metadata: {
        gltfVersion: document.asset.version,
        generator: document.asset.generator,
        sceneCount: document.scenes?.length ?? 0,
        nodeCount: document.nodes?.length ?? 0,
        meshCount: document.meshes?.length ?? 0,
        meshInstanceCount: meshInstances.length,
        primitiveCount,
        faceCount,
        materialCount: document.materials?.length ?? 0,
        textureCount: document.textures?.length ?? 0,
        imageCount: document.images?.length ?? 0,
        animationCount: document.animations?.length ?? 0,
        extensionsUsed: document.extensionsUsed ?? [],
        extensionsRequired: document.extensionsRequired ?? [],
        externalResourceUris,
      },
    };
  } finally {
    await handle.close();
  }
};

export const safeUploadFilename = (value: string): string => {
  if (
    !value ||
    value.includes("\0") ||
    value.includes("/") ||
    value.includes("\\") ||
    basename(value) !== value
  ) {
    throw new Error("The point-cloud filename is invalid.");
  }
  return value;
};

const readPrefix = async (
  path: string,
  byteLength: number,
): Promise<Buffer> => {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(byteLength);
    const { bytesRead } = await handle.read(buffer, 0, byteLength, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

const PLY_TYPE_BYTES: Record<string, number> = {
  char: 1,
  int8: 1,
  int8_t: 1,
  uchar: 1,
  uint8: 1,
  uint8_t: 1,
  short: 2,
  int16: 2,
  int16_t: 2,
  ushort: 2,
  uint16: 2,
  uint16_t: 2,
  int: 4,
  int32: 4,
  int32_t: 4,
  uint: 4,
  uint32: 4,
  uint32_t: 4,
  float: 4,
  float32: 4,
  double: 8,
  float64: 8,
};

export const inspectPly = async (
  path: string,
): Promise<BasicSourceInspection> => {
  const prefix = await readPrefix(path, 1024 * 1024);
  const headerEnd = prefix.indexOf(Buffer.from("end_header"));
  if (headerEnd < 0) {
    throw new Error("The PLY header is missing end_header.");
  }
  const header = prefix
    .subarray(0, headerEnd + "end_header".length)
    .toString("ascii");
  const lines = header.split(/\r?\n/);
  let currentElement = "";
  let pointCount: number | undefined;
  let faceCount = 0;
  const dimensions: ConversionDimension[] = [];
  const comments: string[] = [];
  let encoding = "";

  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens[0] === "format") {
      encoding = tokens[1] ?? "";
    } else if (tokens[0] === "comment") {
      comments.push(line.trim().slice("comment".length).trim());
    } else if (tokens[0] === "element") {
      currentElement = tokens[1] ?? "";
      const count = Number(tokens[2]);
      if (currentElement === "vertex" && Number.isFinite(count)) {
        pointCount = count;
      } else if (currentElement === "face" && Number.isFinite(count)) {
        faceCount = count;
      }
    } else if (
      tokens[0] === "property" &&
      currentElement === "vertex" &&
      tokens[1] !== "list" &&
      tokens[1] &&
      tokens[2]
    ) {
      dimensions.push({
        sourceName: tokens[2],
        scalarType: tokens[1],
        byteSize: PLY_TYPE_BYTES[tokens[1]],
        preservedInPreview: true,
      });
    }
  }

  return {
    pointCount,
    dimensions,
    metadata: {
      encoding,
      faceCount,
      comments,
      rawHeader: header,
    },
  };
};

export const inspectPcd = async (
  path: string,
): Promise<BasicSourceInspection> => {
  const prefix = await readPrefix(path, 1024 * 1024);
  const text = prefix.toString("ascii");
  const dataMatch = /^DATA\s+(\S+)\s*$/im.exec(text);
  if (!dataMatch || dataMatch.index === undefined) {
    throw new Error("The PCD header is missing a DATA declaration.");
  }
  const dataLineEnd = text.indexOf("\n", dataMatch.index);
  const header = text.slice(
    0,
    dataLineEnd >= 0 ? dataLineEnd : dataMatch.index + dataMatch[0].length,
  );
  const values = new Map<string, string[]>();
  for (const line of header.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const [key, ...rest] = trimmed.split(/\s+/);
    if (key) {
      values.set(key.toUpperCase(), rest);
    }
  }

  const fields = values.get("FIELDS") ?? values.get("COLUMNS") ?? [];
  const sizes = values.get("SIZE") ?? [];
  const types = values.get("TYPE") ?? [];
  const counts = values.get("COUNT") ?? [];
  const dimensions = fields.map((field, index) => {
    const count = Number(counts[index] ?? 1);
    const type = types[index] ?? "?";
    const size = Number(sizes[index]);
    return {
      sourceName: field,
      scalarType: `${type}${Number.isFinite(size) ? size * 8 : ""}`,
      byteSize: Number.isFinite(size) ? size : undefined,
      preservedInPreview: true,
      note: count > 1 ? `Vector field with COUNT ${count}.` : undefined,
    } satisfies ConversionDimension;
  });
  const pointCount = Number(values.get("POINTS")?.[0]);
  const width = Number(values.get("WIDTH")?.[0]);
  const height = Number(values.get("HEIGHT")?.[0]);

  return {
    pointCount: Number.isFinite(pointCount)
      ? pointCount
      : Number.isFinite(width) && Number.isFinite(height)
        ? width * height
        : undefined,
    dimensions,
    metadata: {
      version: values.get("VERSION")?.[0],
      width: Number.isFinite(width) ? width : undefined,
      height: Number.isFinite(height) ? height : undefined,
      viewpoint: values.get("VIEWPOINT"),
      encoding: dataMatch[1],
      rawHeader: header,
    },
  };
};

const lasDimensions = (
  pointFormat: number,
): ConversionDimension[] => {
  const names = [
    "X",
    "Y",
    "Z",
    "Intensity",
    "ReturnNumber",
    "NumberOfReturns",
    "ScanDirectionFlag",
    "EdgeOfFlightLine",
    "Classification",
    "Synthetic",
    "KeyPoint",
    "Withheld",
    "ScanAngle",
    "UserData",
    "PointSourceId",
  ];
  if ([1, 3, 4, 5, 6, 7, 8, 9, 10].includes(pointFormat)) {
    names.push("GpsTime");
  }
  if ([2, 3, 5, 7, 8, 10].includes(pointFormat)) {
    names.push("Red", "Green", "Blue");
  }
  if ([8, 10].includes(pointFormat)) {
    names.push("Infrared");
  }
  if ([4, 5, 9, 10].includes(pointFormat)) {
    names.push(
      "WavePacketDescriptorIndex",
      "ByteOffsetToWaveformData",
      "WaveformPacketSize",
      "ReturnPointWaveformLocation",
      "Xt",
      "Yt",
      "Zt",
    );
  }
  return names.map((sourceName) => ({
    sourceName,
    preservedInPreview: false,
  }));
};

const asciiField = (
  buffer: Buffer,
  offset: number,
  length: number,
): string =>
  buffer
    .subarray(offset, offset + length)
    .toString("ascii")
    .replace(/\0+$/g, "")
    .trim();

export const inspectLasHeader = async (
  path: string,
): Promise<BasicSourceInspection> => {
  const header = await readPrefix(path, 375);
  if (header.length < 227 || header.toString("ascii", 0, 4) !== "LASF") {
    throw new Error("The LAS/LAZ header is invalid.");
  }
  const versionMajor = header.readUInt8(24);
  const versionMinor = header.readUInt8(25);
  const headerSize = header.readUInt16LE(94);
  const rawPointFormat = header.readUInt8(104);
  const pointFormat = rawPointFormat & 0x3f;
  const legacyPointCount = header.readUInt32LE(107);
  let pointCount = legacyPointCount;
  if (
    pointCount === 0 &&
    versionMajor === 1 &&
    versionMinor >= 4 &&
    header.length >= 255
  ) {
    const extended = header.readBigUInt64LE(247);
    if (extended <= BigInt(Number.MAX_SAFE_INTEGER)) {
      pointCount = Number(extended);
    }
  }
  const scale: [number, number, number] = [
    header.readDoubleLE(131),
    header.readDoubleLE(139),
    header.readDoubleLE(147),
  ];
  const offset: [number, number, number] = [
    header.readDoubleLE(155),
    header.readDoubleLE(163),
    header.readDoubleLE(171),
  ];
  const bounds: ConversionBounds = {
    min: [
      header.readDoubleLE(187),
      header.readDoubleLE(203),
      header.readDoubleLE(219),
    ],
    max: [
      header.readDoubleLE(179),
      header.readDoubleLE(195),
      header.readDoubleLE(211),
    ],
  };

  return {
    pointCount,
    dimensions: lasDimensions(pointFormat),
    bounds,
    metadata: {
      version: `${versionMajor}.${versionMinor}`,
      compressed:
        Boolean(rawPointFormat & 0x80) || extname(path).toLowerCase() === ".laz",
      pointFormat,
      pointRecordLength: header.readUInt16LE(105),
      headerSize,
      pointDataOffset: header.readUInt32LE(96),
      variableLengthRecordCount: header.readUInt32LE(100),
      fileSourceId: header.readUInt16LE(4),
      globalEncoding: header.readUInt16LE(6),
      systemIdentifier: asciiField(header, 26, 32),
      generatingSoftware: asciiField(header, 58, 32),
      creationDayOfYear: header.readUInt16LE(90),
      creationYear: header.readUInt16LE(92),
      scale,
      offset,
    },
  };
};
