import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BinaryPlyWriter,
  type PlyScalarProperty,
} from "./BinaryPlyWriter";
import type {
  ConversionBounds,
  ConversionDimension,
  PreviewCoordinateTransform,
  Vec3Tuple,
} from "./types";

type UnknownRecord = Record<string, any>;

export interface E57ExtractedArtifact {
  path: string;
  kind: "embedded-image";
  metadata: Record<string, unknown>;
}

export interface E57PreviewResult {
  pointCount: number;
  sourcePointCount: number;
  sampleStep: number;
  dimensions: ConversionDimension[];
  transform: PreviewCoordinateTransform;
  bounds?: ConversionBounds;
  scanCount: number;
  imageCount: number;
  metadata: Record<string, unknown>;
  extractedArtifacts: E57ExtractedArtifact[];
  warnings: string[];
  losses: string[];
}

interface ScanContext {
  index: number;
  scan: UnknownRecord;
  header: UnknownRecord;
  pointCount: number;
  fields: UnknownRecord;
  pose: Pose;
}

interface Pose {
  rotation: {
    w: number;
    x: number;
    y: number;
    z: number;
  };
  translation: Vec3Tuple;
}

interface E57FieldUnion {
  cartesian: boolean;
  cartesianInvalid: boolean;
  spherical: boolean;
  sphericalInvalid: boolean;
  color: boolean;
  colorInvalid: boolean;
  intensity: boolean;
  intensityInvalid: boolean;
  rowIndex: boolean;
  columnIndex: boolean;
  returnIndex: boolean;
  returnCount: boolean;
  timestamp: boolean;
  timestampInvalid: boolean;
  normals: boolean;
}

interface E57PreviewLayout {
  properties: PlyScalarProperty[];
  dimensions: ConversionDimension[];
}

let e57Initialization: Promise<void> | undefined;

const initializeE57 = async (): Promise<typeof import("e57-js")> => {
  const module = await import("e57-js");
  e57Initialization ??= module.E57.Init();
  await e57Initialization;
  return module;
};

const finite = (value: unknown, fallback = 0): number => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const prototypePropertyNames = (value: object): string[] => {
  const names = new Set<string>();
  let candidate: object | null = value;
  while (candidate) {
    for (const name of Object.getOwnPropertyNames(candidate)) {
      names.add(name);
    }
    candidate = Object.getPrototypeOf(candidate) as object | null;
  }
  return [...names];
};

const OMITTED_OBJECT_PROPERTIES = new Set([
  "$$",
  "constructor",
  "isAliasOf",
  "clone",
  "delete",
  "isDeleted",
  "deleteLater",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "__proto__",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
]);

export const plainE57Value = (
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown => {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return undefined;
  }
  if (depth >= 5 || seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry) => plainE57Value(entry, depth + 1, seen));
  }

  const vector = value as {
    size?: () => number;
    get?: (index: number) => unknown;
  };
  if (typeof vector.size === "function" && typeof vector.get === "function") {
    const length = Math.min(10_000, finite(vector.size()));
    return Array.from({ length }, (_, index) =>
      plainE57Value(vector.get!(index), depth + 1, seen),
    );
  }

  const result: Record<string, unknown> = {};
  for (const name of prototypePropertyNames(value)) {
    if (OMITTED_OBJECT_PROPERTIES.has(name)) {
      continue;
    }
    try {
      const property = (value as UnknownRecord)[name];
      if (typeof property === "function") {
        continue;
      }
      const plain = plainE57Value(property, depth + 1, seen);
      if (plain !== undefined) {
        result[name] = plain;
      }
    } catch {
      // Some optional Emscripten properties throw when absent.
    }
  }
  return result;
};

const poseFromHeader = (header: UnknownRecord): Pose => {
  const pose = header.pose as UnknownRecord | undefined;
  const rotation = pose?.rotation as UnknownRecord | undefined;
  const translation = pose?.translation as UnknownRecord | undefined;
  return {
    rotation: {
      w: finite(rotation?.w, 1),
      x: finite(rotation?.x),
      y: finite(rotation?.y),
      z: finite(rotation?.z),
    },
    translation: [
      finite(translation?.x),
      finite(translation?.y),
      finite(translation?.z),
    ],
  };
};

