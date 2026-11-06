import { describe, expect, it } from "vitest";
import {
  axesFromQuaternion,
  normalizeSpatialVolume,
  pointInsideSpatialVolume,
  spatialVolumeBounds,
  spatialVolumeCorners,
} from "./spatialVolume";

describe("spatial volumes", () => {
  it("filters an OBB in its local axes, not its conservative world bounds", () => {
    const volume = normalizeSpatialVolume({
      kind: "obb",
      center: [0, 0, 0],
      axes: axesFromQuaternion([
        0,
        0,
        Math.sin(Math.PI / 8),
        Math.cos(Math.PI / 8),
      ]),
      halfExtents: [2, 0.25, 0.5],
    });
    const bounds = spatialVolumeBounds(volume);

    expect(pointInsideSpatialVolume([1, 1, 0], volume)).toBe(true);
    expect(pointInsideSpatialVolume([1.4, -1.4, 0], volume)).toBe(false);
    expect(bounds.min[0]).toBeLessThan(-1.5);
    expect(bounds.max[1]).toBeGreaterThan(1.5);
    expect(spatialVolumeCorners(volume)).toHaveLength(8);
  });

  it("treats quaternion input as active local-to-world [x,y,z,w]", () => {
    const [xAxis, yAxis, zAxis] = axesFromQuaternion([
      0,
      0,
      Math.SQRT1_2,
      Math.SQRT1_2,
    ]);

    expect(xAxis[0]).toBeCloseTo(0);
    expect(xAxis[1]).toBeCloseTo(1);
    expect(yAxis[0]).toBeCloseTo(-1);
    expect(yAxis[1]).toBeCloseTo(0);
    expect(zAxis).toEqual([0, 0, 1]);
  });

  it("rejects non-orthonormal or left-handed axes", () => {
    expect(() =>
      normalizeSpatialVolume({
        kind: "obb",
        center: [0, 0, 0],
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, -1],
        ],
        halfExtents: [1, 1, 1],
      }),
    ).toThrow(/right-handed/);
  });
});
