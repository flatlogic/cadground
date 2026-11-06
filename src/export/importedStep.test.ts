import { beforeAll, describe, expect, it } from "vitest";
import { loadReplicad } from "../cad/replicad";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { createModelProject } from "../import/modelProject";
import { parseModelFile, prepareImportedModel } from "../import/modelImport";
import { exportCadScene } from "./cadExport";

describe("original STEP geometry", () => {
  let file: File;
  beforeAll(async () => {
    const cad = await loadReplicad();
    const cylinder = cad.makeCylinder(25, 100, [100, 200, 300], [0, 0, 1]);
    try {
      const step = cad.exportSTEP([{ shape: cylinder }], { modelUnit: "MM", unit: "INCH" });
      file = new File([step], "valve.STP");
    } finally {
      cylinder.delete();
    }
  });

  it("round-trips an exact cylinder in scene units, with its anchor, rotations and a separate generated solid", async () => {
    const doc = await createModelProject(file);
    const model = await parseModelFile(file);
    const engine = new CadgroundEngine();
    const { object } = engine.addImportedModel(prepareImportedModel(model, file.name, "files/valve.STP", {
      sourceUpAxis: "Y", scaleMultiplier: 2, anchor: "bottom-center", position: [1, 2, 3], rotation: [30, 20, -10],
    }));
    engine.moveObject(object.id, [0.4, -0.2, 0.1], [0, 0, 90]);
    engine.addShape("box", { position: [6, 6, 6], parameters: { size: [1, 1, 1] } });
    Object.assign(doc.scene, engine.snapshot());
    expect(doc.scene.objects[0]!.importedModel!.stepSurfaceAreaM2).toBeCloseTo(2 * Math.PI * 0.05 * (0.05 + 0.2), 6);
    const cad = await loadReplicad();
    // Run twice in the same kernel: an export must not change units for the next import.
    for (let n = 0; n < 2; n++) {
      const result = await exportCadScene(doc, "step", async path => {
        expect(path).toBe("files/valve.STP");
        return file;
      });
      const assembly = await cad.importSTEP(new Blob([result.bytes.slice().buffer]));
      try {
        const solids = [...cad.iterTopo(assembly.wrapped, "solid")].map(s => cad.cast(s));
        try {
          expect(solids).toHaveLength(2);
          const body = solids.find(s => {
            const faces = s.faces;
            try {
              return faces.some(f => f.geomType === "CYLINDRE");
            } finally {
              for (const face of faces) face.delete();
            }
          })!;
          expect(cad.isShape3D(body)).toBe(true);
          if (!cad.isShape3D(body)) throw new Error("Expected a solid");
          expect(cad.measureVolume(body)).toBeCloseTo(Math.PI * 50 ** 2 * 200, 2);
          const bbox = body.boundingBox;
          const [min, max] = bbox.bounds;
          bbox.delete();
          expect(max[0] - min[0]).toBeCloseTo(200, 4);
          expect(max[1] - min[1]).toBeCloseTo(100, 4);
          expect(max[2] - min[2]).toBeCloseTo(100, 4);
          const preview = doc.scene.meshes[0]!.vertices;
          for (const axis of [0, 1, 2] as const) {
            // The preview approximates a circle to within the tessellator tolerance.
            expect(Math.abs(min[axis] - Math.min(...preview.map(v => v[axis] * 1000)))).toBeLessThan(0.25);
            expect(Math.abs(max[axis] - Math.max(...preview.map(v => v[axis] * 1000)))).toBeLessThan(0.25);
          }
        } finally {
          for (const solid of solids) solid.delete();
        }
      } finally {
        assembly.delete();
      }
    }
  });

  it("requires the matching source, supports old placement records and keeps STL available for mesh edits", async () => {
    const doc = await createModelProject(file);
    const source = doc.scene.objects[0]!.importedModel!;
    await expect(exportCadScene(doc, "step", async () => { throw new Error("ENOENT"); })).rejects.toThrow("files/valve.STP");
    await expect(exportCadScene(doc, "step", async () => new Blob(["replacement"]))).rejects.toThrow("has changed");
    delete source.sha256;
    const result = await exportCadScene(doc, "step", async () => file);
    expect(new TextDecoder().decode(result.bytes)).toContain("CYLINDRICAL_SURFACE");
    doc.scene.meshes[0]!.vertices = doc.scene.meshes[0]!.vertices.slice(1);
    await expect(exportCadScene(doc, "step", async () => file)).rejects.toThrow("differ");
    doc.scene.meshes[0]!.vertices = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
    doc.scene.meshes[0]!.faces = [[0, 1, 2]];
    expect((await exportCadScene(doc, "stl")).bytes.byteLength).toBe(134);
  });
});
