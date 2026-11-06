import {
  closeSync,
  openSync,
  writeSync,
} from "node:fs";

export type PlyScalarType =
  | "char"
  | "uchar"
  | "short"
  | "ushort"
  | "int"
  | "uint"
  | "float"
  | "double";

export interface PlyScalarProperty {
  name: string;
  type: PlyScalarType;
}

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

const COUNT_WIDTH = 20;
const DEFAULT_BUFFER_BYTES = 4 * 1024 * 1024;

const clampInteger = (
  value: number,
  minimum: number,
  maximum: number,
): number => Math.min(maximum, Math.max(minimum, Math.round(value)));

const writeScalar = (
  buffer: Buffer,
  offset: number,
  type: PlyScalarType,
  value: number,
): number => {
  switch (type) {
    case "char":
      buffer.writeInt8(clampInteger(value, -128, 127), offset);
      break;
    case "uchar":
      buffer.writeUInt8(clampInteger(value, 0, 255), offset);
      break;
    case "short":
      buffer.writeInt16LE(clampInteger(value, -32_768, 32_767), offset);
      break;
    case "ushort":
      buffer.writeUInt16LE(clampInteger(value, 0, 65_535), offset);
      break;
    case "int":
      buffer.writeInt32LE(
        clampInteger(value, -2_147_483_648, 2_147_483_647),
        offset,
      );
      break;
    case "uint":
      buffer.writeUInt32LE(
        clampInteger(value, 0, 4_294_967_295),
        offset,
      );
      break;
    case "float":
      buffer.writeFloatLE(value, offset);
      break;
    case "double":
      buffer.writeDoubleLE(value, offset);
      break;
  }
  return offset + TYPE_BYTES[type];
};

export class BinaryPlyWriter {
  private readonly descriptor: number;
  private readonly properties: PlyScalarProperty[];
  private readonly recordBytes: number;
  private readonly countOffset: number;
  private readonly buffer: Buffer;
  private bufferOffset = 0;
  private closed = false;
  private writtenPoints = 0;

  constructor(
    path: string,
    properties: PlyScalarProperty[],
    comments: string[] = [],
    bufferBytes = DEFAULT_BUFFER_BYTES,
  ) {
    if (properties.length === 0) {
      throw new Error("A PLY preview requires at least one property.");
    }
    for (const property of properties) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(property.name)) {
        throw new Error(`Invalid PLY property name: ${property.name}`);
      }
    }

    this.properties = properties;
    this.recordBytes = properties.reduce(
      (total, property) => total + TYPE_BYTES[property.type],
      0,
    );
    if (this.recordBytes > bufferBytes) {
      throw new Error("The PLY record is larger than the writer buffer.");
    }
    this.buffer = Buffer.alloc(
      Math.max(this.recordBytes, Math.floor(bufferBytes / this.recordBytes) * this.recordBytes),
    );
    this.descriptor = openSync(path, "wx");

    const safeComments = comments.map((comment) =>
      comment.replace(/[\r\n]+/g, " ").trim(),
    );
    const countPlaceholder = "0".repeat(COUNT_WIDTH);
    const header = [
      "ply",
      "format binary_little_endian 1.0",
      ...safeComments.filter(Boolean).map((comment) => `comment ${comment}`),
      `element vertex ${countPlaceholder}`,
      ...properties.map(
        (property) => `property ${property.type} ${property.name}`,
      ),
      "end_header",
      "",
    ].join("\n");
    const headerBuffer = Buffer.from(header, "ascii");
    this.countOffset = header.indexOf(countPlaceholder);
    writeSync(this.descriptor, headerBuffer);
  }

  get pointCount(): number {
    return this.writtenPoints;
  }

  append(values: readonly number[]): void {
    if (this.closed) {
      throw new Error("Cannot append to a closed PLY writer.");
    }
    if (values.length !== this.properties.length) {
      throw new Error(
        `Expected ${this.properties.length} PLY values, received ${values.length}.`,
      );
    }
    if (this.bufferOffset + this.recordBytes > this.buffer.length) {
      this.flush();
    }

    let offset = this.bufferOffset;
    for (let index = 0; index < this.properties.length; index += 1) {
      offset = writeScalar(
        this.buffer,
        offset,
        this.properties[index]!.type,
        values[index] ?? Number.NaN,
      );
    }
    this.bufferOffset += this.recordBytes;
    this.writtenPoints += 1;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    try {
      this.flush();
      const count = String(this.writtenPoints);
      if (count.length > COUNT_WIDTH) {
        throw new Error("The PLY point count exceeds the header field width.");
      }
      writeSync(
        this.descriptor,
        Buffer.from(count.padStart(COUNT_WIDTH, "0"), "ascii"),
        0,
        COUNT_WIDTH,
        this.countOffset,
      );
    } finally {
      closeSync(this.descriptor);
      this.closed = true;
    }
  }

  dispose(): void {
    if (this.closed) {
      return;
    }
    closeSync(this.descriptor);
    this.closed = true;
  }

  private flush(): void {
    if (this.bufferOffset === 0) {
      return;
    }
    writeSync(
      this.descriptor,
      this.buffer,
      0,
      this.bufferOffset,
    );
    this.bufferOffset = 0;
  }
}
