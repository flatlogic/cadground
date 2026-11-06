import { describe, expect, it } from "vitest";
import { createMinimalGlb } from "../testing/createMinimalGlb";
import { loadReplicad } from "../cad/replicad";
import {
  MODEL_UNIT_SCALE_TO_METERS,
  modelDimensions,
  parseModelFile,
  placedModelParts,
} from "./modelImport";

describe("model import", () => {
  it("reads GLB mesh parts and places a Y-up model on the ground", async () => {
    const bytes = createMinimalGlb();
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const file = new File([buffer], "sample.glb", {
      type: "model/gltf-binary",
    });

    const parsed = await parseModelFile(file);
    const placed = placedModelParts(parsed, {
      scaleToMeters: 2,
      sourceUpAxis: "Y",
      anchor: "bottom-center",
      position: [10, 20, 3],
    });

    expect(parsed.format).toBe("glb");
    expect(parsed.defaultUnit).toBe("meters");
    expect(parsed.parts).toHaveLength(1);
    expect(parsed.parts[0]?.faces).toEqual([[0, 1, 2]]);
    expect(placed.bounds.min).toEqual([9, 20, 3]);
    expect(placed.bounds.max).toEqual([11, 20, 5]);
  });

  it("imports face-bearing PLY and rejects point-only PLY", async () => {
    const meshPly = `ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
element face 1
property list uchar int vertex_indices
end_header
0 0 0
1000 0 0
0 1000 0
3 0 1 2
`;
    const parsed = await parseModelFile(new File([meshPly], "plate.ply"));
    expect(parsed.parts[0]?.faces).toEqual([[0, 1, 2]]);
    expect(
      modelDimensions(
        parsed,
        MODEL_UNIT_SCALE_TO_METERS.millimeters,
        "Z",
      ),
    ).toEqual([1, 1, 0]);

    const cloudPly = `ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
end_header
0 0 0
1 0 0
0 1 0
`;
    await expect(
      parseModelFile(new File([cloudPly], "scan.ply")),
    ).rejects.toThrow("point cloud");
  });

  it("keeps OBJ groups as separate model parts", async () => {
    const obj = `o Cabinet
v 0 0 0
v 1 0 0
v 0 1 0
v 0 0 1
g Side
f 1 2 3
g Top
f 1 4 2
`;
    const parsed = await parseModelFile(new File([obj], "cabinet.obj"));

    expect(parsed.format).toBe("obj");
    expect(parsed.parts).toHaveLength(2);
    expect(parsed.parts.map(({ name }) => name)).toEqual(["Side", "Top"]);
  });

  it("imports STL triangle geometry with a millimeter default", async () => {
    const stl = `solid bracket
facet normal 0 0 1
  outer loop
    vertex 0 0 0
    vertex 100 0 0
    vertex 0 50 0
  endloop
endfacet
endsolid bracket
`;
    const parsed = await parseModelFile(new File([stl], "bracket.stl"));

    expect(parsed.format).toBe("stl");
    expect(parsed.defaultUnit).toBe("millimeters");
    expect(parsed.parts[0]?.faces).toEqual([[0, 1, 2]]);
    expect(modelDimensions(parsed, 0.001, "Z")).toEqual([0.1, 0.05, 0]);
  });

  it("reports unsupported external OBJ materials before placement", async () => {
    const obj = "mtllib cabinet.mtl\no Cabinet\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl Red\nf 1 2 3\n";
    const parsed = await parseModelFile(new File([obj], "cabinet.obj"));
    expect(parsed.parts[0]?.vertices).toEqual([[0, 0, 0], [1, 0, 0], [0, 1, 0]]);
    expect(parsed.warnings).toEqual([expect.stringContaining("cabinet.mtl")]);
    expect(parsed.warnings[0]).toContain("default colors");
  });

  it("keeps separate STEP solids as separate movable parts", async () => {
    const replicad = await loadReplicad();
    const left = replicad.makeBox([0, 0, 0], [1_000, 500, 250]);
    const right = replicad.makeBox([1_500, 0, 0], [2_000, 500, 250]);
    const compound = replicad.makeCompound([left, right]);
    try {
      const step = replicad.exportSTEP(
        [{ shape: compound, name: "Two boxes" }],
        { modelUnit: "MM", unit: "MM" },
      );
      const parsed = await parseModelFile(
        new File([step], "two-boxes.step", { type: "model/step" }),
      );

      expect(parsed.format).toBe("step");
      expect(parsed.parts).toHaveLength(2);
      expect(parsed.parts.map(({ name }) => name)).toEqual([
        "two-boxes · Part 1",
        "two-boxes · Part 2",
      ]);
      expect(parsed.parts.every(({ faces }) => faces.length === 12)).toBe(true);
    } finally {
      compound.delete();
    }
  });
});
