import type { BrowserSceneDocument } from "../bridge/protocol";

export const CADGROUND_SCENE_FORMAT = "cadground-scene";
export const CADGROUND_SCENE_VERSION = 3;

export interface CadgroundSceneExport {
  format: typeof CADGROUND_SCENE_FORMAT;
  version: typeof CADGROUND_SCENE_VERSION;
  exportedAt: string;
  reconstructionId?: string;
  sessionRevision?: number;
  modelRevision: number;
  document: BrowserSceneDocument;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isSceneDocument = (
  value: unknown,
): value is BrowserSceneDocument => {
  if (!isRecord(value) || !isRecord(value.source) || !isRecord(value.scene)) {
    return false;
  }
  const source = value.source;
  const scene = value.scene;
  const validSource =
    (source.kind === "builtin" && typeof source.id === "string") ||
    ((source.kind === "shared-file" || source.kind === "model") &&
      typeof source.id === "string" &&
      typeof source.name === "string");
  return (
    validSource &&
    typeof scene.modelRevision === "number" &&
    isRecord(scene.pointCloud) &&
    typeof scene.pointCloud.name === "string" &&
    Array.isArray(scene.shapes) &&
    Array.isArray(scene.surfaces) &&
    Array.isArray(scene.meshes) &&
    Array.isArray(scene.objects) &&
    Array.isArray(scene.regions)
  );
};

const legacyBoundsVolume = (value: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(value) || !Array.isArray(value.min) || !Array.isArray(value.max)) {
    return undefined;
  }
  const minimum = value.min.map(Number);
  const maximum = value.max.map(Number);
  if (
    minimum.length !== 3 ||
    maximum.length !== 3 ||
    [...minimum, ...maximum].some((coordinate) => !Number.isFinite(coordinate))
  ) {
    return undefined;
  }
  return {
    kind: "obb",
    center: minimum.map(
      (coordinate, axis) => (coordinate + maximum[axis]!) / 2,
    ),
    axes: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    halfExtents: minimum.map((coordinate, axis) =>
      Math.max((maximum[axis]! - coordinate) / 2, 1e-6),
    ),
  };
};

const removeLegacyBounds = (value: unknown): void => {
  if (!isRecord(value)) {
    return;
  }
  delete value.bounds;
};

const migrateSceneDocument = (value: unknown): BrowserSceneDocument => {
  if (!isSceneDocument(value)) {
    throw new Error("The selected file does not contain a valid CADground scene.");
  }
  const document = structuredClone(value) as unknown as Record<string, unknown>;
  const scene = document.scene as Record<string, unknown>;
  const pointCloud = scene.pointCloud as Record<string, unknown>;
  if (!pointCloud.volume) {
    pointCloud.volume = legacyBoundsVolume(pointCloud.bounds);
  }
  delete pointCloud.bounds;
  for (const drone of (scene.drones as unknown[] | undefined) ?? []) {
    if (!isRecord(drone) || !isRecord(drone.focus)) {
      continue;
    }
    removeLegacyBounds(drone.focus);
  }
  for (const region of (scene.regions as unknown[]) ?? []) {
    removeLegacyBounds(region);
  }
  for (const object of (scene.objects as unknown[]) ?? []) {
    if (!isRecord(object)) {
      continue;
    }
    if (!object.planningVolume) {
      object.planningVolume = legacyBoundsVolume(object.bounds);
    }
    delete object.bounds;
  }
  const fitEvaluation = scene.fitEvaluation;
  if (isRecord(fitEvaluation)) {
    removeLegacyBounds(fitEvaluation.focus);
    if (Array.isArray(fitEvaluation.worstRegions)) {
      for (const region of fitEvaluation.worstRegions) {
        if (!isRecord(region)) {
          continue;
        }
        if (!region.volume) {
          region.volume = legacyBoundsVolume(region.bounds);
        }
        delete region.bounds;
      }
    }
  }
  return document as unknown as BrowserSceneDocument;
};

export const createSceneExport = (
  document: BrowserSceneDocument,
  options: {
    reconstructionId?: string;
    sessionRevision?: number;
    exportedAt?: string;
  } = {},
): CadgroundSceneExport => ({
  format: CADGROUND_SCENE_FORMAT,
  version: CADGROUND_SCENE_VERSION,
  exportedAt: options.exportedAt ?? new Date().toISOString(),
  reconstructionId: options.reconstructionId,
  sessionRevision: options.sessionRevision,
  modelRevision: document.scene.modelRevision,
  document: migrateSceneDocument(document),
});

export const serializeSceneExport = (
  document: BrowserSceneDocument,
  options?: Parameters<typeof createSceneExport>[1],
): string => `${JSON.stringify(createSceneExport(document, options), null, 2)}\n`;

export const parseSceneExport = (
  contents: string,
): CadgroundSceneExport => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error("The selected file is not valid JSON.");
  }

  if (isSceneDocument(parsed)) {
    return createSceneExport(migrateSceneDocument(parsed));
  }
  if (
    !isRecord(parsed) ||
    parsed.format !== CADGROUND_SCENE_FORMAT ||
    (parsed.version !== 1 && parsed.version !== 2 && parsed.version !== CADGROUND_SCENE_VERSION) ||
    !isSceneDocument(parsed.document)
  ) {
    throw new Error(
      "The selected file is not a supported CADground scene export.",
    );
  }
  const migrated = parsed as Record<string, unknown>;
  return {
    ...(migrated as unknown as CadgroundSceneExport),
    version: CADGROUND_SCENE_VERSION,
    document: migrateSceneDocument(migrated.document),
  };
};
