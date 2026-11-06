import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SpatialVolume, Vec3 } from "../src/core/types";
import {
  runBsplineSurface,
  runFixedTopology,
  runMinimumObb,
  runPolyfit,
} from "../src/reconstruction/runPointCloudReconstruction";

const boxFaces = [
  [0, 3, 2, 1],
  [4, 5, 6, 7],
  [0, 1, 5, 4],
  [1, 2, 6, 5],
  [2, 3, 7, 6],
  [3, 0, 4, 7],
];

let randomState = 13;
const random = (): number => {
  randomState = (randomState * 1_664_525 + 1_013_904_223) >>> 0;
  return randomState / 0x1_0000_0000;
};

const multiply = (
  left: number[][],
  right: number[][],
): number[][] =>
  left.map((row) =>
    right[0]!.map((_, column) =>
      row.reduce(
        (sum, value, index) =>
          sum + value * right[index]![column]!,
        0,
      ),
    ),
  );

const rotationMatrix = (
  xDegrees: number,
  yDegrees: number,
  zDegrees: number,
): number[][] => {
  const [x, y, z] = [xDegrees, yDegrees, zDegrees].map(
    (value) => (value * Math.PI) / 180,
  );
  const xRotation = [
    [1, 0, 0],
    [0, Math.cos(x!), -Math.sin(x!)],
    [0, Math.sin(x!), Math.cos(x!)],
  ];
  const yRotation = [
    [Math.cos(y!), 0, Math.sin(y!)],
    [0, 1, 0],
    [-Math.sin(y!), 0, Math.cos(y!)],
  ];
  const zRotation = [
    [Math.cos(z!), -Math.sin(z!), 0],
    [Math.sin(z!), Math.cos(z!), 0],
    [0, 0, 1],
  ];
  return multiply(multiply(zRotation, yRotation), xRotation);
};

const transform = (
  local: Vec3,
  center: Vec3,
  rotation: number[][],
): Vec3 => [
  center[0] +
    rotation[0]![0]! * local[0] +
    rotation[0]![1]! * local[1] +
    rotation[0]![2]! * local[2],
  center[1] +
    rotation[1]![0]! * local[0] +
    rotation[1]![1]! * local[1] +
    rotation[1]![2]! * local[2],
  center[2] +
    rotation[2]![0]! * local[0] +
    rotation[2]![1]! * local[1] +
    rotation[2]![2]! * local[2],
];

const boxPoints = (
  center: Vec3,
  extents: Vec3,
  rotation: number[][],
): Vec3[] => {
  const points: Vec3[] = [];
  for (let axis = 0; axis < 3; axis += 1) {
    const other = [0, 1, 2].filter((value) => value !== axis);
    for (const sign of [-1, 1]) {
      for (let index = 0; index < 900; index += 1) {
        const local: Vec3 = [0, 0, 0];
        local[axis] = (sign * extents[axis]!) / 2;
        local[other[0]!] =
          (random() - 0.5) * extents[other[0]!]!;
        local[other[1]!] =
          (random() - 0.5) * extents[other[1]!]!;
        points.push(transform(local, center, rotation));
      }
    }
  }
  return points;
};

const quadMeshPoints = (
  vertices: Vec3[],
  faces: number[][],
): Vec3[] => {
  const points: Vec3[] = [];
  for (const face of faces) {
    assert(face.length === 4, "The smoke-test mesh must use quad faces.");
    const [a, b, c, d] = face.map((index) => vertices[index]!);
    for (let index = 0; index < 300; index += 1) {
      const u = random();
      const v = random();
      points.push([
        (1 - u) * (1 - v) * a![0] +
          u * (1 - v) * b![0] +
          u * v * c![0] +
          (1 - u) * v * d![0],
        (1 - u) * (1 - v) * a![1] +
          u * (1 - v) * b![1] +
          u * v * c![1] +
          (1 - u) * v * d![1],
        (1 - u) * (1 - v) * a![2] +
          u * (1 - v) * b![2] +
          u * v * c![2] +
          (1 - u) * v * d![2],
      ]);
    }
  }
  return points;
};

