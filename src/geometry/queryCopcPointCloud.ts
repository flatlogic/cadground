import { open, stat, unlink } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  Bounds,
  Copc,
  type Getter,
  type Hierarchy,
} from "copc";
import type { SpatialVolume, Vec3 } from "../core/types";
import { BinaryPlyWriter } from "../conversion/BinaryPlyWriter";
import {
  pointInsideSpatialVolume,
  spatialVolumeBounds,
} from "./spatialVolume";

interface CopcNodeRecord {
  key: string;
  pointIdStart: number;
  pointIdEnd: number;
  node: Hierarchy.Node;
  sceneBounds: [number, number, number, number, number, number];
}

export interface CopcPointQuery {
  volume?: SpatialVolume;
  exclusions?: SpatialVolume[];
  pointIds?: number[];
}

export interface CopcPointQueryResult {
  path: string;
  pointCount: number;
  sourcePointCount: number;
  bytes: number;
}

export interface CopcPointSampleResult {
  points: Vec3[];
  sourcePointIds: number[];
  supportPoints: Vec3[];
  sourcePointCount: number;
  insideScopePointCount: number;
  eligiblePointCount: number;
  excludedPointCount: number;
}

interface CopcWalkResult {
  sourcePointCount: number;
  insideScopePointCount: number;
  eligiblePointCount: number;
  excludedPointCount: number;
}

const parseKey = (key: string): [number, number, number, number] => {
  const values = key.split("-").map(Number);
  if (
    values.length !== 4 ||
    values.some((value) => !Number.isInteger(value) || value < 0)
  ) {
    throw new Error(`Invalid COPC hierarchy key: ${key}`);
  }
  return values as [number, number, number, number];
};

const compareKeys = (left: string, right: string): number => {
  const a = parseKey(left);
  const b = parseKey(right);
  for (let index = 0; index < 4; index += 1) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

const loadHierarchy = async (
  getter: Getter,
  root: Hierarchy.Page,
): Promise<Hierarchy.Node.Map> => {
  const nodes: Hierarchy.Node.Map = {};
  const pages = [root];
  const visited = new Set<string>();
  while (pages.length > 0) {
    const page = pages.shift()!;
    const id = `${page.pageOffset}:${page.pageLength}`;
    if (visited.has(id)) {
      continue;
    }
    visited.add(id);
    const subtree = await Copc.loadHierarchyPage(getter, page);
    Object.assign(nodes, subtree.nodes);
    for (const child of Object.values(subtree.pages)) {
      if (child) {
        pages.push(child);
      }
    }
  }
  return nodes;
};

const intersects = (
  left: readonly number[],
  right: { min: Vec3; max: Vec3 },
): boolean =>
  left[0]! <= right.max[0] &&
  left[3]! >= right.min[0] &&
  left[1]! <= right.max[1] &&
  left[4]! >= right.min[1] &&
  left[2]! <= right.max[2] &&
  left[5]! >= right.min[2];

const colorByte = (value: number): number =>
  Math.round(Math.min(255, Math.max(0, value > 255 ? value / 257 : value)));

const hasPointIdInRange = (
  sortedPointIds: readonly number[],
  start: number,
  end: number,
): boolean => {
  let low = 0;
  let high = sortedPointIds.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sortedPointIds[middle]! < start) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low < sortedPointIds.length && sortedPointIds[low]! < end;
};

