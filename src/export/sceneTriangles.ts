import { Euler, Matrix4, Vector3 } from "three";
import type { SharedSceneState } from "../bridge/protocol";
import type {
  MeshState,
  ShapeState,
  SurfaceFrame,
  SurfaceState,
  Vec3,
} from "../core/types";
import { tessellateBsplineSurface } from "../geometry/bsplineSurface";
import {
  normalizedPlanarSurfaceBoundary,
  planarBoundaryForSurface,
  triangulatePlanarSurface,
} from "../geometry/planarSurface";

export interface CadTriangle {
  a: Vec3;
  b: Vec3;
  c: Vec3;
}

export interface CadTriangleGroup {
  id: string;
  name: string;
  color: string;
  source: "shape" | "surface" | "mesh";
  triangles: CadTriangle[];
}

const TRIANGLE_EPSILON_SQUARED = 1e-24;

const transformedPoint = (point: Vec3, matrix: Matrix4): Vec3 =>
  new Vector3()
    .fromArray(point)
    .applyMatrix4(matrix)
    .toArray() as Vec3;

const frameMatrix = (frame: SurfaceFrame): Matrix4 => {
  const matrix = new Matrix4().makeRotationFromEuler(
    new Euler(
      frame.rotation[0] * Math.PI / 180,
      frame.rotation[1] * Math.PI / 180,
      frame.rotation[2] * Math.PI / 180,
      "XYZ",
    ),
  );
  matrix.setPosition(...frame.origin);
  return matrix;
};

const shapeMatrix = (shape: ShapeState): Matrix4 => {
  const rotation = shape.rotation ?? [0, 0, 0];
  const matrix = new Matrix4().makeRotationFromEuler(
    new Euler(
      rotation[0] * Math.PI / 180,
      rotation[1] * Math.PI / 180,
      rotation[2] * Math.PI / 180,
      "XYZ",
    ),
  );
  matrix.setPosition(...shape.position);
  return matrix;
};

const triangleIsFinite = (triangle: CadTriangle): boolean =>
  [...triangle.a, ...triangle.b, ...triangle.c].every(Number.isFinite);

const triangleAreaSquared = (triangle: CadTriangle): number => {
  const ab = new Vector3(
    triangle.b[0] - triangle.a[0],
    triangle.b[1] - triangle.a[1],
    triangle.b[2] - triangle.a[2],
  );
  const ac = new Vector3(
    triangle.c[0] - triangle.a[0],
    triangle.c[1] - triangle.a[1],
    triangle.c[2] - triangle.a[2],
  );
  return ab.cross(ac).lengthSq();
};

const pushTriangle = (
  triangles: CadTriangle[],
  a: Vec3,
  b: Vec3,
  c: Vec3,
): void => {
  const triangle = { a, b, c };
  if (!triangleIsFinite(triangle)) {
    throw new Error("CAD geometry contains a non-finite triangle vertex.");
  }
  if (triangleAreaSquared(triangle) <= TRIANGLE_EPSILON_SQUARED) {
    return;
  }
  triangles.push(triangle);
};

const gridTriangles = (
  uSegments: number,
  vSegments: number,
  pointAt: (uFraction: number, vFraction: number) => Vec3,
): CadTriangle[] => {
  const vertices: Vec3[] = [];
  for (let uIndex = 0; uIndex <= uSegments; uIndex += 1) {
    for (let vIndex = 0; vIndex <= vSegments; vIndex += 1) {
      vertices.push(pointAt(uIndex / uSegments, vIndex / vSegments));
    }
  }
  const triangles: CadTriangle[] = [];
  const rowLength = vSegments + 1;
  for (let uIndex = 0; uIndex < uSegments; uIndex += 1) {
    for (let vIndex = 0; vIndex < vSegments; vIndex += 1) {
      const lowerLeft = uIndex * rowLength + vIndex;
      const upperLeft = (uIndex + 1) * rowLength + vIndex;
      pushTriangle(
        triangles,
        vertices[lowerLeft]!,
        vertices[upperLeft]!,
        vertices[upperLeft + 1]!,
      );
      pushTriangle(
        triangles,
        vertices[lowerLeft]!,
        vertices[upperLeft + 1]!,
        vertices[lowerLeft + 1]!,
      );
    }
  }
  return triangles;
};

