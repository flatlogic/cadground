import { Euler, Matrix4, Vector3 } from "three";
import type {
  FocusBounds,
  SpatialVolume,
  SurfaceDomain,
  SurfaceFrame,
  Vec3,
} from "../core/types";

export interface AxisAlignedBoundingBox {
  bounds: FocusBounds;
  center: Vec3;
  size: Vec3;
}

export interface OrientedBoundingBox extends SpatialVolume {
  size: Vec3;
  /** Local X, Y, and Z axes expressed in CADground world coordinates. */
  axes: [Vec3, Vec3, Vec3];
  /** XYZ Euler rotation in degrees. */
  rotation: Vec3;
}

export interface BoundedPlane {
  origin: Vec3;
  rotation: Vec3;
  domain: SurfaceDomain;
  normal: Vec3;
  maxResidual: number;
}

export interface BoundedPlaneDomain {
  domain: SurfaceDomain;
  maxResidual: number;
}

type Matrix3Values = [Vec3, Vec3, Vec3];

const dot = (left: Vec3, right: Vec3): number =>
  left[0] * right[0] +
  left[1] * right[1] +
  left[2] * right[2];

const length = (value: Vec3): number => Math.hypot(...value);

const normalize = (value: Vec3): Vec3 | undefined => {
  const magnitude = length(value);
  return magnitude > 1e-12
    ? value.map((coordinate) => coordinate / magnitude) as Vec3
    : undefined;
};

const multiply = (
  matrix: Matrix3Values,
  vector: Vec3,
): Vec3 =>
  matrix.map((row) => dot(row, vector)) as Vec3;

const removeAxes = (
  vector: Vec3,
  axes: readonly Vec3[],
): Vec3 => {
  const result = [...vector] as Vec3;
  for (const axis of axes) {
    const projection = dot(result, axis);
    for (let component = 0; component < 3; component += 1) {
      result[component] =
        result[component]! - projection * axis[component]!;
    }
  }
  return result;
};

const principalDirection = (
  covariance: Matrix3Values,
  excludedAxes: readonly Vec3[] = [],
): Vec3 | undefined => {
  const seeds: Vec3[] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  let direction = seeds
    .map((seed) => normalize(removeAxes(seed, excludedAxes)))
    .filter((seed): seed is Vec3 => seed !== undefined)
    .sort(
      (left, right) =>
        length(multiply(covariance, right)) -
        length(multiply(covariance, left)),
    )[0];
  if (!direction) {
    return undefined;
  }

  for (let iteration = 0; iteration < 128; iteration += 1) {
    const next = normalize(
      removeAxes(
        multiply(covariance, direction),
        excludedAxes,
      ),
    );
    if (!next) {
      return undefined;
    }
    const convergence = Math.abs(dot(direction, next));
    direction = next;
    if (convergence > 1 - 1e-15) {
      break;
    }
  }
  return direction;
};

const stableDirection = (
  value: Vec3,
  preferPositiveZ = false,
): Vec3 => {
  const axis = [...value] as Vec3;
  let signComponent = 0;
  if (preferPositiveZ && Math.abs(axis[2]) > 1e-9) {
    signComponent = 2;
  } else {
    for (let component = 1; component < 3; component += 1) {
      if (
        Math.abs(axis[component]!) >
        Math.abs(axis[signComponent]!)
      ) {
        signComponent = component;
      }
    }
  }
  if (axis[signComponent]! < 0) {
    return axis.map((coordinate) => -coordinate) as Vec3;
  }
  return axis;
};

const cross = (left: Vec3, right: Vec3): Vec3 => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];