const rotate = (point: Vec3Tuple, pose: Pose): Vec3Tuple => {
  let {
    w,
    x,
    y,
    z,
  } = pose.rotation;
  const magnitude = Math.hypot(w, x, y, z) || 1;
  w /= magnitude;
  x /= magnitude;
  y /= magnitude;
  z /= magnitude;
  const [px, py, pz] = point;
  const ix = w * px + y * pz - z * py;
  const iy = w * py + z * px - x * pz;
  const iz = w * pz + x * py - y * px;
  const iw = -x * px - y * py - z * pz;
  return [
    ix * w + iw * -x + iy * -z - iz * -y,
    iy * w + iw * -y + iz * -x - ix * -z,
    iz * w + iw * -z + ix * -y - iy * -x,
  ];
};

const applyPose = (point: Vec3Tuple, pose: Pose): Vec3Tuple => {
  const rotated = rotate(point, pose);
  return [
    rotated[0] + pose.translation[0],
    rotated[1] + pose.translation[1],
    rotated[2] + pose.translation[2],
  ];
};

const available = (fields: UnknownRecord, name: string): boolean =>
  fields[name] === true;

const unionFields = (scans: ScanContext[]): E57FieldUnion => {
  const any = (name: string): boolean =>
    scans.some(({ fields }) => available(fields, name));
  return {
    cartesian:
      any("cartesianXField") &&
      any("cartesianYField") &&
      any("cartesianZField"),
    cartesianInvalid: any("cartesianInvalidStateField"),
    spherical:
      any("sphericalRangeField") &&
      any("sphericalAzimuthField") &&
      any("sphericalElevationField"),
    sphericalInvalid: any("sphericalInvalidStateField"),
    color:
      any("colorRedField") &&
      any("colorGreenField") &&
      any("colorBlueField"),
    colorInvalid: any("isColorInvalidField"),
    intensity: any("intensityField"),
    intensityInvalid: any("isIntensityInvalidField"),
    rowIndex: any("rowIndexField"),
    columnIndex: any("columnIndexField"),
    returnIndex: any("returnIndexField"),
    returnCount: any("returnCountField"),
    timestamp: any("timeStampField"),
    timestampInvalid: any("isTimeStampInvalidField"),
    normals:
      any("normalXField") &&
      any("normalYField") &&
      any("normalZField"),
  };
};

