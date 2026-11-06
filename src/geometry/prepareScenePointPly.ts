import { randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
} from "node:fs";
import {
  mkdir,
  open,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  SCENE_POINT_RECORD_BYTES,
  scenePointPlyHeader,
} from "./scenePointPlyFormat";

type PlyScalarType =
  | "char"
  | "uchar"
  | "short"
  | "ushort"
  | "int"
  | "uint"
  | "float"
  | "double";

interface PlyProperty {
  name: string;
  type: PlyScalarType;
  offset: number;
}

interface PointPlyLayout {
  dataOffset: number;
  pointCount: number;
  recordBytes: number;
  properties: PlyProperty[];
}

export interface PreparedScenePointPly {
  path: string;
  bytes: number;
  pointCount: number;
}

export class UnsupportedScenePointPlyError extends Error {}

const MAXIMUM_HEADER_BYTES = 1024 * 1024;
const STREAM_BYTES = 4 * 1024 * 1024;
const TYPE_ALIASES: Record<string, PlyScalarType> = {
  char: "char",
  int8: "char",
  int8_t: "char",
  uchar: "uchar",
  uint8: "uchar",
  uint8_t: "uchar",
  short: "short",
  int16: "short",
  int16_t: "short",
  ushort: "ushort",
  uint16: "ushort",
  uint16_t: "ushort",
  int: "int",
  int32: "int",
  int32_t: "int",
  uint: "uint",
  uint32: "uint",
  uint32_t: "uint",
  float: "float",
  float32: "float",
  double: "double",
  float64: "double",
};
const TYPE_BYTES: Record<PlyScalarType, number> = {
  char: 1,
  uchar: 1,
  short: 2,
  ushort: 2,
  int: 4,
  uint: 4,
  float: 4,
  double: 8,
};
const POSITION_PROPERTY_NAMES = {
  x: ["x", "px", "posx"],
  y: ["y", "py", "posy"],
  z: ["z", "pz", "posz"],
} as const;
const COLOR_PROPERTY_NAMES = {
  red: ["red", "diffuse_red", "r", "diffuse_r"],
  green: ["green", "diffuse_green", "g", "diffuse_g"],
  blue: ["blue", "diffuse_blue", "b", "diffuse_b"],
} as const;

const namedProperty = (
  properties: PlyProperty[],
  names: readonly string[],
): PlyProperty | undefined =>
  names
    .map((name) =>
      properties.find((property) => property.name === name),
    )
    .find((property) => property !== undefined);

const readHeader = async (
  path: string,
): Promise<{ text: string; dataOffset: number }> => {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(MAXIMUM_HEADER_BYTES);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      buffer.length,
      0,
    );
    const text = buffer.subarray(0, bytesRead).toString("ascii");
    const end = /(?:^|\r?\n)end_header\r?\n/m.exec(text);
    if (!end || end.index === undefined) {
      throw new UnsupportedScenePointPlyError(
        "The PLY header is missing end_header or exceeds 1 MiB.",
      );
    }
    const dataOffset = end.index + end[0].length;
    return {
      text: text.slice(0, dataOffset),
      dataOffset,
    };
  } finally {
    await handle.close();
  }
};

