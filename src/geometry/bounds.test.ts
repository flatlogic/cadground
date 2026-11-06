import { describe, expect, it } from "vitest";
import type { ShapeState } from "../core/types";
import { shapeGeometryBounds } from "./bounds";

describe("shapeGeometryBounds", () => {
  it("returns the world bounds of a rotated box", () => {
    const shape: ShapeState = {
      id: "shape-1",
      name: "Rotated box",
      kind: "box",
      position: [0, 0, 0],
      rotation: [0, 0, 90],
      parameters: { size: [2, 4, 6] },
      visible: true,
      color: "#00aaff",
    };

    const bounds = shapeGeometryBounds(shape);

    expect(bounds?.min[0]).toBeCloseTo(-2);
    expect(bounds?.min[1]).toBeCloseTo(-1);
    expect(bounds?.min[2]).toBeCloseTo(-3);
    expect(bounds?.max[0]).toBeCloseTo(2);
    expect(bounds?.max[1]).toBeCloseTo(1);
    expect(bounds?.max[2]).toBeCloseTo(3);
  });
});
