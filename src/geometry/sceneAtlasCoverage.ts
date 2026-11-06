import { readFile } from "node:fs/promises";
import type { SceneAtlasSummary } from "../bridge/protocol";
import type { Vec3 } from "../core/types";

const SCENE_POINT_RECORD_BYTES = 19;
const VISIBLE_POINT_RECORD_BYTES = 47;
const MINIMUM_SCENE_ATLAS_COVERAGE = 0.95;

interface BinaryPly {
  data: Buffer;
  dataOffset: number;
  count: number;
  recordBytes: number;
  path: string;
}

export interface SceneAtlasPatchObservation {
  pictureId: string;
  visiblePointIds: number[];
  viewDirection: Vec3;
}

export interface SceneAtlasPatch {
  id: string;
  pointIds: number[];
  observations: SceneAtlasPatchObservation[];
}

export interface SceneAtlasState {
  version: 1;
  key: string;
  scenePointAssetId: string;
  scenePointCount: number;
  pictureIds: string[];
  patches: SceneAtlasPatch[];
  contactSheetPath?: string;
  updatedAt: string;
}

const parseBinaryPly = async (
  path: string,
  recordBytes: number,
): Promise<BinaryPly> => {
  const data = await readFile(path);
  const marker = Buffer.from("end_header\n", "ascii");
  const markerOffset = data.indexOf(marker);
  if (markerOffset < 0) {
    throw new Error(`Point PLY has no complete header: ${path}`);
  }
  const dataOffset = markerOffset + marker.length;
  const header = data.subarray(0, dataOffset).toString("ascii");
  if (!header.includes("format binary_little_endian 1.0")) {
    throw new Error(`Point PLY is not binary little endian: ${path}`);
  }
  const match = /^element vertex (\d+)$/m.exec(header);
  if (!match?.[1]) {
    throw new Error(`Point PLY has no vertex count: ${path}`);
  }
  const count = Number(match[1]);
  const expectedBytes = dataOffset + count * recordBytes;
  if (data.length !== expectedBytes) {
    throw new Error(
      `Point PLY ${path} has ${data.length} bytes; expected ${expectedBytes}.`,
    );
  }
  return { data, dataOffset, count, recordBytes, path };
};

const pointAt = (ply: BinaryPly, index: number): Vec3 => {
  const offset = ply.dataOffset + index * ply.recordBytes;
  const point: Vec3 = [
    ply.data.readFloatLE(offset),
    ply.data.readFloatLE(offset + 4),
    ply.data.readFloatLE(offset + 8),
  ];
  if (point.some((coordinate) => !Number.isFinite(coordinate))) {
    throw new Error(`Point PLY contains a non-finite coordinate: ${ply.path}`);
  }
  return point;
};

const pointIdAt = (ply: BinaryPly, index: number): number => {
  const offset = ply.dataOffset + index * ply.recordBytes;
  const idOffset = ply.recordBytes === SCENE_POINT_RECORD_BYTES ? 12 : 40;
  return ply.data.readUInt32LE(offset + idOffset);
};

const normalized = (value: Vec3): Vec3 => {
  const magnitude = Math.hypot(...value);
  if (!Number.isFinite(magnitude) || magnitude <= 1e-12) {
    throw new Error("Scene-atlas view direction must be non-zero.");
  }
  return value.map((coordinate) => coordinate / magnitude) as Vec3;
};

const neighboringKeys = (key: string): string[] => {
  const coordinates = key.split(":").map(Number);
  const result: string[] = [];
  for (let x = -1; x <= 1; x += 1) {
    for (let y = -1; y <= 1; y += 1) {
      for (let z = -1; z <= 1; z += 1) {
        if (x === 0 && y === 0 && z === 0) {
          continue;
        }
        result.push(
          `${coordinates[0]! + x}:${coordinates[1]! + y}:${coordinates[2]! + z}`,
        );
      }
    }
  }
  return result;
};

