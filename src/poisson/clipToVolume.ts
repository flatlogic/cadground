import type { SpatialVolume, Vec3 } from "../core/types";
import { pointInsideSpatialVolume } from "../geometry/spatialVolume";
import type { PoissonReconstructionResult } from "./types";

const edgeStatistics = (
  faces: ReadonlyArray<readonly [number, number, number]>,
): { boundaryEdgeCount: number; nonManifoldEdgeCount: number } => {
  const counts = new Map<string, number>();
  for (const face of faces) {
    for (const [left, right] of [
      [face[0], face[1]],
      [face[1], face[2]],
      [face[2], face[0]],
    ] as Array<[number, number]>) {
      const key =
        left < right ? `${left}:${right}` : `${right}:${left}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return {
    boundaryEdgeCount: [...counts.values()].filter(
      (count) => count === 1,
    ).length,
    nonManifoldEdgeCount: [...counts.values()].filter(
      (count) => count > 2,
    ).length,
  };
};

const boundsFor = (
  vertices: readonly Vec3[],
): { min: Vec3; max: Vec3 } => {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const vertex of vertices) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, vertex[axis]!);
      max[axis] = Math.max(max[axis]!, vertex[axis]!);
    }
  }
  return { min, max };
};

export const clipPoissonToVolume = (
  result: PoissonReconstructionResult,
  volume?: SpatialVolume,
): PoissonReconstructionResult => {
  if (!volume || result.vertices.length === 0) {
    return structuredClone(result);
  }
  const eligible = result.vertices.map((vertex) =>
    pointInsideSpatialVolume(vertex, volume, 1e-7),
  );
  const escapedVertexCount = eligible.filter(
    (inside) => !inside,
  ).length;
  if (escapedVertexCount === 0) {
    return structuredClone(result);
  }
  const retainedFaces = result.faces.filter(
    ([a, b, c]) => eligible[a] && eligible[b] && eligible[c],
  );
  if (retainedFaces.length === 0) {
    throw new Error(
      "Poisson output lies outside the exact reconstruction volume; expand or correct the region.",
    );
  }
  const remap = new Map<number, number>();
  const vertices: Vec3[] = [];
  const mapped = (sourceIndex: number): number => {
    const existing = remap.get(sourceIndex);
    if (existing !== undefined) {
      return existing;
    }
    const next = vertices.length;
    vertices.push([...result.vertices[sourceIndex]!] as Vec3);
    remap.set(sourceIndex, next);
    return next;
  };
  const faces = retainedFaces.map(
    ([a, b, c]): [number, number, number] => [
      mapped(a),
      mapped(b),
      mapped(c),
    ],
  );
  const escapedFraction =
    escapedVertexCount / result.vertices.length;
  const edges = edgeStatistics(faces);
  const severe = escapedFraction > 0.05;
  const clipped = structuredClone(result);
  clipped.vertices = vertices;
  clipped.faces = faces;
  clipped.statistics.vertexCount = vertices.length;
  clipped.statistics.faceCount = faces.length;
  clipped.statistics.boundaryEdgeCount = edges.boundaryEdgeCount;
  clipped.statistics.nonManifoldEdgeCount =
    edges.nonManifoldEdgeCount;
  clipped.statistics.edgeManifold =
    edges.nonManifoldEdgeCount === 0;
  clipped.supportReport.outputBounds = boundsFor(vertices);
  clipped.supportReport.bounds.rawEscapedVertexFraction = Math.max(
    clipped.supportReport.bounds.rawEscapedVertexFraction,
    escapedFraction,
  );
  clipped.supportReport.bounds.outputEscapedVertexFraction = 0;
  clipped.supportReport.cleanup.afterBoundsFaceCount = faces.length;
  clipped.supportReport.cleanup.retainedFaceFraction =
    faces.length / Math.max(result.statistics.rawFaceCount, 1);
  clipped.supportReport.reasons.push(
    `${escapedVertexCount} Poisson vertices outside the exact ${volume.kind.toUpperCase()} scope were removed.`,
  );
  clipped.warnings.push(
    `Exact region clipping removed ${(escapedFraction * 100).toFixed(2)}% of Poisson vertices.`,
  );
  if (severe) {
    clipped.supportReport.accepted = false;
    clipped.supportReport.decision = "retry";
    clipped.supportReport.confidence = Math.min(
      clipped.supportReport.confidence,
      0.49,
    );
    clipped.supportReport.reasons.push(
      "More than 5% of Poisson vertices escaped the requested volume.",
    );
  }
  return clipped;
};
