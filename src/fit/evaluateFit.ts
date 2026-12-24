import { shapeGeometryBounds, surfaceGeometryBounds } from "../geometry/bounds";
import { meshFaceTriangles } from "../geometry/meshFaceTriangles";
import { regionElements } from "../geometry/regionMembership";
import { decodePointRegionMask, pointRegionMaskHas } from "../geometry/pointRegionMask";
import { Euler, Quaternion, Vector3 } from "three";
import type {
  CadgroundSnapshot,
  EntityFitResult,
  FitEvaluationOptions,
  FitEvaluationResult,
  FitFocusScope,
  FitScaleResult,
  FitStatistics,
  MeshState,
  ResidualRegion,
  ResolvedFitEvaluationOptions,
  SceneObjectKind,
  ShapeState,
  SpatialFitStatistics,
  SurfaceState,
  Vec2,
  Vec3,
} from "../core/types";
import { focusedObjectGeometrySignatures } from "../validation/objectGeometrySignature";
import { TriangleDistanceIndex } from "../geometry/triangleDistance";
import { tessellateBsplineSurface } from "../geometry/bsplineSurface";
import { spatialVolumeFromPoints } from "../geometry/manualBoundingBox";
import { pointInsideSpatialVolume } from "../geometry/spatialVolume";
import {
  closestPointInPlanarSurface,
  planarBoundaryForSurface,
  pointInPlanarSurface,
} from "../geometry/planarSurface";

export interface PointCloudSample {
  points: Vec3[];
  supportPoints?: Vec3[];
  supportMesh?: TriangleDistanceIndex;
  sourceIndices: number[];
  totalPoints: number;
  samplingStrategy?: "voxel-balanced" | "provided";
  occupiedCells?: number;
  activePoints?: number;
  excludedPoints?: number;
  outsideFocusPoints?: number;
  exclusionRegions?: Array<{
    id: string;
    pointCount: number;
    reason: string;
  }>;
}

export interface FitAnalysis {
  result: FitEvaluationResult;
  cloudResiduals: number[];
  cloudSourceIndices: number[];
  cadSamples: CadSample[];
  cadResiduals: number[];
}

interface CadSample {
  point: Vec3;
  entityId: string;
  kind: SceneObjectKind;
}

interface SampledEntity {
  id: string;
  kind: SceneObjectKind;
  samples: Vec3[];
  approximate: boolean;
}

interface KdNode {
  index: number;
  axis: 0 | 1 | 2;
  left?: KdNode;
  right?: KdNode;
}

interface NearestResult {
  index: number;
  distanceSquared: number;
}

const DEFAULT_CLOUD_SAMPLE_LIMIT = 30_000;
const DEFAULT_CAD_SAMPLE_LIMIT = 30_000;
export const DEFAULT_TOLERANCE = 0.03;
const DEFAULT_MIN_COVERAGE = 0.95;
const DEFAULT_MIN_ENTITY_COVERAGE = 0.9;
const DEFAULT_MIN_SPATIAL_COVERAGE = 0.9;
const DEFAULT_MIN_CELL_COVERAGE = 0.8;
const GOLDEN_RATIO_CONJUGATE = 0.618_033_988_749_894_9;

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(Math.max(value, minimum), maximum);

const rounded = (value: number): number =>
  Number.isFinite(value) ? Number(value.toFixed(6)) : 0;

class KdTree {
  private readonly points: Vec3[];
  private readonly root?: KdNode;

  constructor(points: Vec3[]) {
    this.points = points;
    this.root = this.build(
      points.map((_, index) => index),
      0,
    );
  }

  nearest(point: Vec3, excludedIndex?: number): NearestResult | undefined {
    if (!this.root) {
      return undefined;
    }
    let bestIndex = -1;
    let bestDistanceSquared = Number.POSITIVE_INFINITY;

    const visit = (node?: KdNode): void => {
      if (!node) {
        return;
      }
      const candidate = this.points[node.index]!;
      const dx = candidate[0] - point[0];
      const dy = candidate[1] - point[1];
      const dz = candidate[2] - point[2];
      const distanceSquared = dx * dx + dy * dy + dz * dz;
      if (
        node.index !== excludedIndex &&
        distanceSquared < bestDistanceSquared
      ) {
        bestDistanceSquared = distanceSquared;
        bestIndex = node.index;
      }

      const delta = point[node.axis] - candidate[node.axis];
      const first = delta <= 0 ? node.left : node.right;
      const second = delta <= 0 ? node.right : node.left;
      visit(first);
      if (delta * delta < bestDistanceSquared) {
        visit(second);
      }
    };

    visit(this.root);
    return bestIndex < 0
      ? undefined
      : {
          index: bestIndex,
          distanceSquared: bestDistanceSquared,
        };
  }

  private build(indices: number[], depth: number): KdNode | undefined {
    if (indices.length === 0) {
      return undefined;
    }
    const axis = (depth % 3) as 0 | 1 | 2;
    indices.sort(
      (left, right) =>
        this.points[left]![axis] - this.points[right]![axis],
    );
    const middle = Math.floor(indices.length / 2);
    return {
      index: indices[middle]!,
      axis,
      left: this.build(indices.slice(0, middle), depth + 1),
      right: this.build(indices.slice(middle + 1), depth + 1),
    };
  }
}

const statistics = (
  values: number[],
  tolerance: number,
): FitStatistics => {
  if (values.length === 0) {
    return {
      count: 0,
      mean: 0,
      median: 0,
      p95: 0,
      max: 0,
      rmse: 0,
      withinTolerance: 0,
      coverage: 0,
    };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = values.reduce((total, value) => total + value, 0);
  const squared = values.reduce(
    (total, value) => total + value * value,
    0,
  );
  const withinTolerance = values.filter(
    (value) => value <= tolerance,
  ).length;
  return {
    count: values.length,
    mean: rounded(sum / values.length),
    median: rounded(sorted[Math.floor((sorted.length - 1) / 2)]!),
    p95: rounded(
      sorted[Math.max(Math.ceil(sorted.length * 0.95) - 1, 0)]!,
    ),
    max: rounded(sorted.at(-1)!),
    rmse: rounded(Math.sqrt(squared / values.length)),
    withinTolerance,
    coverage: rounded(withinTolerance / values.length),
  };
};

interface SpatialCellAccumulator {
  total: number;
  passing: number;
}

const spatialStatistics = (
  points: Vec3[],
  residuals: number[],
  tolerance: number,
  cellSize: number,
  requiredCellCoverage: number,
): SpatialFitStatistics => {
  if (points.length === 0 || residuals.length === 0) {
    return {
      cellSize: rounded(cellSize),
      cellCount: 0,
      passingCells: 0,
      requiredCellCoverage: rounded(requiredCellCoverage),
      coverage: 0,
      meanCellCoverage: 0,
      p10CellCoverage: 0,
      worstCellCoverage: 0,
    };
  }
  const minimum: Vec3 = [...points[0]!] as Vec3;
  for (const point of points.slice(1)) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis]!, point[axis]!);
    }
  }
  const cells = new Map<string, SpatialCellAccumulator>();
  for (
    let index = 0;
    index < Math.min(points.length, residuals.length);
    index += 1
  ) {
    const point = points[index]!;
    const key = [0, 1, 2]
      .map((axis) =>
        Math.floor((point[axis]! - minimum[axis]!) / cellSize),
      )
      .join(":");
    const cell = cells.get(key) ?? { total: 0, passing: 0 };
    cell.total += 1;
    if (residuals[index]! <= tolerance) {
      cell.passing += 1;
    }
    cells.set(key, cell);
  }
  const coverages = [...cells.values()]
    .map((cell) => cell.passing / cell.total)
    .sort((left, right) => left - right);
  const passingCells = coverages.filter(
    (coverage) => coverage >= requiredCellCoverage,
  ).length;
  return {
    cellSize: rounded(cellSize),
    cellCount: coverages.length,
    passingCells,
    requiredCellCoverage: rounded(requiredCellCoverage),
    coverage: rounded(passingCells / coverages.length),
    meanCellCoverage: rounded(
      coverages.reduce((sum, coverage) => sum + coverage, 0) /
        coverages.length,
    ),
    p10CellCoverage: rounded(
      coverages[Math.max(Math.ceil(coverages.length * 0.1) - 1, 0)]!,
    ),
    worstCellCoverage: rounded(coverages[0]!),
  };
};