const walkCopcPointCloud = async (
  sourcePath: string,
  sourceOrigin: Vec3,
  query: CopcPointQuery,
  visit: (
    pointId: number,
    scenePoint: Vec3,
    color: [number, number, number],
  ) => void,
  includeColors = true,
  signal?: AbortSignal,
): Promise<CopcWalkResult> => {
  const handle = await open(sourcePath, "r");
  const getter: Getter = async (begin, end) => {
    const bytes = new Uint8Array(end - begin);
    const result = await handle.read(bytes, 0, bytes.length, begin);
    if (result.bytesRead !== bytes.length) {
      throw new Error(
        `COPC range ${begin}-${end - 1} returned ${result.bytesRead} bytes; expected ${bytes.length}.`,
      );
    }
    return bytes;
  };
  try {
    const document = await Copc.create(getter);
    const hierarchy = await loadHierarchy(
      getter,
      document.info.rootHierarchyPage,
    );
    const nodeEntries = Object.entries(hierarchy)
      .filter(
        (entry): entry is [string, Hierarchy.Node] =>
          entry[1] !== undefined && entry[1].pointCount > 0,
      )
      .sort(([left], [right]) => compareKeys(left, right));
    let pointIdStart = 0;
    const records: CopcNodeRecord[] = nodeEntries.map(([key, node]) => {
      const sourceBounds = Bounds.stepTo(document.info.cube, parseKey(key));
      const pointIdEnd = pointIdStart + node.pointCount;
      const record: CopcNodeRecord = {
        key,
        pointIdStart,
        pointIdEnd,
        node,
        sceneBounds: [
          sourceBounds[0] - sourceOrigin[0],
          sourceBounds[1] - sourceOrigin[1],
          sourceBounds[2] - sourceOrigin[2],
          sourceBounds[3] - sourceOrigin[0],
          sourceBounds[4] - sourceOrigin[1],
          sourceBounds[5] - sourceOrigin[2],
        ],
      };
      pointIdStart = pointIdEnd;
      return record;
    });
    if (pointIdStart !== document.header.pointCount) {
      throw new Error(
        `COPC hierarchy contains ${pointIdStart.toLocaleString()} points; the header records ${document.header.pointCount.toLocaleString()}.`,
      );
    }
    const selectedPointIds = query.pointIds
      ? new Set(query.pointIds)
      : undefined;
    const sortedPointIds = selectedPointIds
      ? [...selectedPointIds].sort((left, right) => left - right)
      : undefined;
    if (selectedPointIds) {
      for (const pointId of selectedPointIds) {
        if (
          !Number.isInteger(pointId) ||
          pointId < 0 ||
          pointId >= document.header.pointCount
        ) {
          throw new Error(`Point ID ${pointId} exceeds the COPC source.`);
        }
      }
    }
    const queryBounds = query.volume
      ? spatialVolumeBounds(query.volume)
      : undefined;
    let insideScopePointCount = 0;
    let eligiblePointCount = 0;
    let excludedPointCount = 0;
    const noColor: Vec3 = [0, 0, 0];
    for (const record of records) {
      signal?.throwIfAborted();
      if (queryBounds && !intersects(record.sceneBounds, queryBounds)) {
        continue;
      }
      if (
        sortedPointIds &&
        !hasPointIdInRange(
          sortedPointIds,
          record.pointIdStart,
          record.pointIdEnd,
        )
      ) {
        continue;
      }
      const view = await Copc.loadPointDataView(
        getter,
        document,
        record.node,
        { include: includeColors ? ["X", "Y", "Z", "Red", "Green", "Blue", "Intensity"] : ["X", "Y", "Z"] },
      );
      const x = view.getter("X");
      const y = view.getter("Y");
      const z = view.getter("Z");
      const hasRgb =
        view.dimensions.Red !== undefined &&
        view.dimensions.Green !== undefined &&
        view.dimensions.Blue !== undefined;
      const red = hasRgb ? view.getter("Red") : undefined;
      const green = hasRgb ? view.getter("Green") : undefined;
      const blue = hasRgb ? view.getter("Blue") : undefined;
      const intensity = view.dimensions.Intensity
        ? view.getter("Intensity")
        : undefined;
      for (let index = 0; index < record.node.pointCount; index += 1) {
        const pointId = record.pointIdStart + index;
        if (selectedPointIds && !selectedPointIds.has(pointId)) {
          continue;
        }
        const scenePoint: Vec3 = [
          x(index) - sourceOrigin[0],
          y(index) - sourceOrigin[1],
          z(index) - sourceOrigin[2],
        ];
        if (
          query.volume &&
          !pointInsideSpatialVolume(scenePoint, query.volume)
        ) {
          continue;
        }
        insideScopePointCount += 1;
        if (
          (query.exclusions ?? []).some((volume) =>
            pointInsideSpatialVolume(scenePoint, volume),
          )
        ) {
          excludedPointCount += 1;
          continue;
        }
        eligiblePointCount += 1;
        if (!includeColors) {
          visit(pointId, scenePoint, noColor);
          continue;
        }
        const shade = colorByte(intensity ? intensity(index) : 180);
        visit(pointId, scenePoint, [
          red ? colorByte(red(index)) : shade,
          green ? colorByte(green(index)) : shade,
          blue ? colorByte(blue(index)) : shade,
        ]);
      }
    }
    return {
      sourcePointCount: document.header.pointCount,
      insideScopePointCount,
      eligiblePointCount,
      excludedPointCount,
    };
  } finally {
    await handle.close();
  }
};

