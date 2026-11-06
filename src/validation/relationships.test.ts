import { describe, expect, it } from "vitest";
import type {
  CadgroundSnapshot,
  ObbVolume,
  SceneObjectState,
  Vec3,
} from "../core/types";
import { analyzeRelationships } from "./relationships";

const identityObb = (min: Vec3, max: Vec3): ObbVolume => ({
  kind: "obb",
  center: min.map((value, axis) => (value + max[axis]!) / 2) as Vec3,
  axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  halfExtents: min.map(
    (value, axis) => (max[axis]! - value) / 2,
  ) as Vec3,
});

const sceneObject = (
  id: string,
  componentIds: string[],
  patch: Partial<Omit<SceneObjectState, "id" | "componentIds">> = {},
): SceneObjectState => ({
  id,
  name: id,
  class: "manufactured",
  planningVolume: identityObb([-1, -1, 0], [1, 1, 2]),
  visibility: "clear",
  evidence: "observed",
  confidence: 1,
  representation: "composed",
  surfacePolicy: "continuous",
  validationRule: "Verify the assembly relationships.",
  relationships: [],
  status: "modeled",
  componentIds,
  color: "#ffffff",
  visible: true,
  ...patch,
});

const snapshot = (): CadgroundSnapshot => ({
  camera: {
    position: [0, 0, 5],
    orientation: [0, 0, 0, 1],
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
  },
  modelRevision: 4,
  visibility: {
    pointCloud: true,
    cad: true,
    residualHeatmap: false,
  },
  shapes: [],
  surfaces: [],
  meshes: [],
  objects: [],
  regions: [],
});

describe("analyzeRelationships", () => {
  it("reports exact intersections between independent objects", () => {
    const scene = snapshot();
    scene.shapes.push(
      {
        id: "shape-1",
        name: "Wall",
        kind: "box",
        position: [0, 0, 1],
        parameters: { size: [1, 1, 2] },
        color: "#ffffff",
        visible: true,
      },
      {
        id: "shape-2",
        name: "Fixture",
        kind: "box",
        position: [0.4, 0, 1],
        parameters: { size: [1, 1, 1] },
        color: "#ffffff",
        visible: true,
      },
    );

    expect(analyzeRelationships(scene).potentialRelationships).toEqual([
      expect.objectContaining({
        pairId: "shape-1::shape-2",
        kind: "intersection",
        overlap: [0.6, 1, 1],
        minimumPenetration: 0.6,
        approximate: false,
      }),
    ]);
  });

  it("reports face contacts but suppresses them within one root object", () => {
    const scene = snapshot();
    scene.shapes.push(
      {
        id: "shape-1",
        name: "Tub",
        kind: "box",
        position: [0, 0, 0.5],
        parameters: { size: [2, 1, 1] },
        color: "#ffffff",
        visible: true,
      },
      {
        id: "shape-2",
        name: "Screen",
        kind: "box",
        position: [0, 0, 1.5],
        parameters: { size: [2, 0.1, 1] },
        color: "#ffffff",
        visible: true,
      },
    );

    expect(analyzeRelationships(scene).potentialRelationships).toEqual([
      expect.objectContaining({
        pairId: "shape-1::shape-2",
        kind: "contact",
        overlap: [2, 0.1, 0],
      }),
    ]);

    scene.objects.push(
      sceneObject("tub-part", ["shape-1"], {
        parentObjectId: "tub-assembly",
      }),
      sceneObject("screen-part", ["shape-2"], {
        parentObjectId: "tub-assembly",
      }),
      sceneObject("tub-assembly", [], {
        childObjectIds: ["tub-part", "screen-part"],
      }),
    );
    expect(analyzeRelationships(scene).potentialRelationships).toEqual([]);
  });

  it("reports conservative mesh contacts as approximate", () => {
    const scene = snapshot();
    scene.shapes.push({
      id: "shape-1",
      name: "Floor",
      kind: "box",
      position: [0, 0, -0.05],
      parameters: { size: [2, 2, 0.1] },
      color: "#ffffff",
      visible: true,
    });
    scene.meshes.push({
      id: "mesh-1",
      name: "Fixture",
      vertices: [
        [-0.5, -0.5, 0],
        [0.5, -0.5, 0],
        [0, 0.5, 1],
      ],
      faces: [[0, 1, 2]],
      color: "#ffffff",
      visible: true,
    });

    expect(analyzeRelationships(scene).potentialRelationships).toEqual([
      expect.objectContaining({
        pairId: "mesh-1::shape-1",
        kind: "contact",
        approximate: true,
      }),
    ]);
  });

  it("ignores reference meshes", () => {
    const scene = snapshot();
    scene.shapes.push({
      id: "shape-1",
      name: "Wall",
      kind: "box",
      position: [0, 0, 0],
      parameters: { size: [2, 2, 2] },
      color: "#ffffff",
      visible: true,
    });
    scene.meshes.push({
      id: "mesh-1",
      name: "Scene reference",
      vertices: [
        [-1, -1, 0],
        [1, -1, 0],
        [0, 1, 1],
      ],
      faces: [[0, 1, 2]],
      color: "#ffffff",
      visible: true,
      reference: true,
    });

    const result = analyzeRelationships(scene);
    expect(result.entityCount).toBe(1);
    expect(result.potentialRelationships).toEqual([]);
  });

  it("includes zero-thickness wall surfaces as approximate contacts", () => {
    const scene = snapshot();
    scene.shapes.push({
      id: "shape-1",
      name: "Bathtub",
      kind: "box",
      position: [0, 0, 0.5],
      parameters: { size: [2, 1, 1] },
      color: "#ffffff",
      visible: true,
    });
    scene.surfaces.push({
      id: "surface-1",
      name: "Wall",
      kind: "plane",
      frame: {
        origin: [0, 0, 1],
        rotation: [0, 0, 0],
      },
      parameters: {},
      domain: {
        u: [-1, 1],
        v: [-1, 1],
      },
      color: "#ffffff",
      visible: true,
    });

    expect(analyzeRelationships(scene)).toMatchObject({
      entityCount: 2,
      skippedSurfaceCount: 0,
      potentialRelationships: [
        {
          pairId: "shape-1::surface-1",
          kind: "contact",
          approximate: true,
        },
      ],
    });
  });
});