export const estimatePointSpacing = (
  points: Vec3[],
  referenceLimit = 2_000,
  queryLimit = 2_000,
): number => {
  if (points.length < 2) {
    return 0;
  }
  const referenceCount = Math.min(points.length, referenceLimit);
  const referenceStep = points.length / referenceCount;
  const references = Array.from(
    { length: referenceCount },
    (_, index) =>
      points[
        Math.min(
          Math.floor(index * referenceStep),
          points.length - 1,
        )
      ]!,
  );
  const queryCount = Math.min(references.length, queryLimit);
  const queryStep = references.length / queryCount;
  const queryIndices = Array.from(
    { length: queryCount },
    (_, index) =>
      Math.min(
        Math.floor((index + 0.5) * queryStep),
        references.length - 1,
      ),
  );
  const tree = new KdTree(references);
  const distances = queryIndices
    .map((index) => tree.nearest(references[index]!, index))
    .filter((match): match is NearestResult => match !== undefined)
    .map((match) => Math.sqrt(match.distanceSquared))
    .filter((distance) => distance > 1e-12)
    .sort((left, right) => left - right);
  return distances.length === 0
    ? 0
    : distances[Math.floor((distances.length - 1) / 2)]!;
};

const cloudDiagonal = (points: Vec3[]): number => {
  if (points.length === 0) {
    return 0;
  }
  const minimum: Vec3 = [...points[0]!] as Vec3;
  const maximum: Vec3 = [...points[0]!] as Vec3;
  for (const point of points.slice(1)) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis]!, point[axis]!);
      maximum[axis] = Math.max(maximum[axis]!, point[axis]!);
    }
  }
  return Math.hypot(
    maximum[0] - minimum[0],
    maximum[1] - minimum[1],
    maximum[2] - minimum[2],
  );
};

const resolvedOptions = (
  options: FitEvaluationOptions,
): ResolvedFitEvaluationOptions => {
  return {
    tolerance: options.tolerance ?? DEFAULT_TOLERANCE,
    minCoverage: Math.max(
      options.minCoverage ?? DEFAULT_MIN_COVERAGE,
      DEFAULT_MIN_COVERAGE,
    ),
    minEntityCoverage:
      Math.max(
        options.minEntityCoverage ?? DEFAULT_MIN_ENTITY_COVERAGE,
        DEFAULT_MIN_ENTITY_COVERAGE,
      ),
    minSpatialCoverage:
      Math.max(
        options.minSpatialCoverage ?? DEFAULT_MIN_SPATIAL_COVERAGE,
        DEFAULT_MIN_SPATIAL_COVERAGE,
      ),
    minCellCoverage:
      Math.max(
        options.minCellCoverage ?? DEFAULT_MIN_CELL_COVERAGE,
        DEFAULT_MIN_CELL_COVERAGE,
      ),
    cloudSampleLimit: Math.round(
      options.cloudSampleLimit ?? DEFAULT_CLOUD_SAMPLE_LIMIT,
    ),
    cadSampleLimit: Math.round(
      options.cadSampleLimit ?? DEFAULT_CAD_SAMPLE_LIMIT,
    ),
    showHeatmap: options.showHeatmap ?? true,
  };
};

const validateOptions = (options: ResolvedFitEvaluationOptions): void => {
  if (!Number.isFinite(options.tolerance) || options.tolerance <= 0) {
    throw new Error("Fit tolerance must be greater than zero.");
  }
  if (
    !Number.isFinite(options.minCoverage) ||
    options.minCoverage <= 0 ||
    options.minCoverage > 1
  ) {
    throw new Error("Minimum coverage must be inside (0, 1].");
  }
  if (
    !Number.isFinite(options.minEntityCoverage) ||
    options.minEntityCoverage <= 0 ||
    options.minEntityCoverage > 1
  ) {
    throw new Error("Minimum entity coverage must be inside (0, 1].");
  }
  if (
    !Number.isFinite(options.minSpatialCoverage) ||
    options.minSpatialCoverage <= 0 ||
    options.minSpatialCoverage > 1
  ) {
    throw new Error("Minimum spatial coverage must be inside (0, 1].");
  }
  if (
    !Number.isFinite(options.minCellCoverage) ||
    options.minCellCoverage <= 0 ||
    options.minCellCoverage > 1
  ) {
    throw new Error("Minimum cell coverage must be inside (0, 1].");
  }
  if (
    !Number.isInteger(options.cloudSampleLimit) ||
    options.cloudSampleLimit < 100 ||
    options.cloudSampleLimit > 100_000
  ) {
    throw new Error(
      "Cloud sample limit must be an integer from 100 to 100000.",
    );
  }
  if (
    !Number.isInteger(options.cadSampleLimit) ||
    options.cadSampleLimit < 100 ||
    options.cadSampleLimit > 100_000
  ) {
    throw new Error(
      "CAD sample limit must be an integer from 100 to 100000.",
    );
  }
};

const gridDimensions = (
  lengthA: number,
  lengthB: number,
  spacing: number,
  cap: number,
): { a: number; b: number; approximate: boolean } => {
  let a = Math.max(2, Math.ceil(lengthA / spacing) + 1);
  let b = Math.max(2, Math.ceil(lengthB / spacing) + 1);
  const desired = a * b;
  if (desired <= cap) {
    return { a, b, approximate: false };
  }
  const scale = Math.sqrt(cap / desired);
  a = Math.max(2, Math.floor(a * scale));
  b = Math.max(2, Math.floor(b * scale));
  while (a * b > cap && (a > 2 || b > 2)) {
    if (a >= b && a > 2) {
      a -= 1;
    } else if (b > 2) {
      b -= 1;
    }
  }
  return { a, b, approximate: true };
};

