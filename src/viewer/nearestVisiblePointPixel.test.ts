import { describe, expect, it } from "vitest";
import { nearestVisiblePointPixel } from "./nearestVisiblePointPixel";

describe("nearestVisiblePointPixel", () => {
  it("finds the closest visible point inside the radius", () => {
    expect(
      nearestVisiblePointPixel(
        new Uint32Array([90, 20, 30]),
        new Uint32Array([100, 100, 104, 103, 110, 100]),
        [102, 102],
        5,
      ),
    ).toEqual({ pointId: 20, pixel: [104, 103] });
  });

  it("uses stable point ID as the equal-distance tie-breaker", () => {
    expect(
      nearestVisiblePointPixel(
        new Uint32Array([90, 20]),
        new Uint32Array([99, 100, 101, 100]),
        [100, 100],
        2,
      ),
    ).toEqual({ pointId: 20, pixel: [101, 100] });
  });

  it("returns undefined when no visible point is close enough", () => {
    expect(
      nearestVisiblePointPixel(
        new Uint32Array([20]),
        new Uint32Array([120, 120]),
        [100, 100],
        12,
      ),
    ).toBeUndefined();
  });
});