const pointLayout = async (path: string): Promise<PointPlyLayout> => {
  const header = await readHeader(path);
  const lines = header.text.split(/\r?\n/);
  let format = "";
  let currentElement = "";
  let pointCount: number | undefined;
  let faceCount = 0;
  let recordBytes = 0;
  let elementBeforeVertex = false;
  const properties: PlyProperty[] = [];

  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens[0] === "format") {
      format = tokens[1] ?? "";
      continue;
    }
    if (tokens[0] === "element") {
      currentElement = (tokens[1] ?? "").toLowerCase();
      const count = Number(tokens[2]);
      if (!Number.isInteger(count) || count < 0) {
        throw new UnsupportedScenePointPlyError(
          `The PLY ${currentElement || "element"} count is invalid.`,
        );
      }
      if (currentElement === "vertex") {
        pointCount = count;
      } else if (currentElement === "face") {
        faceCount = count;
      } else if (pointCount === undefined && count > 0) {
        elementBeforeVertex = true;
      }
      continue;
    }
    if (tokens[0] !== "property" || currentElement !== "vertex") {
      continue;
    }
    if (tokens[1] === "list") {
      throw new UnsupportedScenePointPlyError(
        "Vertex list properties cannot be normalized on the server.",
      );
    }
    const type = TYPE_ALIASES[(tokens[1] ?? "").toLowerCase()];
    const name = (tokens[2] ?? "").toLowerCase();
    if (!type || !name) {
      throw new UnsupportedScenePointPlyError(
        `Unsupported PLY vertex property: ${line.trim()}`,
      );
    }
    const bytes = TYPE_BYTES[type];
    properties.push({ name, type, offset: recordBytes });
    recordBytes += bytes;
  }

  if (format !== "binary_little_endian") {
    throw new UnsupportedScenePointPlyError(
      "Only binary little-endian PLY sources can be normalized on the server.",
    );
  }
  if (elementBeforeVertex) {
    throw new UnsupportedScenePointPlyError(
      "The PLY stores data elements before its vertices.",
    );
  }
  if (faceCount > 0) {
    throw new UnsupportedScenePointPlyError(
      "Face-bearing PLY scenes remain on the browser geometry path.",
    );
  }
  if (
    pointCount === undefined ||
    pointCount <= 0 ||
    pointCount >= 2 ** 32 - 1
  ) {
    throw new UnsupportedScenePointPlyError(
      "The PLY vertex count is outside CADground's supported range.",
    );
  }
  for (const [axis, names] of Object.entries(POSITION_PROPERTY_NAMES)) {
    if (!namedProperty(properties, names)) {
      throw new UnsupportedScenePointPlyError(
        `The PLY has no scalar ${axis} vertex property.`,
      );
    }
  }
  const colorProperties = Object.values(COLOR_PROPERTY_NAMES).filter((names) =>
    namedProperty(properties, names),
  );
  if (colorProperties.length !== 0 && colorProperties.length !== 3) {
    throw new UnsupportedScenePointPlyError(
      "The PLY must provide all three red, green, and blue properties.",
    );
  }
  return {
    dataOffset: header.dataOffset,
    pointCount,
    recordBytes,
    properties,
  };
};

const readScalar = (
  buffer: Buffer,
  offset: number,
  type: PlyScalarType,
): number => {
  switch (type) {
    case "char":
      return buffer.readInt8(offset);
    case "uchar":
      return buffer.readUInt8(offset);
    case "short":
      return buffer.readInt16LE(offset);
    case "ushort":
      return buffer.readUInt16LE(offset);
    case "int":
      return buffer.readInt32LE(offset);
    case "uint":
      return buffer.readUInt32LE(offset);
    case "float":
      return buffer.readFloatLE(offset);
    case "double":
      return buffer.readDoubleLE(offset);
  }
};

const browserColorByte = (sourceValue: number): number => {
  const srgb = sourceValue / 255;
  const linear = srgb < 0.04045
    ? srgb * 0.0773993808
    : Math.pow(srgb * 0.9478672986 + 0.0521327014, 2.4);
  return Math.round(
    Math.min(1, Math.max(0, Math.fround(linear))) * 255,
  );
};

const FALLBACK_COLOR: [number, number, number] = [
  browserColorByte(0x17),
  browserColorByte(0x65),
  browserColorByte(0x84),
];