const interpolate = (
  minimum: number,
  maximum: number,
  index: number,
  count: number,
): number =>
  count <= 1
    ? (minimum + maximum) / 2
    : minimum + ((maximum - minimum) * index) / (count - 1);

const rectangleSamples = (
  lengthA: number,
  lengthB: number,
  spacing: number,
  cap: number,
  pointAt: (a: number, b: number) => Vec3,
): { samples: Vec3[]; approximate: boolean } => {
  const dimensions = gridDimensions(lengthA, lengthB, spacing, cap);
  const samples: Vec3[] = [];
  for (let a = 0; a < dimensions.a; a += 1) {
    for (let b = 0; b < dimensions.b; b += 1) {
      samples.push(
        pointAt(
          dimensions.a <= 1 ? 0.5 : a / (dimensions.a - 1),
          dimensions.b <= 1 ? 0.5 : b / (dimensions.b - 1),
        ),
      );
    }
  }
  return { samples, approximate: dimensions.approximate };
};

const sampleShape = (
  shape: ShapeState,
  spacing: number,
  cap: number,
): SampledEntity => {
  const samples: Vec3[] = [];
  let approximate = false;
  const [cx, cy, cz] = shape.position;

  if (shape.kind === "sphere") {
    const radius = (shape.parameters as { radius: number }).radius;
    const desired = Math.max(
      64,
      Math.ceil((4 * Math.PI * radius * radius) / (spacing * spacing)),
    );
    const count = Math.min(desired, cap);
    approximate = desired > cap;
    for (let index = 0; index < count; index += 1) {
      const y = 1 - (2 * (index + 0.5)) / count;
      const radial = Math.sqrt(Math.max(1 - y * y, 0));
      const angle = 2 * Math.PI * index * GOLDEN_RATIO_CONJUGATE;
      samples.push([
        cx + radius * Math.cos(angle) * radial,
        cy + radius * Math.sin(angle) * radial,
        cz + radius * y,
      ]);
    }
  } else if (shape.kind === "box") {
    const [width, depth, height] = (
      shape.parameters as { size: Vec3 }
    ).size;
    const faceCap = Math.max(4, Math.floor(cap / 6));
    const faces = [
      rectangleSamples(width, depth, spacing, faceCap, (u, v) => [
        cx + (u - 0.5) * width,
        cy + (v - 0.5) * depth,
        cz - height / 2,
      ]),
      rectangleSamples(width, depth, spacing, faceCap, (u, v) => [
        cx + (u - 0.5) * width,
        cy + (v - 0.5) * depth,
        cz + height / 2,
      ]),
      rectangleSamples(width, height, spacing, faceCap, (u, v) => [
        cx + (u - 0.5) * width,
        cy - depth / 2,
        cz + (v - 0.5) * height,
      ]),
      rectangleSamples(width, height, spacing, faceCap, (u, v) => [
        cx + (u - 0.5) * width,
        cy + depth / 2,
        cz + (v - 0.5) * height,
      ]),
      rectangleSamples(depth, height, spacing, faceCap, (u, v) => [
        cx - width / 2,
        cy + (u - 0.5) * depth,
        cz + (v - 0.5) * height,
      ]),
      rectangleSamples(depth, height, spacing, faceCap, (u, v) => [
        cx + width / 2,
        cy + (u - 0.5) * depth,
        cz + (v - 0.5) * height,
      ]),
    ];
    for (const face of faces) {
      samples.push(...face.samples);
      approximate ||= face.approximate;
    }
  } else {
    const { radius, height } = shape.parameters as {
      radius: number;
      height: number;
    };
    const sideCap = Math.max(16, Math.floor(cap * 0.7));
    const angleLength = Math.PI * 2 * radius;
    const sideGrid = gridDimensions(
      angleLength,
      height,
      spacing,
      sideCap,
    );
    approximate ||= sideGrid.approximate;
    for (let angleIndex = 0; angleIndex < sideGrid.a; angleIndex += 1) {
      const angle = (angleIndex / sideGrid.a) * Math.PI * 2;
      for (let heightIndex = 0; heightIndex < sideGrid.b; heightIndex += 1) {
        samples.push([
          cx + radius * Math.cos(angle),
          cy + radius * Math.sin(angle),
          cz +
            interpolate(
              -height / 2,
              height / 2,
              heightIndex,
              sideGrid.b,
            ),
        ]);
      }
    }
    const capCount = Math.max(
      8,
      Math.floor((cap - samples.length) / 2),
    );
    for (const z of [cz - height / 2, cz + height / 2]) {
      for (let index = 0; index < capCount; index += 1) {
        const radial = radius * Math.sqrt((index + 0.5) / capCount);
        const angle =
          Math.PI * 2 * index * GOLDEN_RATIO_CONJUGATE;
        samples.push([
          cx + radial * Math.cos(angle),
          cy + radial * Math.sin(angle),
          z,
        ]);
      }
    }
  }

  if (shape.kind === "box" && shape.rotation) {
    const rotation = new Euler(
      shape.rotation[0] * Math.PI / 180,
      shape.rotation[1] * Math.PI / 180,
      shape.rotation[2] * Math.PI / 180,
      "XYZ",
    );
    const quaternion = new Quaternion().setFromEuler(rotation);
    const center = new Vector3().fromArray(shape.position);
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = new Vector3()
        .fromArray(samples[index]!)
        .sub(center)
        .applyQuaternion(quaternion)
        .add(center)
        .toArray() as Vec3;
    }
  }

  const cutSamples = shape.cut
    ? samples.filter((point) =>
        shape.cut!.keep === "above"
          ? point[2] >= shape.cut!.z
          : point[2] <= shape.cut!.z,
      )
    : samples;
  return {
    id: shape.id,
    kind: `shape.${shape.kind}`,
    samples: cutSamples,
    approximate,
  };
};

const surfaceTransform = (surface: SurfaceState): ((point: Vec3) => Vec3) => {
  const rotation = new Euler(
    surface.frame.rotation[0] * Math.PI / 180,
    surface.frame.rotation[1] * Math.PI / 180,
    surface.frame.rotation[2] * Math.PI / 180,
    "XYZ",
  );
  const origin = new Vector3().fromArray(surface.frame.origin);
  return (point) =>
    new Vector3()
      .fromArray(point)
      .applyEuler(rotation)
      .add(origin)
      .toArray() as Vec3;
};

