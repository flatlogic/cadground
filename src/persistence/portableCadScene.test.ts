import { describe, expect, it } from "vitest";
import type { BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { meshTopologyKey } from "../geometry/regionMembership";
import { portableCadScene } from "./portableCadScene";
import { parseSceneExport, serializeSceneExport } from "./sceneExchange";

const fixture = (): BrowserSceneDocument => {
  const engine = new CadgroundEngine();
  const shape = engine.addShape("box", {
    position: [1, 2, 3], rotation: [10, 20, 30], parameters: { size: [2, 3, 4] },
  });
  engine.updateComponent(shape.id, { visible: false });
  engine.addSurface("plane");
  engine.addMesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2]], "Panel");
  engine.createObject({
    id: "assembly", name: "Assembly", class: "structure", visibility: "clear",
    evidence: "observed", confidence: 1, representation: "composed",
    surfacePolicy: "not-applicable", validationRule: "Inspect the assembly",
    relationships: [], status: "modeled", componentIds: [shape.id, "surface-1", "mesh-1"],
    color: "#1689a2", visible: true, notes: "Keep the measured tilt.",
  });
  return {
    source: { kind: "shared-file", id: "tower", name: "Tower.laz" },
    scene: {
      ...engine.snapshot(),
      coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
      pointCloud: {
        name: "Tower", pointCount: 215_356_646,
        sourceKey: "shared-file:tower",
        geometryAsset: { projectFilePath: "outputs/scan.ply", url: "http://localhost/scan.ply" },
        volume: { kind: "obb", center: [0, 0, 16], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [10, 10, 16] },
        centroid: [0, 0, 16],
      },
    },
  };
};

describe("portable CADground scenes", () => {
  it("reopens and edits all CAD without the source scan, preserving hidden components and objects", () => {
    const original = fixture();
    const before = structuredClone(original);
    const portable = parseSceneExport(serializeSceneExport(portableCadScene(original))).document;
    expect(portable.source).toEqual({ kind: "model", id: "shared-file-tower-cad", name: "Tower" });
    expect(portable.scene.pointCloud.pointCount).toBe(0);
    expect(portable.scene.pointCloud).not.toHaveProperty("geometryAsset");
    expect(portable.scene.visibility).toMatchObject({ cad: true, pointCloud: false, sourceMesh: false });
    const engine = new CadgroundEngine();
    const restored = engine.restore(portable.scene, null);
    expect(restored.shapes).toEqual(original.scene.shapes);
    expect(restored.surfaces).toEqual(original.scene.surfaces);
    expect(restored.meshes).toEqual(original.scene.meshes);
    expect(restored.objects).toEqual(original.scene.objects);
    engine.updateShape("shape-1", { position: [4, 5, 6] });
    expect(engine.snapshot().shapes[0]!.position).toEqual([4, 5, 6]);
    expect(original).toEqual(before);
    expect(portableCadScene(portable).source).toEqual(portable.source);
  });

  it("removes local asset dependencies and scan masks but retains exact CAD face selections", () => {
    const original = fixture();
    const mesh = original.scene.meshes[0]!;
    mesh.geometryAsset = { projectFilePath: "outputs/mesh.json", url: "http://localhost/mesh.json" };
    mesh.reconstruction = {
      method: "manual", scope: "local",
      asset: { id: "asset", url: "http://localhost/asset", path: "/home/operator/mesh.ply", vertexCount: 3, faceCount: 1 },
    };
    const object = original.scene.objects[0]!;
    object.objectDescription = "Tower assembly";
    object.discoveryPictureIds = ["picture-1"];
    object.surfaceExtraction = { status: "ready", pointIds: [0], pictures: [{
      pictureId: "picture-1", maskImagePath: "/home/operator/mask.png",
      coloredImagePath: "/home/operator/color.png", pointIds: [0],
    }] };
    object.evidence = "external-design";
    object.representation = "source-topology";
    object.importedModel = {
      format: "step", originalName: "design.step", projectFilePath: "files/design.step",
      unit: "meters", scaleMultiplier: 1, scaleToMeters: 1, sourceUpAxis: "Z",
      anchor: "origin", position: [0, 0, 0],
    };
    const mask = {
      kind: "mesh-face-mask" as const, meshId: mesh.id, topologyKey: meshTopologyKey(mesh),
      faceCount: 1, encoding: "base64-bitset-lsb0-v1" as const, data: "AQ==",
    };
    original.scene.regions.push({
      id: "selection", name: "Selected face", mode: "inspect",
      volume: original.scene.pointCloud.volume, sourcePointCount: 1, eligiblePointCount: 1,
      membershipAsset: { projectFilePath: "outputs/mask.json", url: "http://localhost/mask.json" },
      membership: { kind: "selection", items: [mask, {
        kind: "point-mask", sourceKey: "shared-file:tower", pointCloudPointCount: 1,
        encoding: "base64-bitset-lsb0-v1", data: "AQ==",
      }] },
    });
    const portable = portableCadScene(original);
    expect(JSON.stringify(portable)).not.toMatch(/localhost|\/home\/operator|files\/design/);
    expect(portable.scene.meshes[0]!.vertices).toEqual(mesh.vertices);
    expect(portable.scene.regions[0]!.membership).toEqual({ kind: "selection", items: [mask] });
    expect(portable.scene.objects[0]!.componentIds).toEqual(object.componentIds);
    expect(() => new CadgroundEngine().restore(portable.scene, null)).not.toThrow();
  });
});
