import { describe, expect, it } from "vitest";
import { resolvePoissonControls } from "./controls";

describe("resolvePoissonControls", () => {
  it("uses conservative regional defaults", () => {
    expect(resolvePoissonControls()).toEqual({
      detail: "standard",
      trimStrength: 0.35,
      boundaryMode: "trim",
      boundaryPadding: undefined,
      depth: 8,
      targetFaces: 200_000,
    });
  });

  it("maps compact detail controls to worker settings", () => {
    expect(
      resolvePoissonControls({
        detail: "high",
        trimStrength: 0.7,
        boundaryMode: "close",
        boundaryPadding: 0.025,
      }),
    ).toEqual({
      detail: "high",
      trimStrength: 0.7,
      boundaryMode: "close",
      boundaryPadding: 0.025,
      depth: 9,
      targetFaces: 500_000,
    });
  });

  it("keeps legacy depth and face overrides for existing callers", () => {
    expect(
      resolvePoissonControls(
        { detail: "draft" },
        { depth: 10, targetFaces: 750_000 },
      ),
    ).toMatchObject({
      detail: "draft",
      depth: 10,
      targetFaces: 750_000,
    });
  });

  it.each([
    [{ trimStrength: -0.01 }, "between 0 and 1"],
    [{ trimStrength: 1.01 }, "between 0 and 1"],
    [{ boundaryPadding: -0.01 }, "cannot be negative"],
  ] as const)("rejects unsafe controls", (controls, message) => {
    expect(() => resolvePoissonControls(controls)).toThrow(message);
  });
});