const sampleSurface = (
  surface: SurfaceState,
  spacing: number,
  cap: number,
): SampledEntity => {
  const [uMin, uMax] = surface.domain.u;
  const [vMin, vMax] = surface.domain.v;
  const transform = surfaceTransform(surface);
  let result: { samples: Vec3[]; approximate: boolean };

  if (surface.kind === "bspline") {
    const segments = Math.max(4, Math.floor(Math.sqrt(cap)) - 1);
    const tessellation = tessellateBsplineSurface(
      surface,
      segments,
      segments,
    );
    result = {
      samples: tessellation.vertices.slice(0, cap),
      approximate: tessellation.vertices.length > cap,
    };
  } else if (surface.kind === "plane") {
    const boundary = planarBoundaryForSurface(surface);
    const samples: Vec3[] = [];
    const boundaryPoints = [boundary.outer, ...boundary.holes].flat();
    for (const [u, v] of boundaryPoints.slice(0, cap)) {
      samples.push(transform([u, v, 0]));
    }
    const availableGridSamples = cap - samples.length;
    const gridCap = Math.max(availableGridSamples, 4);
    const dimensions = gridDimensions(
      uMax - uMin,
      vMax - vMin,
      spacing,
      gridCap,
    );
    grid: for (let uIndex = 0; uIndex < dimensions.a; uIndex += 1) {
      for (let vIndex = 0; vIndex < dimensions.b; vIndex += 1) {
        if (samples.length >= cap) {
          break grid;
        }
        const local: Vec2 = [
          interpolate(uMin, uMax, uIndex, dimensions.a),
          interpolate(vMin, vMax, vIndex, dimensions.b),
        ];
        if (pointInPlanarSurface(local, boundary)) {
          samples.push(transform([local[0], local[1], 0]));
        }
      }
    }
    result = {
      samples,
      approximate:
        boundaryPoints.length > cap ||
        dimensions.approximate ||
        dimensions.a * dimensions.b > availableGridSamples,
    };
  } else {
    const radius = (surface.parameters as { radius: number }).radius;
    const lengthU = radius * (uMax - uMin);
    const lengthV =
      surface.kind === "cylinder"
        ? vMax - vMin
        : radius * (vMax - vMin);
    result = rectangleSamples(
      lengthU,
      lengthV,
      spacing,
      cap,
      (u, v) => {
        const parameterU = uMin + u * (uMax - uMin);
        const parameterV = vMin + v * (vMax - vMin);
        return transform(
          surface.kind === "cylinder"
            ? [
                radius * Math.cos(parameterU),
                radius * Math.sin(parameterU),
                parameterV,
              ]
            : [
                radius *
                  Math.cos(parameterV) *
                  Math.cos(parameterU),
                radius *
                  Math.cos(parameterV) *
                  Math.sin(parameterU),
                radius * Math.sin(parameterV),
              ],
        );
      },
    );
  }
  return {
    id: surface.id,
    kind: `surface.${surface.kind}`,
    samples: result.samples,
    approximate: result.approximate,
  };
};

interface Triangle {
  a: Vec3;
  b: Vec3;
  c: Vec3;
  area: number;
}

const meshTriangles = (mesh: MeshState): Triangle[] => {
  const triangles: Triangle[] = [];
  for (const face of mesh.faces) {
    for (const indices of meshFaceTriangles(mesh.vertices, face)) {
      const [a, b, c] = indices.map(index => mesh.vertices[index]!) as [Vec3, Vec3, Vec3];
      const ab = new Vector3(
        b[0] - a[0],
        b[1] - a[1],
        b[2] - a[2],
      );
      const ac = new Vector3(
        c[0] - a[0],
        c[1] - a[1],
        c[2] - a[2],
      );
      triangles.push({
        a,
        b,
        c,
        area: ab.cross(ac).length() / 2,
      });
    }
  }
  return triangles;
};

const sampleMesh = (
  mesh: MeshState,
  spacing: number,
  cap: number,
): SampledEntity => {
  const triangles = meshTriangles(mesh);
  const totalArea = triangles.reduce(
    (total, triangle) => total + triangle.area,
    0,
  );
  const desired = Math.max(
    triangles.length,
    Math.ceil(totalArea / (spacing * spacing)),
  );
  const target = Math.min(desired, cap);
  const samples: Vec3[] = [];

  for (const triangle of triangles) {
    const count = Math.max(
      1,
      Math.round((triangle.area / totalArea) * target),
    );
    for (let index = 0; index < count && samples.length < cap; index += 1) {
      const u = Math.sqrt((index + 0.5) / count);
      const v = (index * GOLDEN_RATIO_CONJUGATE) % 1;
      const weightA = 1 - u;
      const weightB = u * (1 - v);
      const weightC = u * v;
      samples.push([
        triangle.a[0] * weightA +
          triangle.b[0] * weightB +
          triangle.c[0] * weightC,
        triangle.a[1] * weightA +
          triangle.b[1] * weightB +
          triangle.c[1] * weightC,
        triangle.a[2] * weightA +
          triangle.b[2] * weightB +
          triangle.c[2] * weightC,
      ]);
    }
  }
  return {
    id: mesh.id,
    kind: "mesh",
    samples,
    approximate: desired > cap,
  };
};

const sampleCad = (
  snapshot: CadgroundSnapshot,
  spacing: number,
  limit: number,
  focus?: FitFocusScope,
): { samples: CadSample[]; entities: SampledEntity[]; approximate: boolean } => {
  const inferredEntityIds = new Set(
    snapshot.objects.flatMap(
      (object) => object.inferredComponentIds ?? [],
    ),
  );
  const objectsById = new Map(
    snapshot.objects.map((object) => [object.id, object]),
  );
  const objectComponentIds = (id: string): string[] => {
    const object = objectsById.get(id);
    if (!object) {
      return [id];
    }
    return [
      ...object.componentIds,
      ...(object.childObjectIds ?? []).flatMap(objectComponentIds),
    ];
  };
  const focusedEntityIds = focus?.objectIds
    ? new Set(
        focus.objectIds.flatMap(objectComponentIds),
      )
    : undefined;
  const shapes = snapshot.shapes.filter(
    ({ id }) =>
      !inferredEntityIds.has(id) &&
      (!focusedEntityIds || focusedEntityIds.has(id)),
  );
  const surfaces = snapshot.surfaces.filter(
    ({ id }) =>
      !inferredEntityIds.has(id) &&
      (!focusedEntityIds || focusedEntityIds.has(id)),
  );
  const meshes = snapshot.meshes.filter(
    ({ id, name, reference }) =>
      !reference &&
      !inferredEntityIds.has(id) &&
      !name.startsWith("Experimental Poisson ·") &&
      !name.startsWith("Poisson scene reference ·") &&
      (!focusedEntityIds || focusedEntityIds.has(id)),
  );
  const entityCount =
    shapes.length + surfaces.length + meshes.length;
  if (entityCount === 0) {
    return { samples: [], entities: [], approximate: false };
  }
  const perEntityCap = Math.max(64, Math.floor(limit / entityCount));
  const sampledEntities: SampledEntity[] = [
    ...shapes.map((shape) =>
      sampleShape(shape, spacing, perEntityCap),
    ),
    ...surfaces.map((surface) =>
      sampleSurface(surface, spacing, perEntityCap),
    ),
    ...meshes.map((mesh) =>
      sampleMesh(mesh, spacing, perEntityCap),
    ),
  ];
  const entities = sampledEntities
    .map((entity) => ({
      ...entity,
      samples: focus
        ? entity.samples.filter((point) =>
            pointInsideSpatialVolume(point, focus.volume),
          )
        : entity.samples,
    }))
    .filter((entity) => entity.samples.length > 0);
  const samples = entities
    .flatMap((entity) =>
      entity.samples.map((point) => ({
        point,
        entityId: entity.id,
        kind: entity.kind,
      })),
    )
    .slice(0, limit);
  return {
    samples,
    entities,
    approximate:
      entities.some((entity) => entity.approximate) ||
      entities.reduce((total, entity) => total + entity.samples.length, 0) >
        limit,
  };
};

