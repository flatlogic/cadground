import type {
  RegionBoundaryCrossingFace,
  SpatialVolume,
  Vec3,
} from "../core/types";
import {
  pointInsideSpatialVolume,
  pointToVolumeLocal,
  spatialVolumeHalfExtents,
} from "./spatialVolume";

export interface IdentifiedPoint {
  id: number;
  world: Vec3;
}

const FACE_DEFINITIONS = [
  { face: "-x", axis: 0, sign: -1 },
  { face: "+x", axis: 0, sign: 1 },
  { face: "-y", axis: 1, sign: -1 },
  { face: "+y", axis: 1, sign: 1 },
  { face: "-z", axis: 2, sign: -1 },
  { face: "+z", axis: 2, sign: 1 },
] as const;

const clamp = (
  value: number,
  minimum: number,
  maximum: number,
): number => Math.min(Math.max(value, minimum), maximum);

interface SlabPoint {
  id: number;
  tangential: [number, number];
  normalDistance: number;
}

interface CrossingCell {
  x: number;
  y: number;
  points: SlabPoint[];
}

const gridKey = (
  tangential: readonly [number, number],
  cellSize: number,
): string =>
  `${Math.floor(tangential[0] / cellSize)}:${Math.floor(
    tangential[1] / cellSize,
  )}`;

