import { describe, expect, it } from "vitest";
import { resolvePictureVisibility } from "./CadgroundApp";

describe("resolvePictureVisibility", () => {
  it("leaves manual and explicitly current captures unchanged", () => {
    expect(resolvePictureVisibility(undefined, true)).toBeUndefined();
    expect(resolvePictureVisibility("current", true)).toBeUndefined();
  });

  it("defaults GLB picture requests to the source mesh and points", () => {
    expect(resolvePictureVisibility("mesh-points", true)).toEqual({
      sourceMesh: true,
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    });
  });

  it("falls back to points when mesh-points is used on a point-only scene", () => {
    expect(resolvePictureVisibility("mesh-points", false)).toEqual({
      sourceMesh: false,
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    });
  });

  it("shows imported CAD in default model-only pictures", () => {
    const cadOnly = { sourceMesh: false, pointCloud: false, cad: true, residualHeatmap: false };
    for (const view of ["mesh-points", "points-cad", "all"] as const) {
      expect(resolvePictureVisibility(view, false, false)).toEqual(cadOnly);
    }
    expect(() => resolvePictureVisibility("points", false, false)).toThrow("no point cloud");
  });

  it("supports explicit source, CAD, and combined picture views", () => {
    expect(resolvePictureVisibility("mesh-cad", true)).toEqual({
      sourceMesh: true,
      pointCloud: false,
      cad: true,
      residualHeatmap: false,
    });
    expect(resolvePictureVisibility("points-cad", true)).toEqual({
      sourceMesh: false,
      pointCloud: true,
      cad: true,
      residualHeatmap: false,
    });
    expect(resolvePictureVisibility("all", true)).toEqual({
      sourceMesh: true,
      pointCloud: true,
      cad: true,
      residualHeatmap: false,
    });
  });

  it("rejects mesh-only capture when the scene has no source mesh", () => {
    expect(() => resolvePictureVisibility("mesh", false)).toThrow(
      "This scene has no textured source mesh.",
    );
  });
});