const makeLayout = (fields: E57FieldUnion): E57PreviewLayout => {
  const properties: PlyScalarProperty[] = [];
  const dimensions: ConversionDimension[] = [];
  const add = (
    sourceName: string,
    name: string,
    type: PlyScalarProperty["type"],
    note?: string,
  ): void => {
    properties.push({ name, type });
    const byteSize =
      type === "double"
        ? 8
        : ["float", "int", "uint"].includes(type)
          ? 4
          : ["short", "ushort"].includes(type)
            ? 2
            : 1;
    dimensions.push({
      sourceName,
      previewName: name,
      scalarType: type,
      byteSize,
      preservedInPreview: true,
      note,
    });
  };

  add("world X", "x", "float", "Localized world-space display coordinate.");
  add("world Y", "y", "float", "Localized world-space display coordinate.");
  add("world Z", "z", "float", "Localized world-space display coordinate.");
  add(
    fields.cartesian ? "cartesianX" : "derived Cartesian X",
    "source_x",
    "double",
    "Scanner-local coordinate; combine with the manifest scan pose.",
  );
  add(
    fields.cartesian ? "cartesianY" : "derived Cartesian Y",
    "source_y",
    "double",
    "Scanner-local coordinate; combine with the manifest scan pose.",
  );
  add(
    fields.cartesian ? "cartesianZ" : "derived Cartesian Z",
    "source_z",
    "double",
    "Scanner-local coordinate; combine with the manifest scan pose.",
  );

  if (fields.color) {
    for (const name of ["red", "green", "blue"] as const) {
      add(
        `color${name[0]!.toUpperCase()}${name.slice(1)}`,
        name,
        "uchar",
        "8-bit display color normalized from the E57 scan limits.",
      );
      add(
        `color${name[0]!.toUpperCase()}${name.slice(1)}`,
        `source_${name}`,
        "double",
        "Original E57 color value for the sampled point.",
      );
    }
  }
  if (fields.intensity) add("intensity", "intensity", "double");
  if (fields.spherical) {
    add("sphericalRange", "spherical_range", "double");
    add("sphericalAzimuth", "spherical_azimuth", "double");
    add("sphericalElevation", "spherical_elevation", "double");
  }
  if (fields.rowIndex) add("rowIndex", "row_index", "double");
  if (fields.columnIndex) add("columnIndex", "column_index", "double");
  if (fields.returnIndex) add("returnIndex", "return_index", "double");
  if (fields.timestamp) add("timeStamp", "timestamp", "double");
  if (fields.normals) {
    for (const axis of ["x", "y", "z"] as const) {
      add(
        `world normal ${axis.toUpperCase()}`,
        `normal_${axis}`,
        "float",
        "Normal rotated into world space.",
      );
    }
    for (const axis of ["x", "y", "z"] as const) {
      add(
        `normal${axis.toUpperCase()}`,
        `source_normal_${axis}`,
        "double",
        "Original scanner-local normal.",
      );
    }
  }
  if (fields.cartesianInvalid) {
    add("cartesianInvalidState", "cartesian_invalid_state", "uchar");
  }
  if (fields.colorInvalid) {
    add("isColorInvalid", "color_invalid", "uchar");
  }
  if (fields.intensityInvalid) {
    add("isIntensityInvalid", "intensity_invalid", "uchar");
  }
  if (fields.timestampInvalid) {
    add("isTimeStampInvalid", "timestamp_invalid", "uchar");
  }
  add("scan index", "scan_index", "uint");
  return { properties, dimensions };
};

const scanBounds = (
  header: UnknownRecord,
  pose: Pose,
): ConversionBounds | undefined => {
  const bounds = header.cartesianBounds as UnknownRecord | undefined;
  const minimum: Vec3Tuple = [
    finite(bounds?.xMinimum, Number.NaN),
    finite(bounds?.yMinimum, Number.NaN),
    finite(bounds?.zMinimum, Number.NaN),
  ];
  const maximum: Vec3Tuple = [
    finite(bounds?.xMaximum, Number.NaN),
    finite(bounds?.yMaximum, Number.NaN),
    finite(bounds?.zMaximum, Number.NaN),
  ];
  if (
    ![...minimum, ...maximum].every(Number.isFinite) ||
    minimum.some((value, axis) => maximum[axis]! < value || !Number.isFinite(maximum[axis]! - value))
  ) {
    return undefined;
  }
  const worldPoints: Vec3Tuple[] = [];
  for (const x of [minimum[0], maximum[0]]) {
    for (const y of [minimum[1], maximum[1]]) {
      for (const z of [minimum[2], maximum[2]]) {
        worldPoints.push(applyPose([x, y, z], pose));
      }
    }
  }
  return {
    min: [
      Math.min(...worldPoints.map((point) => point[0])),
      Math.min(...worldPoints.map((point) => point[1])),
      Math.min(...worldPoints.map((point) => point[2])),
    ],
    max: [
      Math.max(...worldPoints.map((point) => point[0])),
      Math.max(...worldPoints.map((point) => point[1])),
      Math.max(...worldPoints.map((point) => point[2])),
    ],
  };
};

