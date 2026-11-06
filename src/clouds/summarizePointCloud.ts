import type { BufferGeometry } from "three";
import type { PointCloudSummary } from "../bridge/protocol";
import type { Vec3 } from "../core/types";

const tuple = (x: number, y: number, z: number): Vec3 => [x, y, z];

export const summarizePointCloud = (
  geometry: BufferGeometry,
  name: string,
): PointCloudSummary => {
  geometry.computeBoundingBox();
  const position = geometry.getAttribute("position");
  const pointCount = position?.count ?? 0;
  const index = geometry.getIndex();
  const topology = index && index.count >= 3
    ? {
        kind: "triangle-mesh" as const,
        faceCount: Math.floor(index.count / 3),
      }
    : {
        kind: "points" as const,
        faceCount: 0,
      };
  const bounds = geometry.boundingBox;

  const min = bounds
    ? tuple(bounds.min.x, bounds.min.y, bounds.min.z)
    : tuple(0, 0, 0);
  const max = bounds
    ? tuple(bounds.max.x, bounds.max.y, bounds.max.z)
    : tuple(0, 0, 0);
  const size = tuple(
    max[0] - min[0],
    max[1] - min[1],
    max[2] - min[2],
  );
  const center = tuple(
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  );

  if (!position || pointCount === 0) {
    return {
      name,
      pointCount,
      topology,
      volume: {
        kind: "obb",
        center,
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents: size.map((extent) => Math.max(extent / 2, 1e-6)) as Vec3,
      },
      centroid: center,
    };
  }

  let x = 0;
  let y = 0;
  let z = 0;
  for (let index = 0; index < pointCount; index += 1) {
    x += position.getX(index);
    y += position.getY(index);
    z += position.getZ(index);
  }

  return {
    name,
    pointCount,
    topology,
    volume: {
      kind: "obb",
      center,
      axes: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      halfExtents: size.map((extent) => Math.max(extent / 2, 1e-6)) as Vec3,
    },
    centroid: tuple(x / pointCount, y / pointCount, z / pointCount),
  };
};
