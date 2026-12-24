import { BufferAttribute, BufferGeometry, Group, Matrix4, Mesh, Vector3 } from "three";
import type { CadgroundSnapshot, FitEvaluationOptions, FitFocusScope, Vec3 } from "../core/types";
import { decodePointRegionMask, pointRegionMaskHas } from "../geometry/pointRegionMask";
import { regionElements, regionVolumeExclusions } from "../geometry/regionMembership";
import { pointInsideSpatialVolume } from "../geometry/spatialVolume";
import type { FitAnalysis, PointCloudSample, prepareFitModel, scanSupport } from "./evaluateFit";
import { sourceMeshSupport } from "./sourceMeshSupport";

// Negative values only encode display states. All measurements are unsigned metres.
export const UNMEASURED = -1;
export const EXCLUDED = -2;
export const SUPPORT_LIMIT = 4;
export const mm = (metres: number) => Number((metres * 1000).toFixed(3)).toLocaleString("en-US");

export interface ScanGeometry {
  positions: Float32Array;
  matrix: number[];
  indices?: Uint32Array | Uint16Array;
}

export interface FitSource {
  cloud?: ScanGeometry;
  meshes?: ScanGeometry[];
  excludedPoints?: Uint8Array;
  focusedPoints?: Uint8Array;
  excludedFaces?: Uint8Array;
  focusedFaces?: Uint8Array;
}

export interface ModelSurface extends ScanGeometry {
  id: string;
  faceIds?: number[];
  depth: number;
}

export interface SurfaceDistances {
  positions: Float32Array;
  distances: Float32Array;
  faceIds?: number[];
}

export type FitRequest =
  | { kind: "model"; surface: ModelSurface; key: string }
  | { kind: "start"; requireModel: boolean; snapshot: CadgroundSnapshot; options: FitEvaluationOptions; focus?: FitFocusScope; source: FitSource }
  | { kind: "sample"; cloud: PointCloudSample }
  | { kind: "points"; positions: Float32Array; start: number };

export type FitReply =
  | { kind: "sample" }
  | { kind: "model"; surface: SurfaceDistances; key: string }
  | { kind: "analysis"; analysis: FitAnalysis }
  | { kind: "points"; distances: Float32Array; entities: Uint32Array }
  | { kind: "error"; message: string };

export function pointScope(snapshot: CadgroundSnapshot, source: FitSource, focus?: FitFocusScope) {
  const exclusions = regionVolumeExclusions(snapshot.regions);
  return (point: Vec3, id: number) => {
    if ((source.excludedPoints && pointRegionMaskHas(source.excludedPoints, id)) ||
        exclusions.some(region => pointInsideSpatialVolume(point, region.volume))) {
      return EXCLUDED;
    }
    if ((focus && !pointInsideSpatialVolume(point, focus.volume)) ||
        (source.focusedPoints && !pointRegionMaskHas(source.focusedPoints, id))) {
      return UNMEASURED;
    }
    return 0;
  };
}

export function measureScan(
  positions: Float32Array,
  start: number,
  model: ReturnType<typeof prepareFitModel>,
  scope: ReturnType<typeof pointScope>,
  entityIndices: Map<string, number>,
) {
  const distances = new Float32Array(positions.length / 3);
  const entities = new Uint32Array(distances.length);
  const point: Vec3 = [0, 0, 0];
  for (let i = 0; i < distances.length; i++) {
    point[0] = positions[i * 3]!;
    point[1] = positions[i * 3 + 1]!;
    point[2] = positions[i * 3 + 2]!;
    const state = scope(point, start + i);
    if (state < 0) {
      distances[i] = state;
      continue;
    }
    const match = model.cadDistanceIndex.nearest(point, true);
    if (match) {
      distances[i] = Math.sqrt(match.distanceSquared);
      entities[i] = entityIndices.get(match.entityId)!;
    } else {
      distances[i] = UNMEASURED;
    }
  }
  return { distances, entities };
}

