import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E57, E57Writer, E57WriterScan } from "e57-js";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";
import { afterEach, beforeAll, expect, it } from "vitest";
import { convertE57 } from "./e57";

let root: string;
beforeAll(async () => { await E57.Init(); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("preserves finite coordinates with and without localization when E57 bounds are unspecified", async () => {
  root = await mkdtemp(join(tmpdir(), "cadground-e57-bounds-"));
  const source = join(root, "corners.e57");
  const scan = new E57WriterScan();
  const header = scan.GetHeader();
  header.guid = "qa-unspecified-bounds";
  header.pointFields.cartesianXField = true;
  header.pointFields.cartesianYField = true;
  header.pointFields.cartesianZField = true;
  header.pointFields.cartesianInvalidStateField = true;
  header.pose.translation.x = 500_000;
  header.pose.translation.y = 6_000_000;
  header.pose.translation.z = 10;
  const coordinates = [[0, 0, 0], [4, 0, 0], [4, 5, 2.8], [0, 5, 2.8]];
  for (const [x, y, z] of coordinates) {
    const point = new E57.LibE57.Point();
    point.cartesianX = x;
    point.cartesianY = y;
    point.cartesianZ = z;
    scan.AddPoint(point);
  }
  const invalid = new E57.LibE57.Point();
  invalid.cartesianX = 1_000_000;
  invalid.cartesianInvalidState = 1;
  scan.AddPoint(invalid);
  const writer = new E57Writer(source);
  writer.AddScanSync(scan);
  scan.Destroy();
  writer.Close();
  const original = await readFile(source);
  for (const localize of [true, false]) {
    const preview = join(root, `preview-${localize}.ply`);
    const result = await convertE57(source, preview, join(root, "images"), 100, localize);
    const bytes = await readFile(preview);
    const geometry = new PLYLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const positions = geometry.getAttribute("position");

    expect(positions.count).toBe(4);
    expect(Array.from(positions.array).every(Number.isFinite)).toBe(true);
    expect(result.bounds?.min).toEqual([500_000, 6_000_000, 10]);
    expect(result.bounds?.max[0]).toBe(500_004);
    expect(result.bounds?.max[1]).toBe(6_000_005);
    expect(result.bounds?.max[2]).toBeCloseTo(12.8);
    const origin = result.transform.sourceOrigin;
    for (let index = 0; index < coordinates.length; index += 1) {
      expect(positions.getX(index) + origin[0]).toBeCloseTo(coordinates[index]![0]! + 500_000);
      expect(positions.getY(index) + origin[1]).toBeCloseTo(coordinates[index]![1]! + 6_000_000);
      expect(positions.getZ(index) + origin[2]).toBeCloseTo(coordinates[index]![2]! + 10);
    }
    expect(result.warnings.join(" ")).toContain("bounds");
    expect(await readFile(source)).toEqual(original);
    geometry.dispose();
  }
});