export const orientedBoundingBoxFromPoints = (
  points: readonly Vec3[],
  minimumExtent = 1e-6,
): OrientedBoundingBox | undefined => {
  if (points.length < 4) {
    return undefined;
  }
  const centroid = [0, 1, 2].map(
    (axis) =>
      points.reduce((sum, point) => sum + point[axis]!, 0) /
      points.length,
  ) as Vec3;
  const covariance: Matrix3Values = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (const point of points) {
    const relative = point.map(
      (coordinate, axis) => coordinate - centroid[axis]!,
    ) as Vec3;
    for (let row = 0; row < 3; row += 1) {
      for (let column = 0; column < 3; column += 1) {
        covariance[row]![column] =
          covariance[row]![column]! +
          relative[row]! * relative[column]!;
      }
    }
  }
  for (const row of covariance) {
    for (let column = 0; column < 3; column += 1) {
      row[column] = row[column]! / points.length;
    }
  }

  const longDirection = principalDirection(covariance);
  if (!longDirection) {
    return undefined;
  }
  const localZ = stableDirection(longDirection, true);
  const widthDirection = principalDirection(covariance, [localZ]);
  if (!widthDirection) {
    return undefined;
  }
  const localX = stableDirection(widthDirection);
  const localY = normalize(cross(localZ, localX));
  if (!localY) {
    return undefined;
  }
  const axes: [Vec3, Vec3, Vec3] = [
    localX,
    localY,
    localZ,
  ];

  const localMin: Vec3 = [Infinity, Infinity, Infinity];
  const localMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const point of points) {
    const relative = point.map(
      (coordinate, axis) => coordinate - centroid[axis]!,
    ) as Vec3;
    for (let axis = 0; axis < 3; axis += 1) {
      const coordinate = dot(relative, axes[axis]!);
      localMin[axis] = Math.min(localMin[axis]!, coordinate);
      localMax[axis] = Math.max(localMax[axis]!, coordinate);
    }
  }
  const size = localMin.map(
    (minimum, axis) => localMax[axis]! - minimum,
  ) as Vec3;
  if (
    size.some(
      (extent) =>
        !Number.isFinite(extent) || extent <= minimumExtent,
    )
  ) {
    return undefined;
  }
  const localCenter = localMin.map(
    (minimum, axis) =>
      minimum + (localMax[axis]! - minimum) / 2,
  ) as Vec3;
  const center = centroid.map(
    (coordinate, component) =>
      coordinate +
      axes.reduce(
        (sum, axis, localAxis) =>
          sum + axis[component]! * localCenter[localAxis]!,
        0,
      ),
  ) as Vec3;

  const basis = new Matrix4().makeBasis(
    new Vector3().fromArray(localX),
    new Vector3().fromArray(localY),
    new Vector3().fromArray(localZ),
  );
  const euler = new Euler().setFromRotationMatrix(basis, "XYZ");
  const rotation: Vec3 = [
    euler.x * 180 / Math.PI,
    euler.y * 180 / Math.PI,
    euler.z * 180 / Math.PI,
  ];
  return {
    kind: "obb",
    center,
    size,
    axes,
    halfExtents: size.map((extent) => extent / 2) as Vec3,
    rotation,
  };
};

export const spatialVolumeFromPoints = (
  points: readonly Vec3[],
  minimumHalfExtent = 0.001,
): SpatialVolume | undefined => {
  if (points.length === 0) {
    return undefined;
  }
  const oriented = orientedBoundingBoxFromPoints(points, 0);
  if (oriented) {
    return {
      kind: "obb",
      center: [...oriented.center] as Vec3,
      axes: structuredClone(oriented.axes),
      halfExtents: oriented.halfExtents.map((extent) =>
        Math.max(extent, minimumHalfExtent),
      ) as Vec3,
    };
  }
  const aligned = axisAlignedBoundingBoxFromPoints(points);
  if (!aligned) {
    return undefined;
  }
  return {
    kind: "obb",
    center: [...aligned.center] as Vec3,
    axes: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    halfExtents: aligned.size.map((extent) =>
      Math.max(extent / 2, minimumHalfExtent),
    ) as Vec3,
  };
};

export const axisAlignedBoundingBoxFromPoints = (
  points: readonly Vec3[],
): AxisAlignedBoundingBox | undefined => {
  if (points.length === 0) {
    return undefined;
  }
  const min: Vec3 = [...points[0]!] as Vec3;
  const max: Vec3 = [...points[0]!] as Vec3;
  for (const point of points.slice(1)) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, point[axis]!);
      max[axis] = Math.max(max[axis]!, point[axis]!);
    }
  }
  const size = min.map(
    (minimum, axis) => max[axis]! - minimum,
  ) as Vec3;
  const center = min.map(
    (minimum, axis) => minimum + size[axis]! / 2,
  ) as Vec3;
  return {
    bounds: { min, max },
    center,
    size,
  };
};

