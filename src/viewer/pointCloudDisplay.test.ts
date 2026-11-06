import { describe, expect, it } from "vitest";
import {
  droneVisualScale,
  pointHighlightStyle,
  pointPickThreshold,
  pointSizeForCloud,
  sceneHelperScale,
} from "./pointCloudDisplay";

describe("point cloud display sizing", () => {
  it("scales dense point splats with the cloud instead of absolute meters", () => {
    expect(pointSizeForCloud(0.105, 35_947)).toBeCloseTo(
      (0.105 / Math.sqrt(35_947)) * 2.5,
    );
    expect(pointSizeForCloud(2.5, 17_500)).toBeCloseTo(
      (2.5 / Math.sqrt(17_500)) * 2.5,
    );
  });

  it("caps extremely sparse and dense clouds relative to their radius", () => {
    expect(pointSizeForCloud(1.8, 24)).toBeCloseTo((1.8 / 18) * 2.5);
    expect(pointSizeForCloud(2, 10_000_000)).toBeCloseTo(
      (2 / 1_000) * 2.5,
    );
  });

  it("keeps picking tolerance proportional to the rendered cloud", () => {
    expect(pointPickThreshold(0.0006, 0.105)).toBeCloseTo(0.0012);
    expect(pointPickThreshold(0.00001, 0.105)).toBeCloseTo(0.105 / 500);
  });

  it("pulses selected points while fading them over two minutes", () => {
    const duration = 120_000;
    expect(pointHighlightStyle(0, duration)).toEqual({
      opacity: 1,
      sizeScale: 3.2,
      expired: false,
    });
    expect(pointHighlightStyle(600, duration).opacity).toBeLessThan(0.36);
    expect(pointHighlightStyle(60_000, duration).opacity).toBeCloseTo(0.5);
    expect(pointHighlightStyle(duration, duration)).toEqual({
      opacity: 0,
      sizeScale: 3.2,
      expired: true,
    });
  });

  it("scales the origin helper with the cloud", () => {
    expect(sceneHelperScale(0.105)).toBeCloseTo(0.042);
    expect(sceneHelperScale(2.5)).toBe(1);
    expect(sceneHelperScale(0.001)).toBe(0.02);
    expect(sceneHelperScale(100)).toBe(8);
  });

  it("keeps the visible drone craft near one twentieth of scene length", () => {
    expect(droneVisualScale(2.5)).toBeCloseTo(0.1);
    expect(droneVisualScale(2.5) * 1.25).toBeCloseTo(2.5 / 20);
    expect(droneVisualScale(100) * 1.25).toBeCloseTo(5);
  });
});