const normalizedTransform = (
  layout: PointPlyLayout,
): Transform => {
  const x = namedProperty(
    layout.properties,
    POSITION_PROPERTY_NAMES.x,
  )!;
  const y = namedProperty(
    layout.properties,
    POSITION_PROPERTY_NAMES.y,
  )!;
  const z = namedProperty(
    layout.properties,
    POSITION_PROPERTY_NAMES.z,
  )!;
  const red = namedProperty(
    layout.properties,
    COLOR_PROPERTY_NAMES.red,
  );
  const green = namedProperty(
    layout.properties,
    COLOR_PROPERTY_NAMES.green,
  );
  const blue = namedProperty(
    layout.properties,
    COLOR_PROPERTY_NAMES.blue,
  );
  let pending = Buffer.alloc(0);
  let pointId = 0;

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        const input = pending.length > 0
          ? Buffer.concat([pending, chunk])
          : chunk;
        const availableRecords = Math.floor(
          input.length / layout.recordBytes,
        );
        const remainingRecords = layout.pointCount - pointId;
        const recordCount = Math.min(
          availableRecords,
          remainingRecords,
        );
        const output = Buffer.allocUnsafe(
          recordCount * SCENE_POINT_RECORD_BYTES,
        );
        for (let index = 0; index < recordCount; index += 1) {
          const inputOffset = index * layout.recordBytes;
          const outputOffset = index * SCENE_POINT_RECORD_BYTES;
          output.writeFloatLE(
            readScalar(input, inputOffset + x.offset, x.type),
            outputOffset,
          );
          output.writeFloatLE(
            readScalar(input, inputOffset + y.offset, y.type),
            outputOffset + 4,
          );
          output.writeFloatLE(
            readScalar(input, inputOffset + z.offset, z.type),
            outputOffset + 8,
          );
          output.writeUInt32LE(pointId, outputOffset + 12);
          if (red && green && blue) {
            output.writeUInt8(
              browserColorByte(
                readScalar(input, inputOffset + red.offset, red.type),
              ),
              outputOffset + 16,
            );
            output.writeUInt8(
              browserColorByte(
                readScalar(input, inputOffset + green.offset, green.type),
              ),
              outputOffset + 17,
            );
            output.writeUInt8(
              browserColorByte(
                readScalar(input, inputOffset + blue.offset, blue.type),
              ),
              outputOffset + 18,
            );
          } else {
            output.writeUInt8(FALLBACK_COLOR[0], outputOffset + 16);
            output.writeUInt8(FALLBACK_COLOR[1], outputOffset + 17);
            output.writeUInt8(FALLBACK_COLOR[2], outputOffset + 18);
          }
          pointId += 1;
        }
        const consumedBytes = recordCount * layout.recordBytes;
        pending = Buffer.from(input.subarray(consumedBytes));
        callback(null, output);
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback) {
      if (pointId !== layout.pointCount || pending.length !== 0) {
        callback(
          new Error(
            `The PLY ended after ${pointId.toLocaleString()} of ${layout.pointCount.toLocaleString()} vertices.`,
          ),
        );
        return;
      }
      callback();
    },
  });
};

const existingPreparedAsset = async (
  path: string,
  expectedPointCount: number,
): Promise<PreparedScenePointPly | undefined> => {
  let details;
  try {
    details = await stat(path);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return undefined;
    }
    throw error;
  }
  const expectedBytes =
    Buffer.byteLength(scenePointPlyHeader(expectedPointCount), "ascii") +
    expectedPointCount * SCENE_POINT_RECORD_BYTES;
  if (!details.isFile() || details.size !== expectedBytes) {
    throw new Error(
      `The cached normalized scene-point asset ${path} has ${details.size.toLocaleString()} bytes; expected ${expectedBytes.toLocaleString()}.`,
    );
  }
  const header = await readHeader(path);
  if (header.text !== scenePointPlyHeader(expectedPointCount)) {
    throw new Error(
      `The cached normalized scene-point asset ${path} has an incompatible header.`,
    );
  }
  return {
    path,
    bytes: details.size,
    pointCount: expectedPointCount,
  };
};

export const prepareScenePointPly = async (
  sourcePath: string,
  outputPath: string,
  expectedPointCount: number,
): Promise<PreparedScenePointPly> => {
  const existing = await existingPreparedAsset(
    outputPath,
    expectedPointCount,
  );
  if (existing) {
    return existing;
  }
  const layout = await pointLayout(sourcePath);
  if (layout.pointCount !== expectedPointCount) {
    throw new Error(
      `The server PLY contains ${layout.pointCount.toLocaleString()} points, but the scene expects ${expectedPointCount.toLocaleString()}.`,
    );
  }
  const sourceDetails = await stat(sourcePath);
  const vertexBytes = layout.pointCount * layout.recordBytes;
  if (sourceDetails.size < layout.dataOffset + vertexBytes) {
    throw new Error(
      `The source PLY is truncated: ${sourceDetails.size.toLocaleString()} bytes are available, but its vertex table requires ${(layout.dataOffset + vertexBytes).toLocaleString()}.`,
    );
  }

  await mkdir(dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporaryPath,
      scenePointPlyHeader(layout.pointCount),
      "ascii",
    );
    await pipeline(
      createReadStream(sourcePath, {
        start: layout.dataOffset,
        end: layout.dataOffset + vertexBytes - 1,
        highWaterMark: STREAM_BYTES,
      }),
      normalizedTransform(layout),
      createWriteStream(temporaryPath, { flags: "a" }),
    );
    await rename(temporaryPath, outputPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
  const prepared = await existingPreparedAsset(
    outputPath,
    expectedPointCount,
  );
  if (!prepared) {
    throw new Error(
      `The normalized scene-point asset was not created at ${outputPath}.`,
    );
  }
  return prepared;
};
