import { describe, expect, it } from "vitest";
import type {
  BsplineSurfaceParameters,
  SurfaceState,
} from "../core/types";
import {
  bsplineSurfaceVolume,
  evaluateBsplineSurface,
  tessellateBsplineSurface,
  validateBsplineSurfaceParameters,
} from "./bsplineSurface";

const parameters: BsplineSurfaceParameters = {
  degreeU: 3,
  degreeV: 3,
  knotsU: [0, 0, 0, 0, 1, 1, 1, 1],
  knotsV: [0, 0, 0, 0, 1, 1, 1, 1],
  controlPoints: Array.from({ length: 4 }, (_row, u) =>
    Array.from({ length: 4 }, (_column, v) => [
      u / 3,
      v / 3,
      0.2 * Math.sin((u / 3) * Math.PI) * Math.sin((v / 3) * Math.PI),
    ]),
  ),
};

const surface: Pick<SurfaceState, "frame" | "parameters" | "domain"> = {
  frame: { origin: [2, 3, 4], rotation: [0, 0, 0] },
  parameters,
  domain: { u: [0, 1], v: [0, 1] },
};

describe("B-spline surfaces", () => {
  it("evaluates its bounded control-grid corners exactly", () => {
    expect(evaluateBsplineSurface(parameters, 0, 0)).toEqual([0, 0, 0]);
    const oppositeCorner = evaluateBsplineSurface(parameters, 1, 1);
    expect(oppositeCorner[0]).toBeCloseTo(1);
    expect(oppositeCorner[1]).toBeCloseTo(1);
    expect(oppositeCorner[2]).toBeCloseTo(0);
    expect(evaluateBsplineSurface(parameters, 0.5, 0.5)[2]).toBeGreaterThan(0);
  });

  it("tessellates predictably and derives a finite OBB", () => {
    const tessellation = tessellateBsplineSurface(surface, 2, 3);
    expect(tessellation.vertices).toHaveLength(12);
    expect(tessellation.faces).toHaveLength(6);
    expect(tessellation.vertices[0]).toEqual([2, 3, 4]);
    const volume = bsplineSurfaceVolume(surface);
    expect(volume.kind).toBe("obb");
    expect(volume.halfExtents.every(Number.isFinite)).toBe(true);
  });

  it("rejects malformed knot vectors loudly", () => {
    expect(() =>
      validateBsplineSurfaceParameters({
        ...parameters,
        knotsU: [0, 0, 1, 1],
      }),
    ).toThrow("needs 8 knots");
  });
});
