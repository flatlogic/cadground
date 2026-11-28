import { describe, expect, it } from "vitest";
import type { BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import {
  parseSceneExport,
  serializeSceneExport,
} from "./sceneExchange";

const documentForTest = (): BrowserSceneDocument => ({
  source: { kind: "builtin", id: "cube" },
  scene: {
    ...new CadgroundEngine().snapshot(),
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
        halfExtents: [1, 1, 1],
      },
      centroid: [0, 0, 0],
    },
  },
});

describe("sceneExchange", () => {
  it("round-trips a complete scene with reconstruction metadata", () => {
    const document = documentForTest();
    const obb = {
      kind: "obb" as const,
      center: [-2.52574, 1.15831, 31.36408] as [
        number,
        number,
        number,
      ],
      axes: [
        [-0.1800480196617701, 0.983657821915556, 4.680247877585742e-7],
        [-0.9819255665398555, -0.17973092065977964, -0.05932097381341442],
        [-0.05835145577668697, -0.010681083425017862, 0.9982389604025725],
      ] as [
        [number, number, number],
        [number, number, number],
        [number, number, number],
      ],
      halfExtents: [0.2105, 0.11, 1.1905] as [
        number,
        number,
        number,
      ],
    };
    document.scene.shapes.push({
      id: "shape-1",
      name: "Recovered wall",
      kind: "box",
      position: [0, 0, 1],
      parameters: { size: [2, 0.2, 2] },
      color: "#4488aa",
      visible: true,
    });
    document.scene.regions.push({
      id: "region-1",
      name: "Rotated telecom antenna",
      volume: obb,
      sourcePointCount: 6_277,
      eligiblePointCount: 6_101,
      mode: "inspect",
    });
    document.scene.drones![0]!.focus = {
      regionId: "region-1",
      volume: obb,
    };

    const parsed = parseSceneExport(
      serializeSceneExport(document, {
        reconstructionId: "run-1",
        sessionRevision: 12,
        exportedAt: "2026-07-26T08:00:00.000Z",
      }),
    );

    expect(parsed).toMatchObject({
      format: "cadground-scene",
      version: 3,
      reconstructionId: "run-1",
      sessionRevision: 12,
      modelRevision: document.scene.modelRevision,
      document: {
        source: { kind: "builtin", id: "cube" },
        scene: {
          shapes: [{ id: "shape-1", name: "Recovered wall" }],
        },
      },
    });
    expect(parsed.document.scene.regions[0]?.volume).toEqual(obb);
    expect(parsed.document.scene.drones?.[0]?.focus?.volume).toEqual(obb);
    expect(parsed.document.scene.regions[0]).not.toHaveProperty(
      "pointCount",
    );
  });

  it("accepts an older raw BrowserSceneDocument export", () => {
    const document = documentForTest();
    expect(parseSceneExport(JSON.stringify(document)).document).toEqual(
      document,
    );
  });

  it("rejects unrelated JSON", () => {
    expect(() => parseSceneExport('{"hello":"world"}')).toThrow(
      "not a supported CADground scene export",
    );
  });
});
