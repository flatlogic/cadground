import type {
  FocusBounds,
  ObbVolume,
  QuaternionTuple,
  SpatialVolume,
  Vec3,
} from "../core/types";

const EPSILON = 1e-6;

const add = (left: Vec3, right: Vec3): Vec3 => [
  left[0] + right[0],
  left[1] + right[1],
  left[2] + right[2],
];

const scale = (value: Vec3, factor: number): Vec3 => [
  value[0] * factor,
  value[1] * factor,
  value[2] * factor,
];

const dot = (left: Vec3, right: Vec3): number =>
  left[0] * right[0] +
  left[1] * right[1] +
  left[2] * right[2];

const cross = (left: Vec3, right: Vec3): Vec3 => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];

const length = (value: Vec3): number => Math.sqrt(dot(value, value));

const normalize = (value: Vec3): Vec3 => {
  const magnitude = length(value);
  if (!Number.isFinite(magnitude) || magnitude <= EPSILON) {
    throw new Error("Spatial-volume axes must have non-zero length.");
  }
  return scale(value, 1 / magnitude);
};

export const normalizeSpatialVolume = (
  volume: SpatialVolume,
): SpatialVolume => {
  if (!volume || volume.kind !== "obb") {
    throw new Error(
      "Spatial volumes must use the oriented-box representation.",
    );
  }
  const normalized: ObbVolume = {
    kind: "obb",
    center: [...volume.center] as Vec3,
    axes: volume.axes.map((axis) => normalize(axis)) as [
      Vec3,
      Vec3,
      Vec3,
    ],
    halfExtents: [...volume.halfExtents] as Vec3,
  };
  validateSpatialVolume(normalized);
  return normalized;
};

export const validateSpatialVolume = (
  volume: SpatialVolume,
): void => {
  if (!volume || volume.kind !== "obb") {
    throw new Error(
      "Spatial volumes must use the oriented-box representation.",
    );
  }
  const values = [
    ...volume.center,
    ...volume.axes.flat(),
    ...volume.halfExtents,
  ];
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error("Spatial-volume values must be finite.");
  }
  if (volume.halfExtents.some((extent) => extent <= 0)) {
    throw new Error(
      "Spatial-volume half extents must be greater than zero.",
    );
  }
  const [x, y, z] = volume.axes;
  if (
    Math.abs(length(x) - 1) > EPSILON ||
    Math.abs(length(y) - 1) > EPSILON ||
    Math.abs(length(z) - 1) > EPSILON ||
    Math.abs(dot(x, y)) > EPSILON ||
    Math.abs(dot(x, z)) > EPSILON ||
    Math.abs(dot(y, z)) > EPSILON
  ) {
    throw new Error(
      "Spatial-volume axes must be orthonormal unit vectors.",
    );
  }
  if (dot(cross(x, y), z) < 1 - EPSILON) {
    throw new Error("Spatial-volume axes must be right-handed.");
  }
};

export const spatialVolumeCenter = (
  volume: SpatialVolume,
): Vec3 => [...volume.center] as Vec3;

export const spatialVolumeAxes = (
  volume: SpatialVolume,
): [Vec3, Vec3, Vec3] => structuredClone(volume.axes);

export const spatialVolumeHalfExtents = (
  volume: SpatialVolume,
): Vec3 => [...volume.halfExtents] as Vec3;

export const pointToVolumeLocal = (
  point: Vec3,
  volume: SpatialVolume,
): Vec3 => {
  const center = spatialVolumeCenter(volume);
  const axes = spatialVolumeAxes(volume);
  const offset: Vec3 = [
    point[0] - center[0],
    point[1] - center[1],
    point[2] - center[2],
  ];
  return [
    dot(offset, axes[0]),
    dot(offset, axes[1]),
    dot(offset, axes[2]),
  ];
};

export const pointInsideSpatialVolume = (
  point: Vec3,
  volume: SpatialVolume,
  tolerance = 1e-9,
): boolean => {
  const local = pointToVolumeLocal(point, volume);
  const extents = spatialVolumeHalfExtents(volume);
  return local.every(
    (coordinate, axis) =>
      Math.abs(coordinate) <= extents[axis]! + tolerance,
  );
};

export const spatialVolumeCorners = (
  volume: SpatialVolume,
): Vec3[] => {
  const center = spatialVolumeCenter(volume);
  const axes = spatialVolumeAxes(volume);
  const extents = spatialVolumeHalfExtents(volume);
  const corners: Vec3[] = [];
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      for (const z of [-1, 1]) {
        let corner = [...center] as Vec3;
        corner = add(corner, scale(axes[0], x * extents[0]));
        corner = add(corner, scale(axes[1], y * extents[1]));
        corner = add(corner, scale(axes[2], z * extents[2]));
        corners.push(corner);
      }
    }
  }
  return corners;
};

export const spatialVolumeBounds = (
  volume: SpatialVolume,
): FocusBounds => {
  const corners = spatialVolumeCorners(volume);
  return {
    min: [
      Math.min(...corners.map((corner) => corner[0])),
      Math.min(...corners.map((corner) => corner[1])),
      Math.min(...corners.map((corner) => corner[2])),
    ],
    max: [
      Math.max(...corners.map((corner) => corner[0])),
      Math.max(...corners.map((corner) => corner[1])),
      Math.max(...corners.map((corner) => corner[2])),
    ],
  };
};

/**
 * Quaternion ordering is [x,y,z,w]. It is an active local-to-world
 * rotation: each canonical local axis is rotated into its world direction.
 */
export const axesFromQuaternion = (
  quaternion: QuaternionTuple,
): [Vec3, Vec3, Vec3] => {
  const [inputX, inputY, inputZ, inputW] = quaternion;
  const magnitude = Math.hypot(inputX, inputY, inputZ, inputW);
  if (!Number.isFinite(magnitude) || magnitude <= EPSILON) {
    throw new Error("Spatial-volume quaternion must have non-zero length.");
  }
  const x = inputX / magnitude;
  const y = inputY / magnitude;
  const z = inputZ / magnitude;
  const w = inputW / magnitude;
  return [
    [
      1 - 2 * (y * y + z * z),
      2 * (x * y + z * w),
      2 * (x * z - y * w),
    ],
    [
      2 * (x * y - z * w),
      1 - 2 * (x * x + z * z),
      2 * (y * z + x * w),
    ],
    [
      2 * (x * z + y * w),
      2 * (y * z - x * w),
      1 - 2 * (x * x + y * y),
    ],
  ];
};

export const spatialVolumesEqual = (
  left: SpatialVolume,
  right: SpatialVolume,
  tolerance = 1e-9,
): boolean => {
  const flatten = (volume: SpatialVolume): number[] =>
    [
      ...volume.center,
      ...volume.axes.flat(),
      ...volume.halfExtents,
    ];
  return flatten(left).every(
    (value, index) =>
      Math.abs(value - flatten(right)[index]!) <= tolerance,
  );
};
