import {
  Matrix4,
  Vector3,
  type BufferGeometry,
} from "three";
import type { SpatialVolume, Vec3 } from "../core/types";
import { pointInsideSpatialVolume } from "../geometry/spatialVolume";
import { pointRegionMaskHas } from "../geometry/pointRegionMask";

export interface IndexedMeshExtractionStatistics {
  sourceVertexCount: number;
  sourceFaceCount: number;
  eligibleVertexCount: number;
  vertexCount: number;
  faceCount: number;
  droppedFaceCount: number;
  droppedDegenerateFaceCount: number;
  boundaryEdgeCount: number;
  nonManifoldEdgeCount: number;
  edgeManifold: boolean;
}

export interface IndexedMeshExtraction {
  method: "source-topology";
  sourceFaceIds: number[];
  sourcePointIds: number[];
  vertices: Vec3[];
  faces: [number, number, number][];
  statistics: IndexedMeshExtractionStatistics;
  warnings: string[];
}

interface ExtractIndexedMeshOptions {
  volume: SpatialVolume;
  exclusionVolumes?: SpatialVolume[];
  matrixWorld?: Matrix4;
  faceMask?: Uint8Array;
  excludedFaceMask?: Uint8Array;
  pointMask?: Uint8Array;
  excludedPointMask?: Uint8Array;
}

const insideVolume = (
  point: Vector3,
  volume: SpatialVolume,
): boolean =>
  pointInsideSpatialVolume(point.toArray() as Vec3, volume);