export const createSceneAtlas = async (
  key: string,
  scenePointAssetId: string,
  scenePointsPath: string,
  timestamp = new Date().toISOString(),
): Promise<SceneAtlasState> => {
  const ply = await parseBinaryPly(scenePointsPath, SCENE_POINT_RECORD_BYTES);
  if (ply.count === 0) {
    throw new Error("Cannot build a scene atlas for an empty point cloud.");
  }
  const minimum: Vec3 = [Infinity, Infinity, Infinity];
  const maximum: Vec3 = [-Infinity, -Infinity, -Infinity];
  const points: Array<{ id: number; point: Vec3 }> = [];
  for (let index = 0; index < ply.count; index += 1) {
    const point = pointAt(ply, index);
    const id = pointIdAt(ply, index);
    points.push({ id, point });
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis]!, point[axis]!);
      maximum[axis] = Math.max(maximum[axis]!, point[axis]!);
    }
  }
  const longestExtent = Math.max(
    maximum[0] - minimum[0],
    maximum[1] - minimum[1],
    maximum[2] - minimum[2],
    1e-6,
  );
  const resolution = Math.min(
    96,
    Math.max(24, Math.round(Math.cbrt(ply.count) / 2)),
  );
  const cellSize = longestExtent / resolution;
  const cells = new Map<string, number[]>();
  for (const { id, point } of points) {
    const coordinates = point.map((coordinate, axis) =>
      Math.floor((coordinate - minimum[axis]!) / cellSize),
    );
    const cellKey = coordinates.join(":");
    const ids = cells.get(cellKey) ?? [];
    ids.push(id);
    cells.set(cellKey, ids);
  }

  const minimumComponentPoints = Math.max(
    24,
    Math.floor(ply.count * 0.00002),
  );
  const significantCells = new Set<string>();
  const remaining = new Set(cells.keys());
  while (remaining.size > 0) {
    const first = remaining.values().next().value as string;
    remaining.delete(first);
    const component: string[] = [];
    const queue = [first];
    let pointCount = 0;
    while (queue.length > 0) {
      const current = queue.pop()!;
      component.push(current);
      pointCount += cells.get(current)!.length;
      for (const neighbor of neighboringKeys(current)) {
        if (!remaining.delete(neighbor)) {
          continue;
        }
        queue.push(neighbor);
      }
    }
    if (pointCount >= minimumComponentPoints) {
      for (const cell of component) {
        significantCells.add(cell);
      }
    }
  }
  if (significantCells.size === 0) {
    throw new Error(
      "Scene-atlas noise filtering removed every point-cloud patch.",
    );
  }
  const patches = [...significantCells]
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    .map((cellKey): SceneAtlasPatch => ({
      id: `patch-${cellKey}`,
      pointIds: [...cells.get(cellKey)!].sort((left, right) => left - right),
      observations: [],
    }));
  return {
    version: 1,
    key,
    scenePointAssetId,
    scenePointCount: ply.count,
    pictureIds: [],
    patches,
    updatedAt: timestamp,
  };
};

export const observeSceneAtlas = async (
  atlas: SceneAtlasState,
  pictureId: string,
  visiblePointsPath: string,
  viewDirection: Vec3,
  timestamp = new Date().toISOString(),
): Promise<SceneAtlasState> => {
  if (atlas.pictureIds.includes(pictureId)) {
    return structuredClone(atlas);
  }
  const visible = await parseBinaryPly(
    visiblePointsPath,
    VISIBLE_POINT_RECORD_BYTES,
  );
  const visibleIds = new Set<number>();
  for (let index = 0; index < visible.count; index += 1) {
    visibleIds.add(pointIdAt(visible, index));
  }
  const direction = normalized(viewDirection);
  const patches = atlas.patches.map((patch) => {
    const observed = patch.pointIds.filter((pointId) => visibleIds.has(pointId));
    if (observed.length === 0) {
      return structuredClone(patch);
    }
    return {
      ...structuredClone(patch),
      observations: [
        ...patch.observations,
        {
          pictureId,
          visiblePointIds: observed,
          viewDirection: [...direction] as Vec3,
        },
      ],
    };
  });
  return {
    ...structuredClone(atlas),
    pictureIds: [...atlas.pictureIds, pictureId],
    patches,
    updatedAt: timestamp,
  };
};

export const sceneAtlasSummary = (
  atlas?: SceneAtlasState,
): SceneAtlasSummary => {
  if (!atlas) {
    return {
      key: "none",
      status: "empty",
      pictureIds: [],
      significantPatchCount: 0,
      coveredPatchCount: 0,
      uncoveredPatchIds: [],
      coverageFraction: 0,
      updatedAt: new Date(0).toISOString(),
    };
  }
  const patchIsCovered = (patch: SceneAtlasPatch): boolean => {
    const observedPointIds = new Set(
      patch.observations.flatMap(({ visiblePointIds }) => visiblePointIds),
    );
    const requiredPointCount = Math.min(
      patch.pointIds.length,
      Math.max(1, Math.ceil(patch.pointIds.length * 0.15)),
    );
    return observedPointIds.size >= requiredPointCount;
  };
  const coveredPatchCount = atlas.patches.filter(patchIsCovered).length;
  const uncoveredPatchIds = atlas.patches
    .filter((patch) => !patchIsCovered(patch))
    .map(({ id }) => id);
  const coverageFraction =
    atlas.patches.length === 0
      ? 0
      : coveredPatchCount / atlas.patches.length;
  return {
    key: atlas.key,
    status:
      atlas.patches.length > 0 &&
      coverageFraction >= MINIMUM_SCENE_ATLAS_COVERAGE
        ? "complete"
        : "in-progress",
    pictureIds: [...atlas.pictureIds],
    significantPatchCount: atlas.patches.length,
    coveredPatchCount,
    uncoveredPatchIds,
    coverageFraction,
    contactSheetPath: atlas.contactSheetPath,
    updatedAt: atlas.updatedAt,
  };
};

export const sceneAtlasViewDirectionCount = (
  patch: SceneAtlasPatch,
  minimumSeparationDegrees = 35,
): number => {
  const accepted: Vec3[] = [];
  const cosineLimit = Math.cos(minimumSeparationDegrees * Math.PI / 180);
  for (const observation of patch.observations) {
    const direction = normalized(observation.viewDirection);
    if (
      accepted.every(
        (existing) =>
          existing[0] * direction[0] +
            existing[1] * direction[1] +
            existing[2] * direction[2] <
          cosineLimit,
      )
    ) {
      accepted.push(direction);
    }
  }
  return accepted.length;
};