export const analyzeBoundaryCrossing = (
  points: readonly IdentifiedPoint[],
  volume: SpatialVolume,
  estimatedSpacing: number,
): RegionBoundaryCrossingFace[] => {
  const bandWidth = clamp(2 * estimatedSpacing, 0.01, 0.05);
  const cellSize = 2 * bandWidth;
  const extents = spatialVolumeHalfExtents(volume);
  const localPoints = points.map(({ id, world }) => ({
    id,
    local: pointToVolumeLocal(world, volume),
    inside: pointInsideSpatialVolume(world, volume),
  }));

  return FACE_DEFINITIONS.map(({ face, axis, sign }) => {
    const tangentialAxes = [0, 1, 2].filter(
      (candidate) => candidate !== axis,
    );
    const inside: SlabPoint[] = [];
    const outside: SlabPoint[] = [];
    for (const point of localPoints) {
      const signed = sign * point.local[axis]!;
      const boundary = extents[axis]!;
      const tangential: [number, number] = [
        point.local[tangentialAxes[0]!]!,
        point.local[tangentialAxes[1]!]!,
      ];
      if (
        Math.abs(tangential[0]) >
          extents[tangentialAxes[0]!]! + 1e-9 ||
        Math.abs(tangential[1]) >
          extents[tangentialAxes[1]!]! + 1e-9
      ) {
        continue;
      }
      if (
        point.inside &&
        signed >= boundary - bandWidth - 1e-9 &&
        signed <= boundary + 1e-9
      ) {
        inside.push({
          id: point.id,
          tangential,
          normalDistance: boundary - signed,
        });
      } else if (
        !point.inside &&
        signed > boundary &&
        signed <= boundary + bandWidth + 1e-9
      ) {
        outside.push({
          id: point.id,
          tangential,
          normalDistance: signed - boundary,
        });
      }
    }

    const insideGrid = new Map<string, SlabPoint[]>();
    for (const point of inside) {
      const key = gridKey(point.tangential, cellSize);
      const bucket = insideGrid.get(key) ?? [];
      bucket.push(point);
      insideGrid.set(key, bucket);
    }
    const matchedOutsideIds = new Set<number>();
    const matchedCells = new Map<string, CrossingCell>();
    for (const candidate of outside) {
      const baseX = Math.floor(candidate.tangential[0] / cellSize);
      const baseY = Math.floor(candidate.tangential[1] / cellSize);
      let matched = false;
      for (let xOffset = -1; xOffset <= 1 && !matched; xOffset += 1) {
        for (let yOffset = -1; yOffset <= 1 && !matched; yOffset += 1) {
          const bucket = insideGrid.get(
            `${baseX + xOffset}:${baseY + yOffset}`,
          );
          matched = Boolean(
            bucket?.some((insidePoint) => {
              const tangentialDistance = Math.hypot(
                candidate.tangential[0] -
                  insidePoint.tangential[0],
                candidate.tangential[1] -
                  insidePoint.tangential[1],
              );
              return (
                tangentialDistance <= bandWidth &&
                candidate.normalDistance +
                  insidePoint.normalDistance <=
                  2 * bandWidth + 1e-9
              );
            }),
          );
        }
      }
      if (matched) {
        matchedOutsideIds.add(candidate.id);
        const x = Math.floor(candidate.tangential[0] / cellSize);
        const y = Math.floor(candidate.tangential[1] / cellSize);
        const key = `${x}:${y}`;
        const cell = matchedCells.get(key) ?? {
          x,
          y,
          points: [],
        };
        cell.points.push(candidate);
        matchedCells.set(key, cell);
      }
    }
    const remainingCells = new Set(matchedCells.keys());
    const crossingClusters: NonNullable<
      RegionBoundaryCrossingFace["crossingClusters"]
    > = [];
    while (remainingCells.size > 0) {
      const firstKey = [...remainingCells].sort()[0]!;
      const queue = [firstKey];
      const clusterCells: CrossingCell[] = [];
      remainingCells.delete(firstKey);
      while (queue.length > 0) {
        const key = queue.shift()!;
        const cell = matchedCells.get(key)!;
        clusterCells.push(cell);
        for (let xOffset = -1; xOffset <= 1; xOffset += 1) {
          for (let yOffset = -1; yOffset <= 1; yOffset += 1) {
            if (xOffset === 0 && yOffset === 0) {
              continue;
            }
            const neighborKey = `${cell.x + xOffset}:${cell.y + yOffset}`;
            if (!remainingCells.has(neighborKey)) {
              continue;
            }
            remainingCells.delete(neighborKey);
            queue.push(neighborKey);
          }
        }
      }
      const clusterPoints = clusterCells.flatMap(({ points }) => points);
      if (clusterPoints.length < 10 || clusterCells.length < 3) {
        continue;
      }
      crossingClusters.push({
        id: "",
        crossingMatchCount: clusterPoints.length,
        crossingCellCount: clusterCells.length,
        outsidePointIds: clusterPoints
          .map(({ id }) => id)
          .sort((left, right) => left - right)
          .slice(0, 64),
        tangentialBounds: {
          min: [
            Math.min(...clusterPoints.map(({ tangential }) => tangential[0])),
            Math.min(...clusterPoints.map(({ tangential }) => tangential[1])),
          ],
          max: [
            Math.max(...clusterPoints.map(({ tangential }) => tangential[0])),
            Math.max(...clusterPoints.map(({ tangential }) => tangential[1])),
          ],
        },
      });
    }
    if (
      crossingClusters.length === 0 &&
      matchedOutsideIds.size >= 10 &&
      matchedCells.size >= 3
    ) {
      const clusterPoints = outside.filter(({ id }) =>
        matchedOutsideIds.has(id),
      );
      crossingClusters.push({
        id: "",
        crossingMatchCount: clusterPoints.length,
        crossingCellCount: matchedCells.size,
        outsidePointIds: clusterPoints
          .map(({ id }) => id)
          .sort((left, right) => left - right)
          .slice(0, 64),
        tangentialBounds: {
          min: [
            Math.min(...clusterPoints.map(({ tangential }) => tangential[0])),
            Math.min(...clusterPoints.map(({ tangential }) => tangential[1])),
          ],
          max: [
            Math.max(...clusterPoints.map(({ tangential }) => tangential[0])),
            Math.max(...clusterPoints.map(({ tangential }) => tangential[1])),
          ],
        },
      });
    }
    crossingClusters.sort((left, right) => {
      const xDifference =
        left.tangentialBounds.min[0] - right.tangentialBounds.min[0];
      if (Math.abs(xDifference) > 1e-12) {
        return xDifference;
      }
      return left.tangentialBounds.min[1] - right.tangentialBounds.min[1];
    });
    crossingClusters.forEach((cluster, index) => {
      cluster.id = `cluster-${index + 1}`;
    });
    return {
      face,
      insidePointCount: inside.length,
      outsidePointCount: outside.length,
      crossingMatchCount: matchedOutsideIds.size,
      crossingCellCount: matchedCells.size,
      bandWidth,
      likelyClipped: crossingClusters.length > 0,
      crossingClusters,
    };
  });
};