export function sampleResidentCloud(
  source: FitSource,
  model: ReturnType<typeof prepareFitModel>,
  scope: ReturnType<typeof pointScope>,
): PointCloudSample {
  const { snapshot, focus, options } = model;
  const exclusions = snapshot.regions.filter(region => region.mode === "exclude");
  const { positions, matrix } = source.cloud!;
  const transform = new Matrix4().fromArray(matrix);
  const residentPointCount = positions.length / 3;
  const limit = options.cloudSampleLimit;
  let supportMesh: ReturnType<typeof sourceMeshSupport> | undefined;
  if (source.meshes) {
    const group = new Group();
    for (const part of source.meshes) {
      const geometry = new BufferGeometry();
      geometry.setAttribute("position", new BufferAttribute(part.positions, 3));
      if (part.indices) {
        geometry.setIndex(new BufferAttribute(part.indices, 1));
      }
      const mesh = new Mesh(geometry);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.fromArray(part.matrix);
      group.add(mesh);
    }
    supportMesh = sourceMeshSupport(group, focus?.volume,
      regionVolumeExclusions(exclusions).map(region => region.volume),
      id => (!source.excludedFaces || !pointRegionMaskHas(source.excludedFaces, id)) &&
        (!source.focusedFaces || pointRegionMaskHas(source.focusedFaces, id)));
  }
  const activePoints = new Uint32Array(residentPointCount);
  let activeCount = 0;
  const minimum = new Vector3(Infinity, Infinity, Infinity);
  const maximum = new Vector3(-Infinity, -Infinity, -Infinity);
  let excludedPoints = 0;
  let outsideFocusPoints = 0;
  const point = new Vector3();
  for (let id = 0; id < residentPointCount; id++) {
    point.fromArray(positions, id * 3).applyMatrix4(transform);
    const state = scope(point.toArray(), id);
    if (state === EXCLUDED) {
      excludedPoints++;
    } else if (state === UNMEASURED) {
      outsideFocusPoints++;
    } else {
      activePoints[activeCount++] = id;
      minimum.min(point);
      maximum.max(point);
    }
  }
  if (activeCount === 0) {
    throw new Error(
      focus
        ? "The drone focus contains no active cloud points."
        : "Point exclusions remove the entire cloud; restore at least one region before evaluating fit.",
    );
  }

  const sampleCount = Math.min(
    activeCount,
    Math.max(1, Math.floor(limit)),
  );
  const supportCount = Math.min(
    activeCount,
    Math.max(sampleCount, 100_000),
  );
  const span = maximum.clone().sub(minimum);
  const longestSpan = Math.max(span.x, span.y, span.z, 1e-12);
  const gridResolution = 32;
  const cellsPerAxis = [
    Math.max(1, Math.round(gridResolution * span.x / longestSpan)),
    Math.max(1, Math.round(gridResolution * span.y / longestSpan)),
    Math.max(1, Math.round(gridResolution * span.z / longestSpan)),
  ] as const;
  const cellKey = (candidate: Vector3): number => {
    const coordinates = [candidate.x, candidate.y, candidate.z];
    const minima = [minimum.x, minimum.y, minimum.z];
    const spans = [span.x, span.y, span.z];
    const indices = coordinates.map((coordinate, axis) =>
      spans[axis]! <= 1e-12
        ? 0
        : Math.min(
            cellsPerAxis[axis]! - 1,
            Math.floor(
              ((coordinate - minima[axis]!) / spans[axis]!) *
                cellsPerAxis[axis]!,
            ),
          ),
    );
    return (
      indices[0]! +
      indices[1]! * gridResolution +
      indices[2]! * gridResolution * gridResolution
    );
  };
  interface SamplingCell {
    key: number;
    count: number;
    quota: number;
    seen: number;
    taken: number;
  }
  const cells = new Map<number, SamplingCell>();
  for (const id of activePoints.subarray(0, activeCount)) {
    point.fromArray(positions, id * 3).applyMatrix4(transform);
    const key = cellKey(point);
    const cell = cells.get(key) ?? {
      key,
      count: 0,
      quota: 0,
      seen: 0,
      taken: 0,
    };
    cell.count += 1;
    cells.set(key, cell);
  }
  let remaining = sampleCount;
  let eligible = [...cells.values()].sort(
    (left, right) => left.key - right.key,
  );
  while (remaining > 0 && eligible.length > 0) {
    const share = Math.max(1, Math.floor(remaining / eligible.length));
    const next: SamplingCell[] = [];
    for (const cell of eligible) {
      if (remaining === 0) {
        break;
      }
      const available = cell.count - cell.quota;
      const allocation = Math.min(share, available, remaining);
      cell.quota += allocation;
      remaining -= allocation;
      if (cell.quota < cell.count) {
        next.push(cell);
      }
    }
    eligible = next;
  }
  const points: Vec3[] = [];
  const supportPoints: Vec3[] = [];
  const sourceIndices: number[] = [];
  let activeOffset = 0;
  for (const id of activePoints.subarray(0, activeCount)) {
    point.fromArray(positions, id * 3).applyMatrix4(transform);
    activeOffset += 1;
    const expectedSupportPoints = Math.floor(
      activeOffset * supportCount / activeCount,
    );
    if (expectedSupportPoints > supportPoints.length) {
      supportPoints.push(point.toArray() as Vec3);
    }
    const cell = cells.get(cellKey(point))!;
    cell.seen += 1;
    const expectedTaken = Math.floor(
      cell.seen * cell.quota / cell.count,
    );
    if (expectedTaken <= cell.taken) {
      continue;
    }
    cell.taken += 1;
    points.push(point.toArray() as Vec3);
    sourceIndices.push(id);
  }
  return {
    points,
    supportPoints,
    supportMesh,
    sourceIndices,
    totalPoints: residentPointCount,
    samplingStrategy: "voxel-balanced",
    occupiedCells: cells.size,
    activePoints: activeCount,
    excludedPoints,
    outsideFocusPoints: focus ? outsideFocusPoints : undefined,
    exclusionRegions: exclusions.map((region) => ({
      id: region.id,
      pointCount: region.sourcePointCount,
      reason: region.reason ?? "No reason recorded",
    })),
  };
}