interface ClosestPointResult {
  point: Vec3;
  distanceSquared: number;
}

interface CadDistanceMatch extends ClosestPointResult {
  entityId: string;
  kind: SceneObjectKind;
}

interface AnalyticEntity {
  bounds?: { min: Vec3; max: Vec3 };
  id: string;
  kind: SceneObjectKind;
  closestPoint: (point: Vec3) => ClosestPointResult;
}

interface DistanceTriangle extends Triangle {
  entityId: string;
  kind: SceneObjectKind;
}

const squaredDistance = (left: Vec3, right: Vec3): number => {
  const dx = left[0] - right[0];
  const dy = left[1] - right[1];
  const dz = left[2] - right[2];
  return dx * dx + dy * dy + dz * dz;
};

const subtract = (left: Vec3, right: Vec3): Vec3 => [
  left[0] - right[0],
  left[1] - right[1],
  left[2] - right[2],
];

const closestPointOnBox = (
  point: Vec3,
  center: Vec3,
  size: Vec3,
  rotationDegrees: Vec3 = [0, 0, 0],
): ClosestPointResult => {
  const half: Vec3 = [size[0] / 2, size[1] / 2, size[2] / 2];
  const rotation = new Euler(
    rotationDegrees[0] * Math.PI / 180,
    rotationDegrees[1] * Math.PI / 180,
    rotationDegrees[2] * Math.PI / 180,
    "XYZ",
  );
  const quaternion = new Quaternion().setFromEuler(rotation);
  const inverse = quaternion.clone().invert();
  const centerVector = new Vector3().fromArray(center);
  const local = new Vector3()
    .fromArray(point)
    .sub(centerVector)
    .applyQuaternion(inverse)
    .toArray() as Vec3;
  const closestLocal: Vec3 = [
    clamp(local[0], -half[0], half[0]),
    clamp(local[1], -half[1], half[1]),
    clamp(local[2], -half[2], half[2]),
  ];
  const inside = [0, 1, 2].every(
    (axis) => Math.abs(local[axis]!) <= half[axis]!,
  );
  if (inside) {
    const gaps = [0, 1, 2].map(
      (axis) => half[axis]! - Math.abs(local[axis]!),
    );
    const axis = gaps.indexOf(Math.min(...gaps));
    closestLocal[axis] =
      (local[axis]! < 0 ? -1 : 1) * half[axis]!;
  }
  const closest = new Vector3()
    .fromArray(closestLocal)
    .applyQuaternion(quaternion)
    .add(centerVector)
    .toArray() as Vec3;
  return {
    point: closest,
    distanceSquared: squaredDistance(point, closest),
  };
};

const closestPointOnSphere = (
  point: Vec3,
  center: Vec3,
  radius: number,
): ClosestPointResult => {
  const local = subtract(point, center);
  const length = Math.hypot(...local);
  const scale = length > 1e-12 ? radius / length : 0;
  const closest: Vec3 =
    length > 1e-12
      ? [
          center[0] + local[0] * scale,
          center[1] + local[1] * scale,
          center[2] + local[2] * scale,
        ]
      : [center[0] + radius, center[1], center[2]];
  return {
    point: closest,
    distanceSquared: squaredDistance(point, closest),
  };
};

const closestPointOnClosedCylinder = (
  point: Vec3,
  center: Vec3,
  radius: number,
  height: number,
): ClosestPointResult => {
  const local = subtract(point, center);
  const radial = Math.hypot(local[0], local[1]);
  const halfHeight = height / 2;
  let closestRadial = Math.min(radial, radius);
  let closestZ = clamp(local[2], -halfHeight, halfHeight);
  const inside = radial <= radius && Math.abs(local[2]) <= halfHeight;
  if (inside) {
    const radialGap = radius - radial;
    const capGap = halfHeight - Math.abs(local[2]);
    if (radialGap <= capGap) {
      closestRadial = radius;
    } else {
      closestZ = local[2] < 0 ? -halfHeight : halfHeight;
    }
  }
  const radialScale = radial > 1e-12 ? closestRadial / radial : 0;
  const closest: Vec3 = [
    center[0] +
      (radial > 1e-12
        ? local[0] * radialScale
        : closestRadial),
    center[1] + local[1] * radialScale,
    center[2] + closestZ,
  ];
  return {
    point: closest,
    distanceSquared: squaredDistance(point, closest),
  };
};

const surfaceTransforms = (
  surface: SurfaceState,
): {
  toLocal: (point: Vec3) => Vec3;
  toWorld: (point: Vec3) => Vec3;
} => {
  const rotation = new Euler(
    surface.frame.rotation[0] * Math.PI / 180,
    surface.frame.rotation[1] * Math.PI / 180,
    surface.frame.rotation[2] * Math.PI / 180,
    "XYZ",
  );
  const quaternion = new Quaternion().setFromEuler(rotation);
  const inverse = quaternion.clone().invert();
  const origin = new Vector3().fromArray(surface.frame.origin);
  return {
    toLocal: (point) =>
      new Vector3()
        .fromArray(point)
        .sub(origin)
        .applyQuaternion(inverse)
        .toArray() as Vec3,
    toWorld: (point) =>
      new Vector3()
        .fromArray(point)
        .applyQuaternion(quaternion)
        .add(origin)
        .toArray() as Vec3,
  };
};

const closestAngleInDomain = (
  angle: number,
  minimum: number,
  maximum: number,
): number => {
  if (maximum - minimum >= Math.PI * 2 - 1e-9) {
    const turns = Math.round((minimum - angle) / (Math.PI * 2));
    return angle + turns * Math.PI * 2;
  }
  let best = minimum;
  let bestDistance = Number.POSITIVE_INFINITY;
  const baseTurn = Math.round((minimum - angle) / (Math.PI * 2));
  for (let offset = -2; offset <= 2; offset += 1) {
    const candidate = angle + (baseTurn + offset) * Math.PI * 2;
    const clamped = clamp(candidate, minimum, maximum);
    const distance = Math.abs(candidate - clamped);
    if (distance < bestDistance) {
      best = clamped;
      bestDistance = distance;
    }
  }
  return best;
};

