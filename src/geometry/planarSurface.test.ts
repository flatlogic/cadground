import { describe, expect, it } from "vitest";
import type { PlanarSurfaceBoundary } from "../core/types";
import {
  closestPointInPlanarSurface,
  planarSurfaceBoundaryDomain,
  pointInPlanarSurface,
  triangulatePlanarSurface,
  validatePlanarSurfaceBoundary,
} from "./planarSurface";

const boundaryWithOpening = (): PlanarSurfaceBoundary => ({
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
});

describe("planar surface boundaries", () => {
  it("triangulates an outer loop while preserving a true opening", () => {
    const triangulated = triangulatePlanarSurface(boundaryWithOpening());
    const area = triangulated.triangles.reduce((sum, triangle) => {
      const first = triangulated.vertices[triangle[0]]!;
      const second = triangulated.vertices[triangle[1]]!;
      const third = triangulated.vertices[triangle[2]]!;
      return (
        sum +
        Math.abs(
          (second[0] - first[0]) * (third[1] - first[1]) -
            (second[1] - first[1]) * (third[0] - first[0]),
        ) /
          2
      );
    }, 0);

    expect(area).toBeCloseTo(15);
    expect(pointInPlanarSurface([1, 1], boundaryWithOpening())).toBe(true);
    expect(pointInPlanarSurface([0, 0], boundaryWithOpening())).toBe(false);
    expect(closestPointInPlanarSurface([0, 0], boundaryWithOpening())).toEqual([
      -0.5,
      0,
    ]);
    expect(planarSurfaceBoundaryDomain(boundaryWithOpening())).toEqual({
      u: [-2, 2],
      v: [-2, 2],
    });
  });

  it("rejects invalid and overlapping loops", () => {
    expect(() =>
      validatePlanarSurfaceBoundary({
        outer: [
          [-1, -1],
          [1, 1],
          [-1, 1],
          [1, -1],
        ],
        holes: [],
      }),
    ).toThrow("self-intersect");

    expect(() =>
      validatePlanarSurfaceBoundary({
        ...boundaryWithOpening(),
        holes: [
          boundaryWithOpening().holes[0]!,
          [
            [0, 0],
            [0, 1],
            [1, 1],
            [1, 0],
          ],
        ],
      }),
    ).toThrow("must not touch, overlap, or contain");
  });
});
