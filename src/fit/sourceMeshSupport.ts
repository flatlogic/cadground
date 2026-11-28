import { InstancedMesh, Matrix4, Mesh, Object3D, Points, Vector3 } from "three";
import type { SpatialVolume, Vec3 } from "../core/types";
import {
  TriangleDistanceIndex,
  type TriangleVertices,
} from "../geometry/triangleDistance";

interface ClipPlane {
  normal: Vec3;
  offset: number;
}

const volumePlanes = (volume: SpatialVolume): ClipPlane[] =>
  volume.axes.flatMap((axis, index) =>
    [-1, 1].map((sign) => {
      const normal = axis.map((value) => value * sign) as Vec3;
      return {
        normal,
        offset:
          normal[0] * volume.center[0] +
          normal[1] * volume.center[1] +
          normal[2] * volume.center[2] +
          volume.halfExtents[index]!,
      };
    }),
  );

const planeDistance = (point: Vec3, plane: ClipPlane): number =>
  point[0] * plane.normal[0] +
  point[1] * plane.normal[1] +
  point[2] * plane.normal[2] -
  plane.offset;

const clipPolygon = (
  polygon: Vec3[],
  plane: ClipPlane,
  inside: boolean,
): Vec3[] => {
  const output: Vec3[] = [];
  let previous = polygon.at(-1)!;
  let previousDistance = planeDistance(previous, plane);
  let previousInside = inside ? previousDistance <= 0 : previousDistance > 0;
  for (const current of polygon) {
    const distance = planeDistance(current, plane);
    const currentInside = inside ? distance <= 0 : distance > 0;
    if (currentInside !== previousInside) {
      const fraction = previousDistance / (previousDistance - distance);
      output.push(
        current.map(
          (value, axis) =>
            previous[axis]! + fraction * (value - previous[axis]!),
        ) as Vec3,
      );
    }
    if (currentInside) {
      output.push(current);
    }
    previous = current;
    previousDistance = distance;
    previousInside = currentInside;
  }
  return output;
};

// Keep the portions outside the box; do not add caps across excluded scan data.
const subtractVolume = (polygon: Vec3[], planes: ClipPlane[]): Vec3[][] => {
  if (
    planes.some((plane) =>
      polygon.every((point) => planeDistance(point, plane) > 0),
    )
  ) {
    return [polygon];
  }
  const outside: Vec3[][] = [];
  let remaining = polygon;
  for (const plane of planes) {
    const piece = clipPolygon(remaining, plane, false);
    if (piece.length >= 3) {
      outside.push(piece);
    }
    remaining = clipPolygon(remaining, plane, true);
    if (remaining.length < 3) {
      break;
    }
  }
  return outside;
};

/** Scope the actual mesh surface, including triangles crossing focus/exclusion boundaries. */
export const sourceMeshSupport = (
  source: Object3D,
  focus?: SpatialVolume,
  exclusions: SpatialVolume[] = [],
  includeFace?: (faceId: number) => boolean,
): TriangleDistanceIndex => {
  const focusPlanes = focus ? volumePlanes(focus) : [];
  const exclusionPlanes = exclusions.map(volumePlanes);
  const triangles: TriangleVertices[] = [];
  source.updateWorldMatrix(true, true);
  let sourceFaceId = 0;
  source.traverse((object) => {
    if (
      !(object instanceof Mesh) &&
      !(object instanceof Points && object.geometry.getIndex())
    ) {
      return;
    }
    const position = object.geometry.getAttribute("position");
    const indices = object.geometry.getIndex();
    const indexCount = indices?.count ?? position.count;
    if (indexCount % 3 !== 0) {
      throw new Error("Source mesh indices must describe complete triangles.");
    }
    const instanceCount = object instanceof InstancedMesh ? object.count : 1;
    const matrix = new Matrix4();
    const instanceMatrix = new Matrix4();
    const point = new Vector3();
    for (let instance = 0; instance < instanceCount; instance += 1) {
      matrix.copy(object.matrixWorld);
      if (object instanceof InstancedMesh) {
        object.getMatrixAt(instance, instanceMatrix);
        matrix.multiply(instanceMatrix);
      }
      const vertices: Vec3[] = [];
      for (let index = 0; index < position.count; index += 1) {
        vertices.push(
          point
            .fromBufferAttribute(position, index)
            .applyMatrix4(matrix)
            .toArray() as Vec3,
        );
      }
      for (let index = 0; index < indexCount; index += 3) {
        const faceId = sourceFaceId++;
        if (includeFace && !includeFace(faceId)) {
          continue;
        }
        let polygon = [0, 1, 2].map(
          (offset) =>
            vertices[indices?.getX(index + offset) ?? index + offset]!,
        );
        for (const plane of focusPlanes) {
          polygon = clipPolygon(polygon, plane, true);
          if (polygon.length < 3) {
            break;
          }
        }
        if (polygon.length < 3) {
          continue;
        }
        let pieces = [polygon];
        for (const planes of exclusionPlanes) {
          pieces = pieces.flatMap((piece) => subtractVolume(piece, planes));
        }
        for (const piece of pieces) {
          for (let vertex = 1; vertex < piece.length - 1; vertex += 1) {
            triangles.push({
              a: piece[0]!,
              b: piece[vertex]!,
              c: piece[vertex + 1]!,
            });
          }
        }
      }
    }
  });
  const index = new TriangleDistanceIndex(triangles);
  if (index.triangleCount === 0) {
    throw new Error(
      "No source mesh triangles remain in the evaluation scope after exclusions.",
    );
  }
  return index;
};