// Subdivide long triangles on the display copy only. A coarse face can have
// support at its corners and still cover an opening in the scan.
export function measureSurface(
  surface: ModelSurface,
  model: ReturnType<typeof prepareFitModel>,
  support: ReturnType<typeof scanSupport>,
): SurfaceDistances {
  const { snapshot, focus } = model;
  const { id, positions, indices, depth } = surface;
  const masks = snapshot.regions.filter(region => region.mode === "exclude")
    .flatMap(region => regionElements(region.membership));
  const excluded = masks.some(mask => mask.kind === "components" && mask.ids.includes(id)) ||
    snapshot.objects.some(object => object.inferredComponentIds?.includes(id));
  const faceMasks = masks.flatMap(mask => mask.kind === "mesh-face-mask" && mask.meshId === id
    ? [decodePointRegionMask(mask.data, mask.faceCount)] : []);
  const measured = model.cad.entities.some(entity => entity.id === id);
  const matrix = new Matrix4().fromArray(surface.matrix);
  const vertices: number[] = [];
  const distances: number[] = [];
  const faceIds = surface.faceIds ? [] as number[] : undefined;
  const vertex = (i: number) => new Vector3().fromArray(positions, (indices?.[i] ?? i) * 3);
  const threshold = Math.max(model.options.tolerance, 0.001) ** 2;
  const distance = (point: Vector3): number => {
    const world = point.clone().applyMatrix4(matrix).toArray();
    const nearest = support.nearest(world);
    return nearest ? Math.sqrt(nearest.distanceSquared) : UNMEASURED;
  };

  function triangle(a: Vector3, b: Vector3, c: Vector3, level: number, face: number, skip: boolean) {
    if (!skip && measured && level > 0) {
      const ab = a.distanceToSquared(b);
      const bc = b.distanceToSquared(c);
      const ca = c.distanceToSquared(a);
      const longest = Math.max(ab, bc, ca);
      if (longest > threshold) {
        if (longest === bc) {
          [a, b, c] = [b, c, a];
        } else if (longest === ca) {
          [a, b, c] = [c, a, b];
        }
        const middle = a.clone().lerp(b, 0.5);
        triangle(a, middle, c, level - 1, face, skip);
        triangle(middle, b, c, level - 1, face, skip);
        return;
      }
    }
    vertices.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    faceIds?.push(face);
    const outside = focus && !pointInsideSpatialVolume(
      a.clone().add(b).add(c).multiplyScalar(1 / 3).applyMatrix4(matrix).toArray(), focus.volume);
    if (skip || !measured || outside) {
      const state = skip ? EXCLUDED : UNMEASURED;
      distances.push(state, state, state);
    } else {
      distances.push(distance(a), distance(b), distance(c));
    }
  }

  const count = indices?.length ?? positions.length / 3;
  for (let i = 0; i < count; i += 3) {
    const face = surface.faceIds?.[i / 3] ?? i / 3;
    const skip = excluded || faceMasks.some(mask => pointRegionMaskHas(mask, face));
    triangle(vertex(i), vertex(i + 1), vertex(i + 2), depth, face, skip);
  }
  return { positions: new Float32Array(vertices), distances: new Float32Array(distances), faceIds };
}
