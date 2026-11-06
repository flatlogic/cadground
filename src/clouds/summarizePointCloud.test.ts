import {
  BufferGeometry,
  Float32BufferAttribute,
} from "three";
import { describe, expect, it } from "vitest";
import { summarizePointCloud } from "./summarizePointCloud";

describe("summarizePointCloud", () => {
  it("reports a canonical OBB and centroid in scene coordinates", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(
        [
          -2, 1, 0,
          4, 3, 2,
          1, 2, 7,
        ],
        3,
      ),
    );

    expect(summarizePointCloud(geometry, "sample.ply")).toEqual({
      name: "sample.ply",
      pointCount: 3,
      volume: {
        kind: "obb",
        center: [1, 2, 3.5],
        axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        halfExtents: [3, 1, 3.5],
      },
      centroid: [1, 2, 3],
      topology: {
        kind: "points",
        faceCount: 0,
      },
    });
  });

  it("reports source triangle topology when faces are present", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(
        [
          0, 0, 0,
          1, 0, 0,
          0, 1, 0,
        ],
        3,
      ),
    );
    geometry.setIndex([0, 1, 2]);

    expect(
      summarizePointCloud(geometry, "triangle.ply").topology,
    ).toEqual({
      kind: "triangle-mesh",
      faceCount: 1,
    });
  });
});