export const isUsableBoundingBox = <
  Box extends { size: Vec3 },
>(
  box: Box | undefined,
  minimumExtent = 1e-6,
): box is Box =>
  box !== undefined &&
  box.size.every(
    (extent) =>
      Number.isFinite(extent) && extent > minimumExtent,
  );

export const boundedPlaneFromOrderedPoints = (
  points: readonly Vec3[],
  maximumResidual = 0.03,
  minimumExtent = 1e-6,
): BoundedPlane | undefined => {
  if (points.length < 4) {
    return undefined;
  }
  const first = points[0]!;
  const second = points[1]!;
  const last = points[points.length - 1]!;
  const localX = normalize([
    second[0] - first[0],
    second[1] - first[1],
    second[2] - first[2],
  ]);
  if (!localX) {
    return undefined;
  }
  const lastDirection: Vec3 = [
    last[0] - first[0],
    last[1] - first[1],
    last[2] - first[2],
  ];
  const localY = normalize(removeAxes(lastDirection, [localX]));
  if (!localY) {
    return undefined;
  }
  const normal = normalize(cross(localX, localY));
  if (!normal) {
    return undefined;
  }
  const origin = [0, 1, 2].map(
    (axis) =>
      points.reduce((sum, point) => sum + point[axis]!, 0) /
      points.length,
  ) as Vec3;
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  let maxResidual = 0;
  for (const point of points) {
    const relative: Vec3 = [
      point[0] - origin[0],
      point[1] - origin[1],
      point[2] - origin[2],
    ];
    const u = dot(relative, localX);
    const v = dot(relative, localY);
    uMin = Math.min(uMin, u);
    uMax = Math.max(uMax, u);
    vMin = Math.min(vMin, v);
    vMax = Math.max(vMax, v);
    maxResidual = Math.max(maxResidual, Math.abs(dot(relative, normal)));
  }
  if (
    uMax - uMin <= minimumExtent ||
    vMax - vMin <= minimumExtent ||
    maxResidual > maximumResidual
  ) {
    return undefined;
  }

  const basis = new Matrix4().makeBasis(
    new Vector3().fromArray(localX),
    new Vector3().fromArray(localY),
    new Vector3().fromArray(normal),
  );
  const euler = new Euler().setFromRotationMatrix(basis, "XYZ");
  return {
    origin,
    rotation: [
      euler.x * 180 / Math.PI,
      euler.y * 180 / Math.PI,
      euler.z * 180 / Math.PI,
    ],
    domain: {
      u: [uMin, uMax],
      v: [vMin, vMax],
    },
    normal,
    maxResidual,
  };
};

export const boundedPlaneDomainOnSupport = (
  points: readonly Vec3[],
  support: SurfaceFrame,
  maximumResidual = 0.03,
  minimumExtent = 1e-6,
): BoundedPlaneDomain | undefined => {
  if (points.length < 4) {
    return undefined;
  }
  const rotation = new Euler(
    support.rotation[0] * Math.PI / 180,
    support.rotation[1] * Math.PI / 180,
    support.rotation[2] * Math.PI / 180,
    "XYZ",
  );
  const localX = new Vector3(1, 0, 0).applyEuler(rotation);
  const localY = new Vector3(0, 1, 0).applyEuler(rotation);
  const normal = new Vector3(0, 0, 1).applyEuler(rotation);
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  let maxResidual = 0;

  for (const point of points) {
    const relative = new Vector3(
      point[0] - support.origin[0],
      point[1] - support.origin[1],
      point[2] - support.origin[2],
    );
    const u = relative.dot(localX);
    const v = relative.dot(localY);
    uMin = Math.min(uMin, u);
    uMax = Math.max(uMax, u);
    vMin = Math.min(vMin, v);
    vMax = Math.max(vMax, v);
    maxResidual = Math.max(maxResidual, Math.abs(relative.dot(normal)));
  }

  if (
    uMax - uMin <= minimumExtent ||
    vMax - vMin <= minimumExtent ||
    maxResidual > maximumResidual
  ) {
    return undefined;
  }

  return {
    domain: {
      u: [uMin, uMax],
      v: [vMin, vMax],
    },
    maxResidual,
  };
};
