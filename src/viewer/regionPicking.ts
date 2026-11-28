import {
  Vector2,
  Vector3,
  Vector4,
  type Camera,
  type Mesh,
  type Plane,
} from "three";

export type RegionHit =
  | { kind: "point"; id: number }
  | { kind: "face"; id: number }
  | { kind: "mesh-face"; meshId: string; id: number }
  | { kind: "component"; id: string };

export interface RegionBrushTargets {
  points: boolean;
  faces: boolean;
  components: boolean;
  through: boolean;
}

export const regionHitKey = (hit: RegionHit): string =>
  hit.kind === "mesh-face"
    ? `mesh-face:${hit.meshId}:${hit.id}`
    : `${hit.kind}:${hit.id}`;

export interface RegionPickMesh {
  mesh: Mesh;
  sourceFaceIds?: number[];
  componentId?: string;
  meshFaceIds?: number[];
}

export const meshRegionHit = (
  entry: RegionPickMesh,
  triangle: number,
  targets: RegionBrushTargets,
): RegionHit | undefined => {
  if (entry.sourceFaceIds) {
    return targets.faces
      ? { kind: "face", id: entry.sourceFaceIds[triangle]! }
      : undefined;
  }
  if (targets.faces && entry.meshFaceIds) {
    return {
      kind: "mesh-face",
      meshId: entry.componentId!,
      id: entry.meshFaceIds[triangle]!,
    };
  }
  return targets.components && entry.componentId
    ? { kind: "component", id: entry.componentId }
    : undefined;
};

const clipWorldPolygon = (input: Vector3[], plane: Plane): Vector3[] => {
  if (input.length === 0) {
    return [];
  }
  const output: Vector3[] = [];
  let previous = input.at(-1)!;
  let previousDistance = plane.distanceToPoint(previous);
  for (const point of input) {
    const distance = plane.distanceToPoint(point);
    if (distance >= 0 !== previousDistance >= 0) {
      output.push(
        previous
          .clone()
          .lerp(point, previousDistance / (previousDistance - distance)),
      );
    }
    if (distance >= 0) {
      output.push(point);
    }
    previous = point;
    previousDistance = distance;
  }
  return output;
};

/** Clip before dividing by W so geometry crossing the camera plane remains selectable. */
export const projectRegionTriangle = (
  vertices: Vector3[],
  camera: Camera,
  width: number,
  height: number,
  planes: readonly Plane[] = [],
): Vector2[] => {
  for (const plane of planes) {
    vertices = clipWorldPolygon(vertices, plane);
  }
  let polygon = vertices.map((point) =>
    new Vector4(point.x, point.y, point.z, 1)
      .applyMatrix4(camera.matrixWorldInverse)
      .applyMatrix4(camera.projectionMatrix),
  );
  const distances = [
    (v: Vector4) => v.w + v.x,
    (v: Vector4) => v.w - v.x,
    (v: Vector4) => v.w + v.y,
    (v: Vector4) => v.w - v.y,
    (v: Vector4) => v.w + v.z,
    (v: Vector4) => v.w - v.z,
  ];
  for (const distanceToPlane of distances) {
    if (polygon.length === 0) {
      return [];
    }
    const clipped: Vector4[] = [];
    let previous = polygon.at(-1)!;
    let previousDistance = distanceToPlane(previous);
    for (const point of polygon) {
      const distance = distanceToPlane(point);
      if (distance >= 0 !== previousDistance >= 0) {
        clipped.push(
          previous
            .clone()
            .lerp(point, previousDistance / (previousDistance - distance)),
        );
      }
      if (distance >= 0) {
        clipped.push(point);
      }
      previous = point;
      previousDistance = distance;
    }
    polygon = clipped;
  }
  return polygon.map(
    (point) =>
      new Vector2(
        ((point.x / point.w + 1) * width) / 2,
        ((1 - point.y / point.w) * height) / 2,
      ),
  );
};

export const polygonIntersectsBrush = (
  polygon: readonly Vector2[],
  x: number,
  y: number,
  radius: number,
): boolean => {
  if (polygon.length < 3) {
    return false;
  }
  const radiusSquared = radius * radius;
  let inside = false;
  let previous = polygon.at(-1)!;
  for (const point of polygon) {
    const dx = point.x - previous.x;
    const dy = point.y - previous.y;
    const lengthSquared = dx * dx + dy * dy;
    const fraction =
      lengthSquared === 0
        ? 0
        : Math.max(
            0,
            Math.min(
              1,
              ((x - previous.x) * dx + (y - previous.y) * dy) / lengthSquared,
            ),
          );
    if (
      (previous.x + fraction * dx - x) ** 2 +
        (previous.y + fraction * dy - y) ** 2 <=
      radiusSquared
    ) {
      return true;
    }
    if (
      point.y > y !== previous.y > y &&
      x <
        ((previous.x - point.x) * (y - point.y)) / (previous.y - point.y) +
          point.x
    ) {
      inside = !inside;
    }
    previous = point;
  }
  return inside;
};
