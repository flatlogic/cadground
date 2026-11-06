import { describe, expect, it } from "vitest";
import {
  countPointRegionMaskPoints,
  createPointRegionMask,
  decodePointRegionMask,
  encodePointRegionMask,
  pointIdsFromRegionMask,
  pointRegionMaskHas,
  setPointRegionMaskPoint,
  validatePointRegionMask,
} from "./pointRegionMask";

describe("pointRegionMask", () => {
  it("round-trips exact point IDs with LSB-first bit ordering", () => {
    const mask = createPointRegionMask(19);
    for (const pointId of [0, 1, 7, 8, 17, 18]) {
      expect(setPointRegionMaskPoint(mask, pointId, true)).toBe(true);
    }
    expect(setPointRegionMaskPoint(mask, 8, true)).toBe(false);

    const restored = decodePointRegionMask(
      encodePointRegionMask(mask),
      19,
    );
    expect(countPointRegionMaskPoints(restored)).toBe(6);
    expect(pointIdsFromRegionMask(restored, 19)).toEqual([
      0, 1, 7, 8, 17, 18,
    ]);
    expect(pointRegionMaskHas(restored, 9)).toBe(false);
  });

  it("removes points and rejects bits beyond the source cloud", () => {
    const mask = createPointRegionMask(10);
    setPointRegionMaskPoint(mask, 9, true);
    expect(setPointRegionMaskPoint(mask, 9, false)).toBe(true);
    expect(countPointRegionMaskPoints(mask)).toBe(0);

    mask[1] = 0b1000_0000;
    expect(() => validatePointRegionMask(mask, 10)).toThrow(
      "selects IDs beyond",
    );
  });

  it("rejects masks with the wrong byte length", () => {
    expect(() => validatePointRegionMask(new Uint8Array(1), 9)).toThrow(
      "expected 2",
    );
  });
});
