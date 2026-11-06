import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Matrix4 } from "three";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";
import { afterEach, describe, expect, it } from "vitest";
import { encodeScenePointPly } from "./pointSnapshots";
import {
  prepareScenePointPly,
  UnsupportedScenePointPlyError,
} from "./prepareScenePointPly";

const binaryFixture = (): Buffer => {
  const header = Buffer.from(`ply
format binary_little_endian 1.0
comment test extra properties and mixed scalar types
element vertex 2
property float x
property double source_x
property float y
property float z
property ushort intensity
property uchar red
property uchar green
property uchar blue
end_header
`, "ascii");
  const records = Buffer.alloc(2 * 25);
  const values = [
    [1.25, 100_001.25, -2.5, 3.75, 2048, 23, 101, 132],
    [-4.5, 99_995.5, 5.25, 6.5, 4096, 255, 128, 0],
  ];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    let offset = index * 25;
    records.writeFloatLE(value[0]!, offset);
    offset += 4;
    records.writeDoubleLE(value[1]!, offset);
    offset += 8;
    records.writeFloatLE(value[2]!, offset);
    offset += 4;
    records.writeFloatLE(value[3]!, offset);
    offset += 4;
    records.writeUInt16LE(value[4]!, offset);
    offset += 2;
    records.writeUInt8(value[5]!, offset);
    records.writeUInt8(value[6]!, offset + 1);
    records.writeUInt8(value[7]!, offset + 2);
  }
  return Buffer.concat([header, records]);
};

describe("server-side scene-point PLY preparation", () => {
  const temporaryRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryRoots.splice(0).map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });

  it("matches the browser's normalized point snapshot bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-scene-points-"));
    temporaryRoots.push(root);
    const sourcePath = join(root, "source.ply");
    const outputPath = join(root, "geometry", "scene.ply");
    const source = binaryFixture();
    await writeFile(sourcePath, source);

    const arrayBuffer = source.buffer.slice(
      source.byteOffset,
      source.byteOffset + source.byteLength,
    ) as ArrayBuffer;
    const geometry = new PLYLoader().parse(arrayBuffer);
    const color = geometry.getAttribute("color");
    const expected = encodeScenePointPly({
      positions: geometry.getAttribute("position"),
      matrixWorld: new Matrix4(),
      colors: new Float32Array(color.array),
    });

    const prepared = await prepareScenePointPly(
      sourcePath,
      outputPath,
      2,
    );

    expect(prepared).toMatchObject({
      path: outputPath,
      pointCount: 2,
      bytes: expected.byteLength,
    });
    expect(await readFile(outputPath)).toEqual(Buffer.from(expected));
  });

  it("leaves unsupported ASCII PLY sources on the browser path", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-scene-points-"));
    temporaryRoots.push(root);
    const sourcePath = join(root, "source.ply");
    await writeFile(
      sourcePath,
      `ply
format ascii 1.0
element vertex 1
property float x
property float y
property float z
end_header
1 2 3
`,
      "ascii",
    );

    await expect(
      prepareScenePointPly(
        sourcePath,
        join(root, "scene.ply"),
        1,
      ),
    ).rejects.toBeInstanceOf(UnsupportedScenePointPlyError);
  });
});