const analyticEntities = (
  snapshot: CadgroundSnapshot,
  entityIds: Set<string>,
): AnalyticEntity[] => {
  const shapes: AnalyticEntity[] = snapshot.shapes
    .filter((shape) => entityIds.has(shape.id) && !shape.cut)
    .map((shape): AnalyticEntity => {
      if (shape.kind === "box") {
        const size = (shape.parameters as { size: Vec3 }).size;
        return {
          id: shape.id,
          kind: "shape.box",
          closestPoint: (point) =>
            closestPointOnBox(
              point,
              shape.position,
              size,
              shape.rotation,
            ),
        };
      }
      if (shape.kind === "sphere") {
        const radius = (shape.parameters as { radius: number }).radius;
        return {
          id: shape.id,
          kind: "shape.sphere",
          closestPoint: (point) =>
            closestPointOnSphere(point, shape.position, radius),
        };
      }
      const { radius, height } = shape.parameters as {
        radius: number;
        height: number;
      };
      return {
        id: shape.id,
        kind: "shape.cylinder",
        closestPoint: (point) =>
          closestPointOnClosedCylinder(
            point,
            shape.position,
            radius,
            height,
          ),
      };
    });
  const surfaces: AnalyticEntity[] = snapshot.surfaces
    .filter(
      (surface) =>
        entityIds.has(surface.id) &&
        (surface.kind === "plane" || surface.kind === "cylinder"),
    )
    .map((surface): AnalyticEntity => {
      const transforms = surfaceTransforms(surface);
      const [uMin, uMax] = surface.domain.u;
      const [vMin, vMax] = surface.domain.v;
      if (surface.kind === "plane") {
        const boundary = planarBoundaryForSurface(surface);
        return {
          id: surface.id,
          kind: "surface.plane",
          closestPoint: (point) => {
            const local = transforms.toLocal(point);
            const localClosest = closestPointInPlanarSurface(
              [local[0], local[1]],
              boundary,
            );
            const closest = transforms.toWorld([
              localClosest[0],
              localClosest[1],
              0,
            ]);
            return {
              point: closest,
              distanceSquared: squaredDistance(point, closest),
            };
          },
        };
      }
      const radius = (surface.parameters as { radius: number }).radius;
      return {
        id: surface.id,
        kind: "surface.cylinder",
        closestPoint: (point) => {
          const local = transforms.toLocal(point);
          const radial = Math.hypot(local[0], local[1]);
          const angle = closestAngleInDomain(
            radial > 1e-12 ? Math.atan2(local[1], local[0]) : uMin,
            uMin,
            uMax,
          );
          const closest = transforms.toWorld([
            radius * Math.cos(angle),
            radius * Math.sin(angle),
            clamp(local[2], vMin, vMax),
          ]);
          return {
            point: closest,
            distanceSquared: squaredDistance(point, closest),
          };
        },
      };
    });
  const bounds = new Map([
    ...snapshot.shapes.filter(shape => entityIds.has(shape.id)).map(shapeGeometryBounds),
    ...snapshot.surfaces.filter(surface => entityIds.has(surface.id) && surface.kind === "plane").map(surfaceGeometryBounds),
  ].map(box => [box.id, box]));
  return [...shapes, ...surfaces].map(entity => ({ ...entity, bounds: bounds.get(entity.id) }));
};

class CadDistanceIndex {
  private readonly samples: CadSample[];
  private readonly needsSamples: boolean;
  private readonly sampleTree?: KdTree;
  private readonly analytics: AnalyticEntity[];
  private readonly triangleIndex: TriangleDistanceIndex<DistanceTriangle>;
  private readonly focus?: FitFocusScope;

  constructor(
    snapshot: CadgroundSnapshot,
    cad: { samples: CadSample[]; entities: SampledEntity[] },
    focus?: FitFocusScope,
  ) {
    this.samples = cad.samples;
    this.sampleTree =
      cad.samples.length > 0
        ? new KdTree(cad.samples.map(({ point }) => point))
        : undefined;
    const entityIds = new Set(cad.entities.map(({ id }) => id));
    this.analytics = analyticEntities(snapshot, entityIds);
    // Exact primitives and triangles need no nearest-sample search for display.
    this.needsSamples = Boolean(focus) ||
      this.analytics.length + cad.entities.filter(entity => entity.kind === "mesh").length < entityIds.size;
    const triangles = snapshot.meshes
      .filter((mesh) => entityIds.has(mesh.id))
      .flatMap((mesh) =>
        meshTriangles(mesh)
          .filter((triangle) => triangle.area > 1e-14)
          .map((triangle): DistanceTriangle => ({
            ...triangle,
            entityId: mesh.id,
            kind: "mesh",
          })),
      );
    this.triangleIndex = new TriangleDistanceIndex(triangles);
    this.focus = focus;
  }

  nearest(point: Vec3, display = false): CadDistanceMatch | undefined {
    let best: CadDistanceMatch | undefined;
    const sampled = display && !this.needsSamples ? undefined : this.sampleTree?.nearest(point);
    if (sampled) {
      const sample = this.samples[sampled.index]!;
      best = {
        point: sample.point,
        entityId: sample.entityId,
        kind: sample.kind,
        distanceSquared: sampled.distanceSquared,
      };
    }
    const triangle = this.triangleIndex.nearest(
      point,
      this.focus
        ? (candidate) => pointInsideSpatialVolume(candidate, this.focus!.volume)
        : undefined,
    );
    // Use the nearest triangle as a bound, but preserve the evaluator's
    // assignment order on ties (sample, analytic primitive, then triangle).
    let limit = Math.min(best?.distanceSquared ?? Infinity, triangle?.distanceSquared ?? Infinity);
    for (const entity of this.analytics) {
      if (entity.bounds) {
        const { min, max } = entity.bounds;
        const x = Math.max(0, min[0] - point[0], point[0] - max[0]);
        const y = Math.max(0, min[1] - point[1], point[1] - max[1]);
        const z = Math.max(0, min[2] - point[2], point[2] - max[2]);
        if (x * x + y * y + z * z > limit) {
          continue;
        }
      }
      const candidate = entity.closestPoint(point);
      if (
        candidate.distanceSquared <
          (best?.distanceSquared ?? Number.POSITIVE_INFINITY) &&
        (!this.focus ||
          pointInsideSpatialVolume(candidate.point, this.focus.volume))
      ) {
        limit = Math.min(limit, candidate.distanceSquared);
        best = {
          ...candidate,
          entityId: entity.id,
          kind: entity.kind,
        };
      }
    }
    if (triangle && triangle.distanceSquared < (best?.distanceSquared ?? Infinity)) {
      best = {
        point: triangle.point,
        distanceSquared: triangle.distanceSquared,
        entityId: triangle.triangle.entityId,
        kind: triangle.triangle.kind,
      };
    }
    return best;
  }
}

interface RegionAccumulator {
  points: Vec3[];
  residuals: number[];
}

