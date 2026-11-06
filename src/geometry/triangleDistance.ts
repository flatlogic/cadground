import { Triangle, Vector3 } from "three";
import type { Vec3 } from "../core/types";

export interface TriangleVertices {
  a: Vec3;
  b: Vec3;
  c: Vec3;
}

/** Mesh validation tolerance, in scene meters. The cross product is twice the area. */
export function triangleHasArea(origin: Vec3, left: Vec3, right: Vec3): boolean {
  const ax = left[0] - origin[0];
  const ay = left[1] - origin[1];
  const az = left[2] - origin[2];
  const bx = right[0] - origin[0];
  const by = right[1] - origin[1];
  const bz = right[2] - origin[2];
  const crossX = ay * bz - az * by;
  const crossY = az * bx - ax * bz;
  const crossZ = ax * by - ay * bx;
  return crossX * crossX + crossY * crossY + crossZ * crossZ > 1e-18;
}

interface BoundedTriangle<T> {
  triangle: T;
  minimum: Vec3;
  maximum: Vec3;
}

interface BvhNode<T> {
  minimum: Vec3;
  maximum: Vec3;
  left?: BvhNode<T>;
  right?: BvhNode<T>;
  triangles?: BoundedTriangle<T>[];
}

const boundsDistanceSquared = (
  point: Vec3,
  minimum: Vec3,
  maximum: Vec3,
): number => {
  let distance = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    const delta = Math.max(
      minimum[axis]! - point[axis]!,
      0,
      point[axis]! - maximum[axis]!,
    );
    distance += delta * delta;
  }
  return distance;
};

const buildBvh = <T>(
  triangles: BoundedTriangle<T>[],
): BvhNode<T> | undefined => {
  if (triangles.length === 0) {
    return undefined;
  }
  const minimum: Vec3 = [Infinity, Infinity, Infinity];
  const maximum: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const triangle of triangles) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis]!, triangle.minimum[axis]!);
      maximum[axis] = Math.max(maximum[axis]!, triangle.maximum[axis]!);
    }
  }
  if (triangles.length <= 8) {
    return { minimum, maximum, triangles };
  }
  const lengths = maximum.map((value, axis) => value - minimum[axis]!);
  const axis = lengths.indexOf(Math.max(...lengths));
  triangles.sort(
    (left, right) =>
      left.minimum[axis]! +
      left.maximum[axis]! -
      (right.minimum[axis]! + right.maximum[axis]!),
  );
  const middle = Math.floor(triangles.length / 2);
  return {
    minimum,
    maximum,
    left: buildBvh(triangles.slice(0, middle)),
    right: buildBvh(triangles.slice(middle)),
  };
};

/** Exact point-to-triangle queries, shared by CAD meshes and source scan meshes. */
export class TriangleDistanceIndex<
  T extends TriangleVertices = TriangleVertices,
> {
  readonly triangleCount: number;
  private readonly root?: BvhNode<T>;

  constructor(triangles: T[]) {
    const geometry = new Triangle();
    const bounded: BoundedTriangle<T>[] = [];
    for (const triangle of triangles) {
      const vertices = [triangle.a, triangle.b, triangle.c];
      if (!vertices.every((vertex) => vertex.every(Number.isFinite))) {
        throw new Error(
          "Distance evaluation requires finite triangle coordinates.",
        );
      }
      geometry.a.fromArray(triangle.a);
      geometry.b.fromArray(triangle.b);
      geometry.c.fromArray(triangle.c);
      if (geometry.getArea() <= 1e-14) {
        continue;
      }
      bounded.push({
        triangle,
        minimum: [0, 1, 2].map((axis) =>
          Math.min(...vertices.map((vertex) => vertex[axis]!)),
        ) as Vec3,
        maximum: [0, 1, 2].map((axis) =>
          Math.max(...vertices.map((vertex) => vertex[axis]!)),
        ) as Vec3,
      });
    }
    this.triangleCount = bounded.length;
    this.root = buildBvh(bounded);
  }

  nearest(
    point: Vec3,
    acceptPoint?: (point: Vec3) => boolean,
  ):
    | {
        point: Vec3;
        distanceSquared: number;
        triangle: T;
      }
    | undefined {
    let best: { point: Vec3; distanceSquared: number; triangle: T } | undefined;
    const query = new Vector3(...point);
    const closest = new Vector3();
    const geometry = new Triangle();
    const visit = (node?: BvhNode<T>): void => {
      if (
        !node ||
        boundsDistanceSquared(point, node.minimum, node.maximum) >=
          (best?.distanceSquared ?? Infinity)
      ) {
        return;
      }
      if (node.triangles) {
        for (const { triangle } of node.triangles) {
          geometry.a.fromArray(triangle.a);
          geometry.b.fromArray(triangle.b);
          geometry.c.fromArray(triangle.c);
          geometry.closestPointToPoint(query, closest);
          const distanceSquared = query.distanceToSquared(closest);
          if (distanceSquared >= (best?.distanceSquared ?? Infinity)) {
            continue;
          }
          const position = closest.toArray() as Vec3;
          if (!acceptPoint || acceptPoint(position)) {
            best = { point: position, distanceSquared, triangle };
          }
        }
        return;
      }
      const leftDistance = node.left
        ? boundsDistanceSquared(point, node.left.minimum, node.left.maximum)
        : Infinity;
      const rightDistance = node.right
        ? boundsDistanceSquared(point, node.right.minimum, node.right.maximum)
        : Infinity;
      if (leftDistance <= rightDistance) {
        visit(node.left);
        visit(node.right);
      } else {
        visit(node.right);
        visit(node.left);
      }
    };
    visit(this.root);
    return best;
  }
}