const mergeBounds = (
  bounds: Array<ConversionBounds | undefined>,
): ConversionBounds | undefined => {
  const availableBounds = bounds.filter(
    (candidate): candidate is ConversionBounds => Boolean(candidate),
  );
  if (availableBounds.length === 0) {
    return undefined;
  }
  return {
    min: [
      Math.min(...availableBounds.map((entry) => entry.min[0])),
      Math.min(...availableBounds.map((entry) => entry.min[1])),
      Math.min(...availableBounds.map((entry) => entry.min[2])),
    ],
    max: [
      Math.max(...availableBounds.map((entry) => entry.max[0])),
      Math.max(...availableBounds.map((entry) => entry.max[1])),
      Math.max(...availableBounds.map((entry) => entry.max[2])),
    ],
  };
};

const sourceOrigin = (
  bounds: ConversionBounds | undefined,
  localize: boolean,
): Vec3Tuple => {
  if (!localize || !bounds) {
    return [0, 0, 0];
  }
  return [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    bounds.min[2],
  ];
};

const rawCartesian = (
  point: UnknownRecord,
  fields: UnknownRecord,
): Vec3Tuple => {
  if (
    available(fields, "cartesianXField") &&
    available(fields, "cartesianYField") &&
    available(fields, "cartesianZField")
  ) {
    return [
      finite(point.cartesianX),
      finite(point.cartesianY),
      finite(point.cartesianZ),
    ];
  }
  const range = finite(point.sphericalRange);
  const azimuth = finite(point.sphericalAzimuth);
  const elevation = finite(point.sphericalElevation);
  const horizontal = range * Math.cos(elevation);
  return [
    horizontal * Math.cos(azimuth),
    horizontal * Math.sin(azimuth),
    range * Math.sin(elevation),
  ];
};

const e57Color8 = (
  value: number,
  minimum: number,
  maximum: number,
): number => {
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || maximum <= minimum) {
    return Math.min(255, Math.max(0, Math.round(value)));
  }
  return Math.min(
    255,
    Math.max(0, Math.round(((value - minimum) / (maximum - minimum)) * 255)),
  );
};

const pointValues = (
  point: UnknownRecord,
  scan: ScanContext,
  union: E57FieldUnion,
  origin: Vec3Tuple,
): number[] => {
  const raw = rawCartesian(point, scan.fields);
  const world = applyPose(raw, scan.pose);
  const values = [
    world[0] - origin[0],
    world[1] - origin[1],
    world[2] - origin[2],
    ...raw,
  ];
  if (union.color) {
    const limits = scan.header.colorLimits as UnknownRecord | undefined;
    for (const name of ["Red", "Green", "Blue"]) {
      const sourceValue = available(scan.fields, `color${name}Field`)
        ? finite(point[`color${name}`], Number.NaN)
        : Number.NaN;
      values.push(
        e57Color8(
          sourceValue,
          finite(limits?.[`color${name}Minimum`], 0),
          finite(limits?.[`color${name}Maximum`], 255),
        ),
        sourceValue,
      );
    }
  }
  if (union.intensity) {
    values.push(
      available(scan.fields, "intensityField")
        ? finite(point.intensity, Number.NaN)
        : Number.NaN,
    );
  }
  if (union.spherical) {
    for (const name of [
      "sphericalRange",
      "sphericalAzimuth",
      "sphericalElevation",
    ]) {
      values.push(
        available(
          scan.fields,
          `${name}Field`,
        )
          ? finite(point[name], Number.NaN)
          : Number.NaN,
      );
    }
  }
  if (union.rowIndex) {
    values.push(
      available(scan.fields, "rowIndexField")
        ? finite(point.rowIndex, Number.NaN)
        : Number.NaN,
    );
  }
  if (union.columnIndex) {
    values.push(
      available(scan.fields, "columnIndexField")
        ? finite(point.columnIndex, Number.NaN)
        : Number.NaN,
    );
  }
  if (union.returnIndex) {
    values.push(
      available(scan.fields, "returnIndexField")
        ? finite(point.returnIndex, Number.NaN)
        : Number.NaN,
    );
  }
  if (union.timestamp) {
    values.push(
      available(scan.fields, "timeStampField")
        ? finite(point.timeStamp, Number.NaN)
        : Number.NaN,
    );
  }
  if (union.normals) {
    const rawNormal: Vec3Tuple = available(scan.fields, "normalXField")
      ? [
          finite(point.normalX),
          finite(point.normalY),
          finite(point.normalZ),
        ]
      : [Number.NaN, Number.NaN, Number.NaN];
    const worldNormal = rawNormal.every(Number.isFinite)
      ? rotate(rawNormal, scan.pose)
      : rawNormal;
    values.push(...worldNormal, ...rawNormal);
  }
  if (union.cartesianInvalid) {
    values.push(
      available(scan.fields, "cartesianInvalidStateField")
        ? finite(point.cartesianInvalidState)
        : 0,
    );
  }
  if (union.colorInvalid) {
    values.push(
      available(scan.fields, "isColorInvalidField")
        ? finite(point.isColorInvalid)
        : 0,
    );
  }
  if (union.intensityInvalid) {
    values.push(
      available(scan.fields, "isIntensityInvalidField")
        ? finite(point.isIntensityInvalid)
        : 0,
    );
  }
  if (union.timestampInvalid) {
    values.push(
      available(scan.fields, "isTimeStampInvalidField")
        ? finite(point.isTimeStampInvalid)
        : 0,
    );
  }
  values.push(scan.index);
  return values;
};