const worstRegions = (
  points: Vec3[],
  residuals: number[],
  tolerance: number,
  spacing: number,
  diagonal: number,
): ResidualRegion[] => {
  if (points.length === 0) {
    return [];
  }
  const minimum: Vec3 = [...points[0]!] as Vec3;
  for (const point of points.slice(1)) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis]!, point[axis]!);
    }
  }
  const cellSize = Math.max(
    tolerance * 4,
    spacing * 4,
    diagonal / 100,
    1e-6,
  );
  const cells = new Map<string, RegionAccumulator>();
  for (let index = 0; index < points.length; index += 1) {
    const residual = residuals[index]!;
    if (residual <= tolerance) {
      continue;
    }
    const point = points[index]!;
    const key = [0, 1, 2]
      .map((axis) =>
        Math.floor((point[axis]! - minimum[axis]!) / cellSize),
      )
      .join(":");
    const cell = cells.get(key) ?? { points: [], residuals: [] };
    cell.points.push(point);
    cell.residuals.push(residual);
    cells.set(key, cell);
  }

  return [...cells.values()]
    .map((cell): ResidualRegion => {
      const boundsMin: Vec3 = [...cell.points[0]!] as Vec3;
      const boundsMax: Vec3 = [...cell.points[0]!] as Vec3;
      const center: Vec3 = [0, 0, 0];
      for (const point of cell.points) {
        for (let axis = 0; axis < 3; axis += 1) {
          boundsMin[axis] = Math.min(boundsMin[axis]!, point[axis]!);
          boundsMax[axis] = Math.max(boundsMax[axis]!, point[axis]!);
          center[axis] = center[axis]! + point[axis]!;
        }
      }
      for (let axis = 0; axis < 3; axis += 1) {
        center[axis] = center[axis]! / cell.points.length;
      }
      return {
        center: center.map(rounded) as Vec3,
        volume:
          spatialVolumeFromPoints(cell.points, cellSize / 2) ?? {
            kind: "obb",
            center: center.map(rounded) as Vec3,
            axes: [
              [1, 0, 0],
              [0, 1, 0],
              [0, 0, 1],
            ],
            halfExtents: [cellSize / 2, cellSize / 2, cellSize / 2],
          },
        pointCount: cell.points.length,
        mean: rounded(
          cell.residuals.reduce((sum, value) => sum + value, 0) /
            cell.residuals.length,
        ),
        max: rounded(Math.max(...cell.residuals)),
      };
    })
    .sort(
      (left, right) =>
        right.pointCount * right.mean - left.pointCount * left.mean,
    )
    .slice(0, 8);
};

export const prepareFitModel = (
  snapshot: CadgroundSnapshot,
  requestedOptions: FitEvaluationOptions = {},
  focus?: FitFocusScope,
) => {
  const excluded = snapshot.regions.filter(region => region.mode === "exclude").flatMap(region => regionElements(region.membership));
  const excludedComponents = new Set(excluded.flatMap(item => item.kind === "components" ? item.ids : []));
  snapshot = { ...snapshot,
    shapes: snapshot.shapes.filter(shape => !excludedComponents.has(shape.id)),
    surfaces: snapshot.surfaces.filter(surface => !excludedComponents.has(surface.id)),
    meshes: snapshot.meshes.filter(mesh => !excludedComponents.has(mesh.id)).map(mesh => {
      const masks = excluded.flatMap(item => item.kind === "mesh-face-mask" && item.meshId === mesh.id ? [decodePointRegionMask(item.data, item.faceCount)] : []);
      return masks.length ? { ...mesh, faces: mesh.faces.filter((_, id) => !masks.some(mask => pointRegionMaskHas(mask, id))) } : mesh;
    }).filter(mesh => mesh.faces.length > 0),
  };
  const options = resolvedOptions(requestedOptions);
  validateOptions(options);

  const cad = sampleCad(
    snapshot,
    Math.max(options.tolerance / 4, 1e-5),
    options.cadSampleLimit,
    focus,
  );
  const cadDistanceIndex = new CadDistanceIndex(snapshot, cad, focus);
  return { snapshot, cad, cadDistanceIndex, focus, options, requestedOptions };
};

export const scanSupport = (cloud: PointCloudSample) =>
  cloud.supportMesh ?? new KdTree(cloud.supportPoints ?? cloud.points);

export const evaluateFit = (
  cloud: PointCloudSample,
  snapshot: CadgroundSnapshot,
  requestedOptions: FitEvaluationOptions = {},
  focus?: FitFocusScope,
): FitAnalysis => evaluatePreparedFit(cloud, prepareFitModel(snapshot, requestedOptions, focus));