const curvedSurfacePoints = (): Vec3[] => {
  const points: Vec3[] = [];
  for (let xIndex = 0; xIndex < 40; xIndex += 1) {
    const x = -1 + (2 * xIndex) / 39;
    for (let yIndex = 0; yIndex < 30; yIndex += 1) {
      const y = -0.6 + (1.2 * yIndex) / 29;
      points.push([x, y, 0.12 * x * x + 0.08 * y * y]);
    }
  }
  return points;
};

const ply = (points: Vec3[]): string =>
  `ply
format ascii 1.0
element vertex ${points.length}
property float x
property float y
property float z
end_header
${points.map((point) => point.join(" ")).join("\n")}
`;

const assert = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message);
  }
};

const directory = await mkdtemp(
  join(tmpdir(), "cadground-reconstruction-smoke-"),
);
try {
  const inputPath = resolve(directory, "points.ply");
  const artifactRoot = resolve(directory, "artifacts");
  const center: Vec3 = [1.2, -0.7, 2.4];
  const extents: Vec3 = [2, 1.1, 0.55];
  const rotation = rotationMatrix(17, -23, 31);
  const target = boxPoints(center, extents, rotation);
  const distractor = boxPoints([10, 10, 10], [1, 1, 1], rotation);
  await writeFile(inputPath, ply([...target, ...distractor]));
  const axes = rotation[0]!.map((_, axis) => [
    rotation[0]![axis]!,
    rotation[1]![axis]!,
    rotation[2]![axis]!,
  ]) as [Vec3, Vec3, Vec3];
  const volume: SpatialVolume = {
    kind: "obb",
    center,
    axes,
    halfExtents: [1.2, 0.7, 0.4],
  };
  const common = {
    inputPath,
    artifactRoot,
    volume,
    exclusions: [],
    pointIds: target.map((_point, index) => index),
  };

  const obb = await runMinimumObb(common);
  assert(
    obb.meshes.length === 1 &&
      obb.meshes[0]!.vertices.length === 8 &&
      obb.meshes[0]!.faces.length === 6,
    "Minimum OBB did not return exactly one 8-vertex, 6-face mesh.",
  );
  assert(
    obb.fittingError.rms < 0.005,
    `Minimum OBB RMS is too large: ${obb.fittingError.rms}`,
  );
  assert(
    obb.statistics.requestedPointCount === target.length &&
      obb.statistics.eligiblePointCount === target.length,
    "Minimum OBB did not restrict its input to the requested source point IDs.",
  );

  const initialVertices = obb.meshes[0]!.vertices.map(
    (vertex, index): Vec3 => [
      vertex[0] + (index % 2 === 0 ? 0.025 : -0.025),
      vertex[1] + (index % 3 === 0 ? -0.02 : 0.02),
      vertex[2] + (index % 4 === 0 ? 0.015 : -0.015),
    ],
  );
  const fixed = await runFixedTopology({
    ...common,
    meshes: [
      {
        vertexCount: 8,
        faces: boxFaces,
        initialVertices,
      },
    ],
  });
  assert(
    fixed.meshes.length === 1 &&
      fixed.meshes[0]!.vertices.length === 8 &&
      fixed.meshes[0]!.faces.length === 6 &&
      JSON.stringify(fixed.meshes[0]!.faces) ===
        JSON.stringify(boxFaces),
    "Fixed topology did not preserve the requested mesh.",
  );
  assert(
    fixed.initialFittingError !== undefined &&
      fixed.fittingError.rms < fixed.initialFittingError.rms,
    "Fixed-topology optimization did not improve RMS error.",
  );

  const hollowVertices: Vec3[] = [
    [0, 0, 0],
    [2, 0, 0],
    [2, 3, 0],
    [0, 3, 0],
    [0, 0, 1],
    [2, 0, 1],
    [2, 3, 1],
    [0, 3, 1],
    [0.25, 0.25, 1],
    [1.75, 0.25, 1],
    [1.75, 2.75, 1],
    [0.25, 2.75, 1],
    [0.5, 0.5, 0.3],
    [1.5, 0.5, 0.3],
    [1.5, 2.5, 0.3],
    [0.5, 2.5, 0.3],
  ];
  const hollowFaces = [
    [3, 2, 1, 0],
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
    [4, 5, 9, 8],
    [5, 6, 10, 9],
    [6, 7, 11, 10],
    [7, 4, 8, 11],
    [8, 9, 13, 12],
    [9, 10, 14, 13],
    [10, 11, 15, 14],
    [11, 8, 12, 15],
    [12, 13, 14, 15],
  ];
  const hollowInputPath = resolve(directory, "hollow-points.ply");
  await writeFile(
    hollowInputPath,
    ply(quadMeshPoints(hollowVertices, hollowFaces)),
  );
  const hollowInitial = hollowVertices.map(
    (vertex): Vec3 => [
      vertex[0] + 0.02,
      vertex[1] - 0.015,
      vertex[2] + 0.01,
    ],
  );
  const hollow = await runFixedTopology({
    inputPath: hollowInputPath,
    artifactRoot,
    exclusions: [],
    meshes: [
      {
        vertexCount: hollowVertices.length,
        faces: hollowFaces,
        initialVertices: hollowInitial,
      },
    ],
  });
  assert(
    hollow.meshes[0]!.vertices.length === 16 &&
      hollow.meshes[0]!.faces.length === 14 &&
      JSON.stringify(hollow.meshes[0]!.faces) ===
        JSON.stringify(hollowFaces),
    "Fixed topology did not preserve coplanar hollow-mesh faces.",
  );
  assert(
    hollow.initialFittingError !== undefined &&
      hollow.fittingError.rms < hollow.initialFittingError.rms,
    "Coplanar fixed-topology fitting did not improve RMS error.",
  );

  const curvedInputPath = resolve(directory, "curved-surface.ply");
  const curvedPoints = curvedSurfacePoints();
  await writeFile(curvedInputPath, ply(curvedPoints));
  const bspline = await runBsplineSurface({
    inputPath: curvedInputPath,
    artifactRoot,
    exclusions: [],
    pointIds: curvedPoints.map((_point, index) => index),
    controlGrid: [4, 4],
    tolerance: 0.01,
  });
  assert(bspline.accepted, "B-spline fitting rejected a smooth open surface.");
  assert(
    bspline.surface.parameters.controlPoints.length === 4 &&
      bspline.surface.parameters.controlPoints[0]?.length === 4,
    "B-spline fitting changed the requested 4×4 control topology.",
  );
  assert(
    bspline.residuals.p95 <= 0.01,
    `B-spline p95 residual is too large: ${bspline.residuals.p95}`,
  );

  const polyfit = await runPolyfit({
    ...common,
    distanceTolerance: 0.015,
    maximumMeshes: 1,
    maximumFaces: 20,
    complexityWeight: 0.2,
  });
  const polyfitFaces = polyfit.meshes.reduce(
    (total, mesh) => total + mesh.faces.length,
    0,
  );
  assert(
    polyfit.meshes.length === 1 && polyfitFaces <= 20,
    "PolyFit did not respect max_meshes or max_faces.",
  );
  assert(
    polyfit.fittingError.rms < 0.01,
    `PolyFit RMS is too large: ${polyfit.fittingError.rms}`,
  );

  console.log(
    JSON.stringify(
      {
        minimumObb: {
          vertices: obb.meshes[0]!.vertices.length,
          faces: obb.meshes[0]!.faces.length,
          rms: obb.fittingError.rms,
        },
        fixedTopology: {
          vertices: fixed.meshes[0]!.vertices.length,
          faces: fixed.meshes[0]!.faces.length,
          initialRms: fixed.initialFittingError!.rms,
          finalRms: fixed.fittingError.rms,
        },
        bspline: {
          accepted: bspline.accepted,
          controlGrid: [
            bspline.surface.parameters.controlPoints.length,
            bspline.surface.parameters.controlPoints[0]!.length,
          ],
          p95: bspline.residuals.p95,
        },
        polyfit: {
          meshes: polyfit.meshes.length,
          faces: polyfitFaces,
          rms: polyfit.fittingError.rms,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