export const convertE57 = async (
  inputPath: string,
  previewPath: string,
  extractedRoot: string,
  maxPreviewPoints: number,
  localize: boolean,
  onProgress?: (message: string) => void,
): Promise<E57PreviewResult> => {
  onProgress?.("Initializing the E57 reader…");
  const { E57Reader } = await initializeE57();
  const reader = new E57Reader(inputPath);
  const scanCount = reader.GetData3DCount();
  const imageCount = reader.GetImage2DCount();
  const scans: ScanContext[] = [];
  for (let index = 0; index < scanCount; index += 1) {
    const scan = reader.GetScan(index) as unknown as UnknownRecord;
    const header = scan.GetHeader() as UnknownRecord;
    scans.push({
      index,
      scan,
      header,
      pointCount: finite(header.pointCount),
      fields: (header.pointFields as UnknownRecord | undefined) ?? {},
      pose: poseFromHeader(header),
    });
  }
  const sourcePointCount = scans.reduce(
    (total, scan) => total + scan.pointCount,
    0,
  );
  const fileHeaderMetadata = plainE57Value(reader.GetHeader());
  const scanMetadata = scans.map(({ header }) => plainE57Value(header));
  if (sourcePointCount <= 0) {
    reader.Close();
    throw new Error("The E57 source contains no 3D points.");
  }
  const sampleStep = Math.max(
    1,
    Math.ceil(sourcePointCount / maxPreviewPoints),
  );
  const union = unionFields(scans);
  const declaredBounds = scans.map((scan) => scanBounds(scan.header, scan.pose));
  let bounds: ConversionBounds | undefined;
  let origin: Vec3Tuple = [0, 0, 0];
  const layout = makeLayout(union);
  const warnings: string[] = [];
  const losses: string[] = [];
  if (union.returnCount) {
    losses.push(
      "The E57 reader exposes returnCount availability but not per-point returnCount values; those values remain only in the authoritative E57 source.",
    );
  }
  if (union.sphericalInvalid) {
    losses.push(
      "The E57 reader does not expose per-point sphericalInvalidState values; those values remain only in the authoritative E57 source.",
    );
  }

  const writer = new BinaryPlyWriter(
    previewPath,
    layout.properties,
    [
      "CADground loss-aware E57 display preview",
      "The manifest retains scan poses and the authoritative E57 source is preserved verbatim",
    ],
  );
  let sourceIndex = 0;
  let completed = false;
  const extractedArtifacts: E57ExtractedArtifact[] = [];
  try {
    for (const scan of scans) {
      if (declaredBounds[scan.index]) {
        continue;
      }
      onProgress?.(`Measuring E57 scan ${scan.index + 1}/${scanCount} bounds from its points…`);
      const min: Vec3Tuple = [Infinity, Infinity, Infinity];
      const max: Vec3Tuple = [-Infinity, -Infinity, -Infinity];
      scan.scan.ScanPoints(65_536, (chunk: UnknownRecord) => {
        for (let index = 0; index < chunk.size(); index += 1) {
          const point = chunk.get(index) as UnknownRecord;
          if (available(scan.fields, "cartesianInvalidStateField") && finite(point.cartesianInvalidState) !== 0) {
            continue;
          }
          const world = applyPose(rawCartesian(point, scan.fields), scan.pose);
          for (let axis = 0; axis < 3; axis += 1) {
            min[axis] = Math.min(min[axis]!, world[axis]!);
            max[axis] = Math.max(max[axis]!, world[axis]!);
          }
        }
      }, false);
      if (![...min, ...max].every(Number.isFinite)) {
        throw new Error(`E57 scan ${scan.index + 1} has no finite valid point bounds.`);
      }
      declaredBounds[scan.index] = { min, max };
      warnings.push(`E57 scan ${scan.index + 1} has unspecified or invalid header bounds; display bounds were measured from its valid points.`);
    }
    bounds = mergeBounds(declaredBounds);
    origin = sourceOrigin(bounds, localize);
    for (const scan of scans) {
      onProgress?.(
        `Reading E57 scan ${scan.index + 1}/${scanCount} (${scan.pointCount.toLocaleString()} points)…`,
      );
      scan.scan.ScanPoints(
        65_536,
        (chunk: UnknownRecord) => {
          const length = finite(chunk.size());
          for (let index = 0; index < length; index += 1) {
            const point = chunk.get(index) as UnknownRecord;
            const selected = sourceIndex % sampleStep === 0;
            sourceIndex += 1;
            if (!selected) {
              continue;
            }
            if (
              available(scan.fields, "cartesianInvalidStateField") &&
              finite(point.cartesianInvalidState) !== 0
            ) {
              continue;
            }
            const values = pointValues(point, scan, union, origin);
            if (!values.slice(0, 3).every((value) => Number.isFinite(Math.fround(value)))) {
              throw new Error(`E57 scan ${scan.index + 1} contains coordinates outside the finite preview range.`);
            }
            writer.append(values);
          }
        },
        false,
      );
    }
    writer.close();
    completed = true;

    if (imageCount > 0) {
      await mkdir(extractedRoot, { recursive: true });
    }
    for (let index = 0; index < imageCount; index += 1) {
      onProgress?.(`Extracting E57 image ${index + 1}/${imageCount}…`);
      const image = reader.GetImage(index);
      const extension = image.Extension().replace(/[^.A-Za-z0-9]/g, "") || ".bin";
      const name = `image-${String(index + 1).padStart(4, "0")}${extension}`;
      const path = join(extractedRoot, name);
      const bytes = await image.ReadImage();
      try {
        await writeFile(path, bytes);
      } finally {
        image.Release(bytes);
      }
      extractedArtifacts.push({
        path,
        kind: "embedded-image",
        metadata: (plainE57Value(image.GetHeader()) ??
          {}) as Record<string, unknown>,
      });
    }
  } finally {
    if (!completed) {
      writer.dispose();
    }
    reader.Close();
  }

  if (writer.pointCount === 0) {
    warnings.push("No valid sampled E57 points were written to the preview.");
  }
  return {
    pointCount: writer.pointCount,
    sourcePointCount,
    sampleStep,
    dimensions: layout.dimensions,
    transform: {
      localized: localize && bounds !== undefined,
      sourceOrigin: origin,
      sourceFromPreview: {
        scale: [1, 1, 1],
        translation: origin,
      },
    },
    bounds,
    scanCount,
    imageCount,
    metadata: {
      fileHeader: fileHeaderMetadata,
      scans: scanMetadata,
    },
    extractedArtifacts,
    warnings,
    losses,
  };
};