const edgeCounts = (
  faces: ReadonlyArray<readonly [number, number, number]>,
): { boundaryEdgeCount: number; nonManifoldEdgeCount: number } => {
  const counts = new Map<string, number>();
  const add = (left: number, right: number): void => {
    const minimum = Math.min(left, right);
    const maximum = Math.max(left, right);
    const key = `${minimum}:${maximum}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const [a, b, c] of faces) {
    add(a, b);
    add(b, c);
    add(c, a);
  }
  let boundaryEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  for (const count of counts.values()) {
    if (count === 1) {
      boundaryEdgeCount += 1;
    } else if (count > 2) {
      nonManifoldEdgeCount += 1;
    }
  }
  return { boundaryEdgeCount, nonManifoldEdgeCount };
};

const hasArea = (
  left: Vec3,
  middle: Vec3,
  right: Vec3,
): boolean => {
  const ax = middle[0] - left[0];
  const ay = middle[1] - left[1];
  const az = middle[2] - left[2];
  const bx = right[0] - left[0];
  const by = right[1] - left[1];
  const bz = right[2] - left[2];
  const crossX = ay * bz - az * by;
  const crossY = az * bx - ax * bz;
  const crossZ = ax * by - ay * bx;
  return (
    crossX * crossX + crossY * crossY + crossZ * crossZ >
    1e-18
  );
};

export const extractIndexedMesh = (
  geometry: BufferGeometry,
  options: ExtractIndexedMeshOptions,
): IndexedMeshExtraction | undefined => {
  const positions = geometry.getAttribute("position");
  const index = geometry.getIndex();
  if (!positions || !index || index.count < 3) {
    return undefined;
  }
  if (index.count % 3 !== 0) {
    throw new Error("The loaded source mesh is not triangulated.");
  }

  const matrixWorld = options.matrixWorld ?? new Matrix4();
  const volume = options.volume;
  const exclusions = options.exclusionVolumes ?? [];
  const transformed = new Float64Array(positions.count * 3);
  const eligible = new Uint8Array(positions.count);
  const point = new Vector3();
  let eligibleVertexCount = 0;
  for (let sourceIndex = 0; sourceIndex < positions.count; sourceIndex += 1) {
    point.fromBufferAttribute(positions, sourceIndex);
    point.applyMatrix4(matrixWorld);
    transformed[sourceIndex * 3] = point.x;
    transformed[sourceIndex * 3 + 1] = point.y;
    transformed[sourceIndex * 3 + 2] = point.z;
    if (
      insideVolume(point, volume) &&
      (!options.pointMask || pointRegionMaskHas(options.pointMask, sourceIndex)) &&
      (!options.excludedPointMask || !pointRegionMaskHas(options.excludedPointMask, sourceIndex)) &&
      !exclusions.some((exclusion) =>
        insideVolume(point, exclusion),
      )
    ) {
      eligible[sourceIndex] = 1;
      eligibleVertexCount += 1;
    }
  }

  const sourceFaces: [number, number, number][] = [];
  const originalFaceIds: number[] = [];
  let droppedFaceCount = 0;
  for (let offset = 0; offset < index.count; offset += 3) {
    const a = index.getX(offset);
    const b = index.getX(offset + 1);
    const c = index.getX(offset + 2);
    if (
      !Number.isInteger(a) ||
      !Number.isInteger(b) ||
      !Number.isInteger(c) ||
      a < 0 ||
      b < 0 ||
      c < 0 ||
      a >= positions.count ||
      b >= positions.count ||
      c >= positions.count
    ) {
      throw new Error("The loaded source mesh contains an invalid face index.");
    }
    if (!eligible[a] || !eligible[b] || !eligible[c] ||
        (options.faceMask && !pointRegionMaskHas(options.faceMask, offset / 3)) ||
        (options.excludedFaceMask && pointRegionMaskHas(options.excludedFaceMask, offset / 3))) {
      droppedFaceCount += 1;
      continue;
    }
    sourceFaces.push([a, b, c]);
    originalFaceIds.push(offset / 3);
  }
  if (sourceFaces.length === 0) {
    throw new Error(
      "The selected region contains source mesh vertices but no complete source faces. Expand the region.",
    );
  }

  const vertices: Vec3[] = [];
  const remap = new Map<number, number>();
  const mappedVertex = (sourceIndex: number): number => {
    const existing = remap.get(sourceIndex);
    if (existing !== undefined) {
      return existing;
    }
    const mapped = vertices.length;
    vertices.push([
      transformed[sourceIndex * 3]!,
      transformed[sourceIndex * 3 + 1]!,
      transformed[sourceIndex * 3 + 2]!,
    ]);
    remap.set(sourceIndex, mapped);
    return mapped;
  };

  const faces: [number, number, number][] = [];
  let droppedDegenerateFaceCount = 0;
  const sourceFaceIds: number[] = [];
  for (const [sourceFaceIndex, [sourceA, sourceB, sourceC]] of sourceFaces.entries()) {
    const a = mappedVertex(sourceA);
    const b = mappedVertex(sourceB);
    const c = mappedVertex(sourceC);
    if (
      a === b ||
      b === c ||
      a === c ||
      !hasArea(vertices[a]!, vertices[b]!, vertices[c]!)
    ) {
      droppedDegenerateFaceCount += 1;
      continue;
    }
    faces.push([a, b, c]);
    sourceFaceIds.push(originalFaceIds[sourceFaceIndex]!);
  }
  if (faces.length === 0) {
    throw new Error("The selected source topology contains no usable faces.");
  }

  const { boundaryEdgeCount, nonManifoldEdgeCount } = edgeCounts(faces);
  const warnings = [
    "Source triangle connectivity was preserved without surface reconstruction or simplification.",
  ];
  if (droppedFaceCount > 0) {
    warnings.push(
      `${droppedFaceCount.toLocaleString()} source faces crossed the region or a confirmed noise exclusion and were omitted.`,
    );
  }
  if (droppedDegenerateFaceCount > 0) {
    warnings.push(
      `${droppedDegenerateFaceCount.toLocaleString()} degenerate source faces were omitted.`,
    );
  }
  if (boundaryEdgeCount > 0) {
    warnings.push(
      `The extracted mesh contains ${boundaryEdgeCount.toLocaleString()} open boundary edges.`,
    );
  }
  if (nonManifoldEdgeCount > 0) {
    warnings.push(
      `The extracted mesh contains ${nonManifoldEdgeCount.toLocaleString()} non-manifold edges.`,
    );
  }

  return {
    method: "source-topology",
    sourceFaceIds,
    sourcePointIds: [...remap.keys()],
    vertices,
    faces,
    statistics: {
      sourceVertexCount: positions.count,
      sourceFaceCount: index.count / 3,
      eligibleVertexCount,
      vertexCount: vertices.length,
      faceCount: faces.length,
      droppedFaceCount,
      droppedDegenerateFaceCount,
      boundaryEdgeCount,
      nonManifoldEdgeCount,
      edgeManifold: nonManifoldEdgeCount === 0,
    },
    warnings,
  };
};
