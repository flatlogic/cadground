import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Color } from "three";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  convertPointCloud,
  getConversionCapabilities,
  PointCloudConversionError,
} from "./convertPointCloud";
import {
  writePdalCsvPreview,
  type PdalInspection,
} from "./pdal";

const asciiPly = `ply
format ascii 1.0
comment custom fixture
element vertex 3
property float x
property float y
property float z
property float confidence
element face 1
property list uchar int vertex_indices
end_header
0 0 0 0.5
1 0 0 0.75
0 1 0 1
3 0 1 2
`;

const sha256 = (value: Buffer | string): string =>
  createHash("sha256").update(value).digest("hex");

describe("point-cloud conversion", () => {
  const temporaryRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      temporaryRoots.splice(0).map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });

  it("reports preservation-only LAS support when PDAL is disabled", async () => {
    const capabilities = await getConversionCapabilities(null);

    expect(capabilities.pdal).toBeUndefined();
    expect(capabilities.formats.LAZ).toMatchObject({
      preview: false,
      preservation: true,
      backend: "preservation-only",
    });
    expect(capabilities.formats.UNKNOWN).toMatchObject({
      preview: false,
      preservation: false,
      backend: "unsupported",
    });
  });

  it("preserves PLY bytes, faces, and custom vertex properties", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-convert-ply-"));
    temporaryRoots.push(root);
    const input = join(root, "custom.ply");
    const output = join(root, "bundle");
    await writeFile(input, asciiPly);

    const result = await convertPointCloud({
      inputPath: input,
      outputDirectory: output,
      pdalPath: null,
    });

    expect(result.manifest.status).toBe("ready");
    expect(result.manifest.backend.name).toBe("passthrough");
    expect(result.manifest.source.sha256).toBe(sha256(asciiPly));
    expect(result.manifest.preview?.sha256).toBe(sha256(asciiPly));
    expect(result.manifest.inspection.pointCount).toBe(3);
    expect(result.manifest.inspection.metadata.faceCount).toBe(1);
    expect(
      result.manifest.inspection.dimensions.map(
        (dimension) => dimension.sourceName,
      ),
    ).toContain("confidence");
    expect(await readFile(result.previewPath!, "utf8")).toBe(asciiPly);
  });

  it("keeps the authoritative source and failure manifest when conversion fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-convert-failure-"));
    temporaryRoots.push(root);
    const input = join(root, "broken.ply");
    const output = join(root, "bundle");
    const source = "ply\nformat ascii 1.0\n";
    await writeFile(input, source);

    const error = await convertPointCloud({
      inputPath: input,
      outputDirectory: output,
      pdalPath: null,
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(PointCloudConversionError);
    const conversionError = error as PointCloudConversionError;
    expect(conversionError.result.manifest.status).toBe("failed");
    expect(conversionError.result.previewPath).toBeUndefined();
    expect(await readFile(join(output, "source", "broken.ply"), "utf8")).toBe(
      source,
    );
    expect(
      JSON.parse(
        await readFile(join(output, "manifest.json"), "utf8"),
      ),
    ).toMatchObject({
      status: "failed",
      source: {
        name: "broken.ply",
        sha256: sha256(source),
        authoritative: true,
      },
    });
  });

  it("preserves an adjacent RealWorks project directory", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "cadground-convert-realworks-"),
    );
    temporaryRoots.push(root);
    const input = join(root, "House.rwp");
    const projectDirectory = join(root, "House.rwi");
    await mkdir(projectDirectory);
    await writeFile(input, "project-index");
    await writeFile(join(projectDirectory, "scan.rwcx"), "scan-bytes");

    const result = await convertPointCloud({
      inputPath: input,
      outputDirectory: join(root, "bundle"),
      pdalPath: null,
    });

    expect(result.manifest.status).toBe("preserved-only");
    expect(result.previewPath).toBeUndefined();
    expect(
      result.manifest.source.files.map((file) => file.path).sort(),
    ).toEqual([
      "source/House.rwi/scan.rwcx",
      "source/House.rwp",
    ]);
    expect(
      await readFile(
        join(root, "bundle", "source", "House.rwi", "scan.rwcx"),
        "utf8",
      ),
    ).toBe("scan-bytes");
  });

  it("packs localized PDAL CSV data into a browser-readable binary PLY", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-convert-csv-"));
    temporaryRoots.push(root);
    const csv = join(root, "preview.csv");
    const ply = join(root, "preview.ply");
    await writeFile(
      csv,
      [
        "X,Y,Z,Intensity,Classification,Red,Green,Blue,WaveOffset",
        "1000,2000,50,42,2,65535,0,32768,9007199254740991",
        "1002,2004,54,99,6,0,65535,0,123",
        "",
      ].join("\n"),
    );
    const inspection: PdalInspection = {
      summary: {
        summary: {
          num_points: 2,
          bounds: {
            minx: 1000,
            miny: 2000,
            minz: 50,
            maxx: 1002,
            maxy: 2004,
            maxz: 54,
          },
        },
      },
      schema: {},
      pointCount: 2,
      bounds: {
        min: [1000, 2000, 50],
        max: [1002, 2004, 54],
      },
      dimensions: [
        { name: "X", type: "floating", size: 8 },
        { name: "Y", type: "floating", size: 8 },
        { name: "Z", type: "floating", size: 8 },
        { name: "Intensity", type: "unsigned", size: 2 },
        { name: "Classification", type: "unsigned", size: 1 },
        { name: "Red", type: "unsigned", size: 2 },
        { name: "Green", type: "unsigned", size: 2 },
        { name: "Blue", type: "unsigned", size: 2 },
        { name: "WaveOffset", type: "unsigned", size: 8 },
      ],
    };

    const preview = await writePdalCsvPreview(
      csv,
      ply,
      inspection,
      1,
      true,
    );
    const bytes = await readFile(ply);
    const arrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const geometry = new PLYLoader().parse(arrayBuffer);
    const positions = geometry.getAttribute("position");
    const colors = geometry.getAttribute("color");

    expect(preview.pointCount).toBe(2);
    expect(positions.count).toBe(2);
    expect([
      positions.getX(0),
      positions.getY(0),
      positions.getZ(0),
    ]).toEqual([-1, -2, 0]);
    expect([
      positions.getX(1),
      positions.getY(1),
      positions.getZ(1),
    ]).toEqual([1, 2, 4]);
    expect(colors.getX(0)).toBeCloseTo(1);
    expect(colors.getY(0)).toBeCloseTo(0);
    expect(
      colors.getZ(0),
    ).toBeCloseTo(new Color(1, 0, 128 / 255).convertSRGBToLinear().b);
    const bodyOffset =
      bytes.indexOf(Buffer.from("end_header\n", "ascii")) +
      Buffer.byteLength("end_header\n", "ascii");
    expect([...bytes.subarray(bodyOffset + 36, bodyOffset + 39)]).toEqual([
      255,
      0,
      128,
    ]);
    expect(
      preview.dimensions.find(
        (dimension) => dimension.previewName === "source_x",
      )?.preservedInPreview,
    ).toBe(true);
    expect(
      preview.dimensions.find(
        (dimension) => dimension.previewName === "wave_offset",
      ),
    ).toMatchObject({
      scalarType: "double",
      preservedInPreview: false,
    });
  });
});
