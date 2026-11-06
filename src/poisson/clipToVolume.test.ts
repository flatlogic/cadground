import { describe, expect, it } from "vitest";
import type { PoissonReconstructionResult } from "./types";
import { clipPoissonToVolume } from "./clipToVolume";

const fixture = (): PoissonReconstructionResult => ({
  method: "screened-poisson",
  vertices: [
    [-0.5, -0.5, 0],
    [0.5, -0.5, 0],
    [0, 0.5, 0],
    [2, 2, 0],
  ],
  faces: [
    [0, 1, 2],
    [1, 3, 2],
  ],
  statistics: {
    sourcePointCount: 4,
    eligiblePointCount: 4,
    inputPointCount: 4,
    usablePointCount: 4,
    estimatedPointSpacing: 0.1,
    depth: 8,
    rawVertexCount: 4,
    rawFaceCount: 2,
    vertexCount: 4,
    faceCount: 2,
    boundaryEdgeCount: 4,
    nonManifoldEdgeCount: 0,
    edgeManifold: true,
    vertexManifold: true,
    controls: {
      detail: "standard",
      trimStrength: 0.5,
      boundaryMode: "trim",
      depth: 8,
      targetFaces: 10_000,
    },
    elapsedSeconds: 1,
  },
  supportReport: {
    decision: "accept",
    accepted: true,
    confidence: 0.9,
    reasons: [],
    sourceBounds: { min: [-1, -1, -1], max: [2, 2, 1] },
    paddedBounds: { min: [-1, -1, -1], max: [2, 2, 1] },
    rawBounds: { min: [-1, -1, -1], max: [2, 2, 1] },
    outputBounds: { min: [-1, -1, -1], max: [2, 2, 1] },
    bounds: {
      padding: 0,
      rawEscapedVertexFraction: 0,
      outputEscapedVertexFraction: 0,
    },
    density: { trimQuantile: 0.2, threshold: 0.1 },
    support: {
      distance: 0.1,
      rawSupportedFaceFraction: 1,
      outputSupportedFaceFraction: 1,
    },
    cleanup: {
      afterBoundsFaceCount: 2,
      afterDensitySupportFaceCount: 2,
      afterComponentFaceCount: 2,
      retainedFaceFraction: 1,
      componentCountBefore: 1,
      componentCountAfter: 1,
      removedComponentCount: 0,
    },
  },
  warnings: [],
});

describe("clipPoissonToVolume", () => {
  it("removes faces escaping an exact oriented volume", () => {
    const clipped = clipPoissonToVolume(fixture(), {
      kind: "obb",
      center: [0, 0, 0],
      axes: [
        [Math.SQRT1_2, Math.SQRT1_2, 0],
        [-Math.SQRT1_2, Math.SQRT1_2, 0],
        [0, 0, 1],
      ],
      halfExtents: [1, 1, 1],
    });
    expect(clipped.faces).toEqual([[0, 1, 2]]);
    expect(clipped.vertices).toHaveLength(3);
    expect(
      clipped.supportReport.bounds.outputEscapedVertexFraction,
    ).toBe(0);
  });
});