const triangulateFaces = (
  vertices: readonly Vec3[],
  faces: readonly number[][],
  label: string,
): CadTriangle[] => {
  const triangles: CadTriangle[] = [];
  for (const face of faces) {
    if (face.length < 3) {
      throw new Error(`${label} contains a face with fewer than three vertices.`);
    }
    for (const index of face) {
      if (!Number.isInteger(index) || index < 0 || index >= vertices.length) {
        throw new Error(`${label} contains an invalid face index ${index}.`);
      }
    }
    const first = vertices[face[0]!]!;
    for (let index = 1; index < face.length - 1; index += 1) {
      pushTriangle(
        triangles,
        first,
        vertices[face[index]!]!,
        vertices[face[index + 1]!]!,
      );
    }
  }
  return triangles;
};

const clipTriangle = (
  triangle: CadTriangle,
  z: number,
  keep: "above" | "below",
): CadTriangle[] => {
  const inside = (point: Vec3): boolean =>
    keep === "above" ? point[2] >= z : point[2] <= z;
  const input = [triangle.a, triangle.b, triangle.c];
  const output: Vec3[] = [];
  let previous = input.at(-1)!;
  let previousInside = inside(previous);
  for (const current of input) {
    const currentInside = inside(current);
    if (currentInside !== previousInside) {
      const denominator = current[2] - previous[2];
      const fraction = (z - previous[2]) / denominator;
      output.push([
        previous[0] + (current[0] - previous[0]) * fraction,
        previous[1] + (current[1] - previous[1]) * fraction,
        z,
      ]);
    }
    if (currentInside) {
      output.push(current);
    }
    previous = current;
    previousInside = currentInside;
  }
  const triangles: CadTriangle[] = [];
  if (output.length < 3) {
    return triangles;
  }
  for (let index = 1; index < output.length - 1; index += 1) {
    pushTriangle(triangles, output[0]!, output[index]!, output[index + 1]!);
  }
  return triangles;
};

const applyShapeCut = (
  triangles: CadTriangle[],
  shape: ShapeState,
): CadTriangle[] => {
  if (!shape.cut) {
    return triangles;
  }
  return triangles.flatMap((triangle) =>
    clipTriangle(triangle, shape.cut!.z, shape.cut!.keep),
  );
};

export const shapeTriangles = (shape: ShapeState): CadTriangle[] => {
  const matrix = shapeMatrix(shape);
  let triangles: CadTriangle[];
  if (shape.kind === "box") {
    const { size } = shape.parameters as { size: Vec3 };
    const [halfX, halfY, halfZ] = size.map((value) => value / 2) as Vec3;
    const vertices = [
      [-halfX, -halfY, -halfZ],
      [halfX, -halfY, -halfZ],
      [halfX, halfY, -halfZ],
      [-halfX, halfY, -halfZ],
      [-halfX, -halfY, halfZ],
      [halfX, -halfY, halfZ],
      [halfX, halfY, halfZ],
      [-halfX, halfY, halfZ],
    ].map((point) => transformedPoint(point as Vec3, matrix));
    triangles = triangulateFaces(
      vertices,
      [
        [0, 3, 2, 1],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [1, 2, 6, 5],
        [2, 3, 7, 6],
        [3, 0, 4, 7],
      ],
      shape.name,
    );
  } else if (shape.kind === "sphere") {
    const { radius } = shape.parameters as { radius: number };
    triangles = gridTriangles(48, 32, (uFraction, vFraction) => {
      const longitude = uFraction * Math.PI * 2;
      const latitude = -Math.PI / 2 + vFraction * Math.PI;
      return transformedPoint(
        [
          radius * Math.cos(longitude) * Math.cos(latitude),
          radius * Math.sin(longitude) * Math.cos(latitude),
          radius * Math.sin(latitude),
        ],
        matrix,
      );
    });
  } else {
    const { radius, height } = shape.parameters as {
      radius: number;
      height: number;
    };
    triangles = gridTriangles(48, 1, (uFraction, vFraction) => {
      const angle = uFraction * Math.PI * 2;
      return transformedPoint(
        [
          radius * Math.cos(angle),
          radius * Math.sin(angle),
          -height / 2 + height * vFraction,
        ],
        matrix,
      );
    });
    const centerBottom = transformedPoint([0, 0, -height / 2], matrix);
    const centerTop = transformedPoint([0, 0, height / 2], matrix);
    for (let index = 0; index < 48; index += 1) {
      const angle = index / 48 * Math.PI * 2;
      const nextAngle = (index + 1) / 48 * Math.PI * 2;
      const bottom = transformedPoint(
        [radius * Math.cos(angle), radius * Math.sin(angle), -height / 2],
        matrix,
      );
      const nextBottom = transformedPoint(
        [
          radius * Math.cos(nextAngle),
          radius * Math.sin(nextAngle),
          -height / 2,
        ],
        matrix,
      );
      const top = transformedPoint(
        [radius * Math.cos(angle), radius * Math.sin(angle), height / 2],
        matrix,
      );
      const nextTop = transformedPoint(
        [
          radius * Math.cos(nextAngle),
          radius * Math.sin(nextAngle),
          height / 2,
        ],
        matrix,
      );
      pushTriangle(triangles, centerBottom, nextBottom, bottom);
      pushTriangle(triangles, centerTop, top, nextTop);
    }
  }
  return applyShapeCut(triangles, shape);
};