export const queryCopcPointCloud = async (
  sourcePath: string,
  outputPath: string,
  sourceOrigin: Vec3,
  query: CopcPointQuery = {},
): Promise<CopcPointQueryResult> => {
  await mkdir(dirname(outputPath), { recursive: true });
  const writer = new BinaryPlyWriter(
    outputPath,
    [
      { name: "x", type: "float" },
      { name: "y", type: "float" },
      { name: "z", type: "float" },
      { name: "point_id", type: "uint" },
      { name: "red", type: "uchar" },
      { name: "green", type: "uchar" },
      { name: "blue", type: "uchar" },
    ],
    [
      "CADground full-source COPC spatial query",
      "x y z are normalized scene coordinates; point_id is stable COPC source ID",
    ],
  );
  let completed = false;
  try {
    const result = await walkCopcPointCloud(
      sourcePath,
      sourceOrigin,
      query,
      (pointId, scenePoint, color) => {
        writer.append([
          scenePoint[0],
          scenePoint[1],
          scenePoint[2],
          pointId,
          ...color,
        ]);
      },
    );
    writer.close();
    completed = true;
    const details = await stat(outputPath);
    return {
      path: outputPath,
      pointCount: writer.pointCount,
      sourcePointCount: result.sourcePointCount,
      bytes: details.size,
    };
  } finally {
    writer.dispose();
    if (!completed) {
      await unlink(outputPath).catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          error.code !== "ENOENT"
        ) {
          console.error(`Could not remove failed COPC query ${outputPath}.`, error);
        }
      });
    }
  }
};

interface ReservoirEntry {
  pointId: number;
  point: Vec3;
}

const addToReservoir = (
  reservoir: ReservoirEntry[],
  limit: number,
  seen: number,
  entry: ReservoirEntry,
  random: () => number,
): void => {
  if (reservoir.length < limit) {
    reservoir.push(entry);
    return;
  }
  const replacement = Math.floor(random() * seen);
  if (replacement < limit) {
    reservoir[replacement] = entry;
  }
};

export const sampleCopcPointCloud = async (
  sourcePath: string,
  sourceOrigin: Vec3,
  query: CopcPointQuery,
  sampleLimit: number,
  supportLimit: number,
  signal?: AbortSignal,
): Promise<CopcPointSampleResult> => {
  if (!Number.isInteger(sampleLimit) || sampleLimit < 1) {
    throw new Error("COPC sample limit must be a positive integer.");
  }
  if (!Number.isInteger(supportLimit) || supportLimit < sampleLimit) {
    throw new Error("COPC support limit must be at least the sample limit.");
  }
  let randomState = 0x9e3779b9;
  const random = (): number => {
    randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0;
    return randomState / 2 ** 32;
  };
  const sample: ReservoirEntry[] = [];
  const support: ReservoirEntry[] = [];
  let seen = 0;
  const result = await walkCopcPointCloud(
    sourcePath,
    sourceOrigin,
    query,
    (pointId, point) => {
      seen += 1;
      const entry = { pointId, point };
      addToReservoir(sample, sampleLimit, seen, entry, random);
      addToReservoir(support, supportLimit, seen, entry, random);
    },
    false,
    signal,
  );
  sample.sort((left, right) => left.pointId - right.pointId);
  support.sort((left, right) => left.pointId - right.pointId);
  return {
    points: sample.map(({ point }) => point),
    sourcePointIds: sample.map(({ pointId }) => pointId),
    supportPoints: support.map(({ point }) => point),
    ...result,
  };
};
