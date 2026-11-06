import { describe, expect, it } from "vitest";
import type { BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { exportCadScene } from "./cadExport";

const documentWithBox = (): BrowserSceneDocument => {
  const engine = new CadgroundEngine();
  engine.addShape("box", {
    position: [0, 0, 0],
    rotation: [0, 0, 90],
    parameters: { size: [2, 4, 6] },
  });
  const scene = engine.snapshot();
  scene.shapes[0]!.name = "Named reconstruction box";
  return {
    source: { kind: "builtin", id: "cube" },
    scene: {
      ...scene,
      coordinates: {
        units: "meters",
        handedness: "right",
        upAxis: "Z",
      },
      pointCloud: {
        name: "Cube",
        pointCount: 8,
        volume: {
          kind: "obb",
          center: [0, 0, 0],
          axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
          halfExtents: [2, 2, 3],
        },
        centroid: [0, 0, 0],
      },
    },
  };
};

const documentWithPlane = (): BrowserSceneDocument => {
  const engine = new CadgroundEngine();
  engine.addSurface("plane", {
    frame: {
      origin: [2, 3, 4],
      rotation: [90, 0, 30],
    },
    domain: {
      u: [-2, 2],
      v: [-1, 1],
    },
  });
  const scene = engine.snapshot();
  scene.surfaces[0]!.name = "Exact reconstruction plane";
  return {
    source: { kind: "builtin", id: "cube" },
    scene: {
      ...scene,
      coordinates: {
        units: "meters",
        handedness: "right",
        upAxis: "Z",
      },
      pointCloud: {
        name: "Cube",
        pointCount: 8,
        volume: {
          kind: "obb",
          center: [0, 0, 0],
          axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
          halfExtents: [2, 2, 3],
        },
        centroid: [0, 0, 0],
      },
    },
  };
};

const documentWithPlaneOpening = (): BrowserSceneDocument => {
  const engine = new CadgroundEngine();
  engine.addSurface("plane", {
    boundary: {
      outer: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
      holes: [
        [
          [-0.5, -0.5],
          [-0.5, 0.5],
          [0.5, 0.5],
          [0.5, -0.5],
        ],
      ],
    },
  });
  const document = documentWithPlane();
  document.scene.surfaces = engine.snapshot().surfaces;
  document.scene.surfaces[0]!.name = "Plane with true opening";
  return document;
};

describe("CAD export", () => {
  it("writes a binary STL in millimeters", async () => {
    const exported = await exportCadScene(documentWithBox(), "stl");
    const view = new DataView(
      exported.bytes.buffer,
      exported.bytes.byteOffset,
      exported.bytes.byteLength,
    );

    expect(exported.mimeType).toBe("model/stl");
    expect(view.getUint32(80, true)).toBe(12);

    const coordinates: number[][] = [[], [], []];
    for (let offset = 84; offset < exported.bytes.byteLength; offset += 50) {
      for (let vertex = 0; vertex < 3; vertex += 1) {
        for (let axis = 0; axis < 3; axis += 1) {
          coordinates[axis]!.push(
            view.getFloat32(offset + 12 + vertex * 12 + axis * 4, true),
          );
        }
      }
    }
    expect(Math.min(...coordinates[0]!)).toBeCloseTo(-2_000);
    expect(Math.max(...coordinates[0]!)).toBeCloseTo(2_000);
    expect(Math.min(...coordinates[1]!)).toBeCloseTo(-1_000);
    expect(Math.max(...coordinates[1]!)).toBeCloseTo(1_000);
    expect(Math.min(...coordinates[2]!)).toBeCloseTo(-3_000);
    expect(Math.max(...coordinates[2]!)).toBeCloseTo(3_000);
  });

  it("writes a named STEP model with millimeter units", async () => {
    const exported = await exportCadScene(documentWithBox(), "step");
    const contents = new TextDecoder().decode(exported.bytes);

    expect(exported.mimeType).toBe("model/step");
    expect(contents.startsWith("ISO-10303-21;")).toBe(true);
    expect(contents).toContain("Named reconstruction box");
    expect(contents).toContain("SI_UNIT(.MILLI.,.METRE.)");
  });

  it("preserves an analytic plane as one STEP face", async () => {
    const exported = await exportCadScene(documentWithPlane(), "step");
    const contents = new TextDecoder().decode(exported.bytes);

    expect(contents).toContain("Exact reconstruction plane");
    expect(contents.match(/ADVANCED_FACE/g)).toHaveLength(1);
    expect(contents.match(/= PLANE\(/g)).toHaveLength(1);
    expect(contents.match(/ORIENTED_EDGE/g)).toHaveLength(4);
  });

  it("exports a planar opening as an inner STEP face boundary", async () => {
    const exported = await exportCadScene(documentWithPlaneOpening(), "step");
    const contents = new TextDecoder().decode(exported.bytes);

    expect(contents).toContain("Plane with true opening");
    expect(contents.match(/ADVANCED_FACE/g)).toHaveLength(1);
    expect(contents.match(/= PLANE\(/g)).toHaveLength(1);
    expect(contents.match(/ORIENTED_EDGE/g)).toHaveLength(8);
    expect(contents.match(/= FACE_BOUND\(/g)).toHaveLength(2);
  });
});