export const planeSurfaceLoops = (
  surface: SurfaceState,
): { outer: Vec3[]; holes: Vec3[][] } => {
  if (surface.kind !== "plane") {
    throw new Error("Only plane surfaces have planar boundary loops.");
  }
  const matrix = frameMatrix(surface.frame);
  const boundary = normalizedPlanarSurfaceBoundary(
    planarBoundaryForSurface(surface),
  );
  const transformLoop = (loop: readonly [number, number][]): Vec3[] =>
    loop.map(([u, v]) => transformedPoint([u, v, 0], matrix));
  return {
    outer: transformLoop(boundary.outer),
    holes: boundary.holes.map(transformLoop),
  };
};

export const surfaceTriangles = (surface: SurfaceState): CadTriangle[] => {
  if (surface.kind === "bspline") {
    const tessellation = tessellateBsplineSurface(surface, 48, 48);
    return triangulateFaces(
      tessellation.vertices,
      tessellation.faces,
      surface.name,
    );
  }
  const [uMin, uMax] = surface.domain.u;
  const [vMin, vMax] = surface.domain.v;
  if (surface.kind === "plane") {
    const tessellation = triangulatePlanarSurface(
      planarBoundaryForSurface(surface),
    );
    const matrix = frameMatrix(surface.frame);
    return triangulateFaces(
      tessellation.vertices.map(([u, v]) =>
        transformedPoint([u, v, 0], matrix),
      ),
      tessellation.triangles,
      surface.name,
    );
  }
  const matrix = frameMatrix(surface.frame);
  const { radius } = surface.parameters as { radius: number };
  if (surface.kind === "cylinder") {
    return gridTriangles(64, 1, (uFraction, vFraction) => {
      const angle = uMin + (uMax - uMin) * uFraction;
      const height = vMin + (vMax - vMin) * vFraction;
      return transformedPoint(
        [radius * Math.cos(angle), radius * Math.sin(angle), height],
        matrix,
      );
    });
  }
  return gridTriangles(64, 32, (uFraction, vFraction) => {
    const longitude = uMin + (uMax - uMin) * uFraction;
    const latitude = vMin + (vMax - vMin) * vFraction;
    return transformedPoint(
      [
        radius * Math.cos(longitude) * Math.cos(latitude),
        radius * Math.sin(longitude) * Math.cos(latitude),
        radius * Math.sin(latitude),
      ],
      matrix,
    );
  });
};

export const meshTriangles = (mesh: MeshState): CadTriangle[] =>
  triangulateFaces(mesh.vertices, mesh.faces, mesh.name);

export const cadTriangleGroups = (
  scene: Pick<SharedSceneState, "shapes" | "surfaces" | "meshes">,
): CadTriangleGroup[] => [
  ...scene.shapes.map((shape) => ({
    id: shape.id,
    name: shape.name,
    color: shape.color,
    source: "shape" as const,
    triangles: shapeTriangles(shape),
  })),
  ...scene.surfaces.map((surface) => ({
    id: surface.id,
    name: surface.name,
    color: surface.color,
    source: "surface" as const,
    triangles: surfaceTriangles(surface),
  })),
  ...scene.meshes
    .filter((mesh) => !mesh.reference)
    .map((mesh) => ({
      id: mesh.id,
      name: mesh.name,
      color: mesh.color,
      source: "mesh" as const,
      triangles: meshTriangles(mesh),
    })),
];