export const evaluatePreparedFit = (
  cloud: PointCloudSample,
  model: ReturnType<typeof prepareFitModel>,
  support = scanSupport(cloud),
): FitAnalysis => {
  if (cloud.points.length === 0 || cloud.totalPoints === 0) {
    throw new Error("Fit evaluation requires a non-empty point cloud.");
  }
  const { snapshot, cad, cadDistanceIndex, focus, options, requestedOptions } = model;
  const spacing = estimatePointSpacing(cloud.points);
  const diagonal = cloudDiagonal(cloud.points);
  const cloudResiduals: number[] = [];
  const cadResiduals: number[] = [];
  const cloudByEntity = new Map<string, number[]>();
  const cadByEntity = new Map<string, number[]>();

  if (cad.samples.length > 0) {
    for (const point of cloud.points) {
      const nearest = cadDistanceIndex.nearest(point);
      const residual = nearest
        ? Math.sqrt(nearest.distanceSquared)
        : Number.POSITIVE_INFINITY;
      const entityId = nearest?.entityId ?? "";
      cloudResiduals.push(residual);
      if (entityId) {
        const values = cloudByEntity.get(entityId) ?? [];
        values.push(residual);
        cloudByEntity.set(entityId, values);
      }
    }

    for (const sample of cad.samples) {
      const nearest = support.nearest(sample.point);
      const residual = nearest
        ? Math.sqrt(nearest.distanceSquared)
        : Number.POSITIVE_INFINITY;
      cadResiduals.push(residual);
      const values = cadByEntity.get(sample.entityId) ?? [];
      values.push(residual);
      cadByEntity.set(sample.entityId, values);
    }
  } else {
    cloudResiduals.push(
      ...Array.from(
        { length: cloud.points.length },
        () => diagonal || 1,
      ),
    );
  }

  const cloudToCad = statistics(cloudResiduals, options.tolerance);
  const cadToCloud = statistics(cadResiduals, options.tolerance);
  const spatialCellSize = Math.max(
    options.tolerance * 8,
    diagonal / 100,
    1e-6,
  );
  const scaleDefinitions: Array<{
    label: FitScaleResult["label"];
    tolerance: number;
  }> = [
    { label: "fine", tolerance: options.tolerance / 2 },
    { label: "target", tolerance: options.tolerance },
    { label: "coarse", tolerance: options.tolerance * 2 },
  ];
  const cadPoints = cad.samples.map(({ point }) => point);
  const scales: FitScaleResult[] = scaleDefinitions.map(
    ({ label, tolerance }) => ({
      label,
      tolerance: rounded(tolerance),
      cloudToCad: statistics(cloudResiduals, tolerance),
      cadToCloud: statistics(cadResiduals, tolerance),
      cloudSpatial: spatialStatistics(
        cloud.points,
        cloudResiduals,
        tolerance,
        spatialCellSize,
        options.minCellCoverage,
      ),
      cadSpatial: spatialStatistics(
        cadPoints,
        cadResiduals,
        tolerance,
        spatialCellSize,
        options.minCellCoverage,
      ),
    }),
  );
  const targetScale = scales[1]!;
  const entities: EntityFitResult[] = cad.entities.map((entity) => {
    const entityCloudToCad = statistics(
      cloudByEntity.get(entity.id) ?? [],
      options.tolerance,
    );
    const entityCadToCloud = statistics(
      cadByEntity.get(entity.id) ?? [],
      options.tolerance,
    );
    return {
      id: entity.id,
      kind: entity.kind,
      cloudAssignments: entityCloudToCad.count,
      cadSamples: entityCadToCloud.count,
      cloudToCad: entityCloudToCad,
      cadToCloud: entityCadToCloud,
      accepted:
        entityCloudToCad.count > 0 &&
        entityCloudToCad.coverage >= options.minCellCoverage &&
        entityCadToCloud.count > 0 &&
        entityCadToCloud.coverage >= options.minEntityCoverage,
    };
  });

  const reasons: string[] = [];
  if (cad.samples.length === 0) {
    reasons.push("No CAD geometry is available to evaluate.");
  }
  if (cloudToCad.coverage < options.minCoverage) {
    reasons.push(
      `Cloud-to-CAD coverage ${rounded(cloudToCad.coverage * 100)}% is below ${rounded(options.minCoverage * 100)}%.`,
    );
  }
  if (cadToCloud.coverage < options.minCoverage) {
    reasons.push(
      `CAD-to-cloud coverage ${rounded(cadToCloud.coverage * 100)}% is below ${rounded(options.minCoverage * 100)}%.`,
    );
  }
  if (
    targetScale.cloudSpatial.coverage < options.minSpatialCoverage
  ) {
    reasons.push(
      `Cloud-to-CAD spatial coverage ${rounded(targetScale.cloudSpatial.coverage * 100)}% is below ${rounded(options.minSpatialCoverage * 100)}%; some occupied regions remain poorly reconstructed.`,
    );
  }
  if (
    targetScale.cadSpatial.coverage < options.minSpatialCoverage
  ) {
    reasons.push(
      `CAD-to-cloud spatial support ${rounded(targetScale.cadSpatial.coverage * 100)}% is below ${rounded(options.minSpatialCoverage * 100)}%; some CAD regions lack scan support.`,
    );
  }
  const rejectedEntities = entities
    .filter((entity) => !entity.accepted)
    .map((entity) => entity.id);
  if (rejectedEntities.length > 0) {
    reasons.push(
      `Unsupported or poorly fitted entities: ${rejectedEntities.join(", ")}.`,
    );
  }

  const approximate =
    cloud.points.length < (cloud.activePoints ?? cloud.totalPoints) ||
    cad.approximate;
  const activeCloudPoints =
    cloud.activePoints ?? Math.max(cloud.totalPoints - (cloud.excludedPoints ?? 0), 0);
  const excludedCloudPoints = cloud.excludedPoints ?? 0;
  const excludedFraction =
    cloud.totalPoints > 0
      ? excludedCloudPoints / cloud.totalPoints
      : 0;
  const warnings = [
    "CAD-to-cloud support is not automatically occlusion-aware; explicitly marked inferred continuation entities are excluded from both fit directions.",
    "Fit acceptance measures geometric proximity and spatial coverage; visual multi-view inspection and topology checks remain separate requirements.",
    "Estimated point spacing is diagnostic only and does not alter the declared tolerance.",
  ];
  if (approximate) {
    warnings.push(
      "Coverage is estimated from deterministic source-point and CAD-surface samples; increase sample limits for a denser check.",
    );
  }
  if (snapshot.shapes.some((shape) => shape.cut)) {
    warnings.push(
      "Clipped primitives are sampled only on retained original surfaces; clipping-plane caps are not evaluated.",
    );
  }
  const inferredCadEntityIds = [
    ...new Set(
      snapshot.objects.flatMap(
        (object) => object.inferredComponentIds ?? [],
      ),
    ),
  ];
  if (inferredCadEntityIds.length > 0) {
    warnings.push(
      `Semantic continuation entities excluded from residual coverage: ${inferredCadEntityIds.join(", ")}. Validate them through continuity, relationships, and visual review.`,
    );
  }
  if (excludedCloudPoints > 0) {
    warnings.push(
      `${excludedCloudPoints} cloud points (${rounded(excludedFraction * 100)}%) are excluded by explicit noise masks; verify every exclusion and disclose it in the final report.`,
    );
  }
  if (focus) {
    warnings.push(
      "This is a focused local fit. Results apply only to the specified focus volume and object scope; geometry outside that scope was not evaluated.",
    );
    if ((cloud.outsideFocusPoints ?? 0) > 0) {
      warnings.push(
        `${cloud.outsideFocusPoints} cloud points outside the focus volume were intentionally ignored and were not classified as noise.`,
      );
    }
  }

  const result: FitEvaluationResult = {
    evaluationVersion: 2,
    evaluatedAt: new Date().toISOString(),
    modelRevision: snapshot.modelRevision,
    targetGeometrySignatures: focusedObjectGeometrySignatures(
      snapshot,
      focus?.objectIds ?? snapshot.objects.map(({ id }) => id),
    ),
    accepted: reasons.length === 0,
    tolerance: rounded(options.tolerance),
    toleranceSource:
      requestedOptions.tolerance === undefined ? "default" : "explicit",
    estimatedPointSpacing: rounded(spacing),
    cloudToCad,
    cadToCloud,
    scales,
    spatial: {
      cloudToCad: targetScale.cloudSpatial,
      cadToCloud: targetScale.cadSpatial,
    },
    distanceMethod: {
      cloudToCad: "hybrid-exact",
      cadToCloud: cloud.supportMesh ? "source-triangles" : "surface-sampled",
    },
    entities,
    worstRegions: worstRegions(
      cloud.points,
      cloudResiduals,
      options.tolerance,
      spacing,
      diagonal,
    ),
    reasons,
    warnings,
    focus: focus ? structuredClone(focus) : undefined,
    sampling: {
      cloudPoints: cloud.points.length,
      totalCloudPoints: cloud.totalPoints,
      activeCloudPoints,
      excludedCloudPoints,
      excludedFraction: rounded(excludedFraction),
      outsideFocusPoints: cloud.outsideFocusPoints,
      exclusionRegions: structuredClone(cloud.exclusionRegions ?? []),
      supportCloudPoints: cloud.supportMesh ? 0 : (cloud.supportPoints ?? cloud.points).length,
      supportMeshTriangles: cloud.supportMesh?.triangleCount,
      cadPoints: cad.samples.length,
      inferredCadEntityIds,
      strategy: cloud.samplingStrategy ?? "provided",
      occupiedCloudCells: cloud.occupiedCells ?? cloud.points.length,
      approximate,
    },
    options: {
      ...options,
      tolerance: rounded(options.tolerance),
    },
  };
  return {
    result,
    cloudResiduals,
    cloudSourceIndices: [...cloud.sourceIndices],
    cadSamples: cad.samples,
    cadResiduals,
  };
};
