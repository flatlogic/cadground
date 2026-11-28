import type { BufferGeometry } from "three";
import type {
  CadgroundSnapshot,
  MeshState,
  PointRegionMembership,
  PointRegionState,
  RegionElementMembership,
  SceneObjectState,
} from "../core/types";
import {
  countPointRegionMaskPoints,
  createPointRegionMask,
  decodePointRegionMask,
  encodePointRegionMask,
  POINT_REGION_MASK_ENCODING,
  pointRegionMaskHas,
  setPointRegionMaskPoint,
} from "./pointRegionMask";

export type RegionMask = Exclude<
  RegionElementMembership,
  { kind: "components" }
>;

export const regionElements = (
  membership?: PointRegionMembership,
): RegionElementMembership[] => {
  if (!membership || membership.kind === "volume") {
    return [];
  }
  return membership.kind === "point-mask" ? [membership] : membership.items;
};

export const regionMaskCount = (item: RegionMask): number =>
  item.kind === "point-mask" ? item.pointCloudPointCount : item.faceCount;

export const regionElementKey = (item: RegionElementMembership): string => {
  if (item.kind === "components") {
    return "components";
  }
  return item.kind === "mesh-face-mask"
    ? `mesh:${item.meshId}:${item.topologyKey}`
    : item.kind === "point-mask"
      ? `points:${item.sourceKey}`
      : `faces:${item.sourceKey}:${item.topologyKey}`;
};

export const maskFromIds = (
  count: number,
  ids: readonly number[],
): Uint8Array => {
  const mask = createPointRegionMask(count);
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 0 || id >= count) {
      throw new Error(
        `Selection ID ${id} is outside the ${count}-element geometry.`,
      );
    }
    setPointRegionMaskPoint(mask, id, true);
  }
  return mask;
};

export const mergeRegionElements = (
  items: readonly RegionElementMembership[],
): RegionElementMembership[] => {
  const merged = new Map<string, RegionElementMembership>();
  for (const item of items) {
    const key = regionElementKey(item);
    const previous = merged.get(key);
    if (item.kind === "components") {
      merged.set(key, {
        kind: "components",
        ids: [
          ...new Set([
            ...(previous?.kind === "components" ? previous.ids : []),
            ...item.ids,
          ]),
        ].sort(),
      });
      continue;
    }
    const mask = decodePointRegionMask(item.data, regionMaskCount(item));
    if (previous && previous.kind !== "components") {
      if (regionMaskCount(previous) !== regionMaskCount(item)) {
        throw new Error(`Selection counts disagree for ${key}.`);
      }
      const existing = decodePointRegionMask(
        previous.data,
        regionMaskCount(previous),
      );
      for (let i = 0; i < mask.length; i += 1) {
        mask[i] = mask[i]! | existing[i]!;
      }
    }
    if (countPointRegionMaskPoints(mask) > 0) {
      merged.set(key, { ...item, data: encodePointRegionMask(mask) });
    }
  }
  return [...merged.values()].filter(
    (item) => item.kind !== "components" || item.ids.length > 0,
  );
};

export const regionMembershipCounts = (
  membership?: PointRegionMembership,
): {
  points: number;
  faces: number;
  components: number;
} => {
  const counts = { points: 0, faces: 0, components: 0 };
  for (const item of mergeRegionElements(regionElements(membership))) {
    if (item.kind === "components") {
      counts.components += item.ids.length;
    } else {
      counts[item.kind === "point-mask" ? "points" : "faces"] +=
        countPointRegionMaskPoints(
          decodePointRegionMask(item.data, regionMaskCount(item)),
        );
    }
  }
  return counts;
};

export const validateRegionMembership = (
  membership: PointRegionMembership,
): void => {
  if (membership.kind === "volume") {
    return;
  }
  if (membership.kind !== "point-mask" && membership.kind !== "selection") {
    throw new Error("Unknown region membership kind.");
  }
  if (membership.kind === "selection" && !Array.isArray(membership.items)) {
    throw new Error("Exact region membership requires an items array.");
  }
  for (const item of regionElements(membership)) {
    if (item.kind === "components") {
      if (
        !Array.isArray(item.ids) ||
        item.ids.some((id) => typeof id !== "string" || !id.trim())
      ) {
        throw new Error("CAD selections require component IDs.");
      }
      continue;
    }
    if (!["point-mask", "face-mask", "mesh-face-mask"].includes(item.kind)) {
      throw new Error("Unknown region element kind.");
    }
    if (item.encoding !== POINT_REGION_MASK_ENCODING) {
      throw new Error("Unknown region mask encoding.");
    }
    const identity =
      item.kind === "mesh-face-mask" ? item.meshId : item.sourceKey;
    if (
      typeof identity !== "string" ||
      !identity.trim() ||
      identity.length > 500
    ) {
      throw new Error("Region masks require a valid geometry identity.");
    }
    if (item.kind !== "point-mask" && !item.topologyKey?.trim()) {
      throw new Error("Face masks require a topology key.");
    }
    decodePointRegionMask(item.data, regionMaskCount(item));
  }
  const counts = regionMembershipCounts(membership);
  if (counts.points + counts.faces + counts.components === 0) {
    throw new Error(
      "An exact region must select at least one point, face or CAD component.",
    );
  }
};

/** Deterministic geometry identity, shared by browser, persisted masks and export. */
export const topologyKey = (
  vertexCount: number,
  faces: Iterable<readonly number[]>,
): string => {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  let faceCount = 0;
  const hash = (value: number): void => {
    first = Math.imul(first ^ value, 0x01000193) >>> 0;
    second = Math.imul(second ^ value, 0x85ebca6b) >>> 0;
  };
  hash(vertexCount);
  for (const face of faces) {
    hash(face.length);
    for (const value of face) {
      hash(value);
    }
    faceCount += 1;
  }
  return `${vertexCount}:${faceCount}:${first.toString(16)}${second.toString(16)}`;
};

export function* geometryTriangles(
  geometry: BufferGeometry,
): Generator<[number, number, number]> {
  const index = geometry.index;
  const count = index?.count ?? geometry.getAttribute("position").count;
  for (let offset = 0; offset < count; offset += 3) {
    yield [
      index?.getX(offset) ?? offset,
      index?.getX(offset + 1) ?? offset + 1,
      index?.getX(offset + 2) ?? offset + 2,
    ];
  }
}

export const sourceTopologyKey = (geometry: BufferGeometry): string =>
  topologyKey(
    geometry.getAttribute("position").count,
    geometryTriangles(geometry),
  );

export interface SourceSelectionMasks {
  points: Uint8Array;
  faces: Uint8Array;
}

/** Point-to-face conversion includes a triangle only when all its vertices are selected. */
export const sourceSelectionMasks = (
  items: readonly RegionElementMembership[],
  geometry: BufferGeometry,
  sourceKey?: string,
): SourceSelectionMasks => {
  const pointCount = geometry.getAttribute("position").count;
  const faceCount = geometry.index ? geometry.index.count / 3 : 0;
  const points = createPointRegionMask(pointCount);
  const faces = createPointRegionMask(faceCount);
  for (const item of items) {
    if (item.kind !== "point-mask" && item.kind !== "face-mask") {
      continue;
    }
    if (sourceKey !== undefined && item.sourceKey !== sourceKey) {
      throw new Error(`Region belongs to ${item.sourceKey}, not ${sourceKey}.`);
    }
    if (item.kind === "point-mask") {
      if (item.pointCloudPointCount !== pointCount) {
        throw new Error(
          "Region point count does not match the source geometry.",
        );
      }
      const mask = decodePointRegionMask(item.data, pointCount);
      for (let i = 0; i < mask.length; i += 1) {
        points[i] = points[i]! | mask[i]!;
      }
    } else {
      if (
        item.faceCount !== faceCount ||
        item.topologyKey !== sourceTopologyKey(geometry)
      ) {
        throw new Error(
          "Region face topology does not match the source geometry.",
        );
      }
      const mask = decodePointRegionMask(item.data, faceCount);
      for (let i = 0; i < mask.length; i += 1) {
        faces[i] = faces[i]! | mask[i]!;
      }
    }
  }
  if (geometry.index && items.some((item) => item.kind === "point-mask")) {
    let faceId = 0;
    for (const triangle of geometryTriangles(geometry)) {
      if (triangle.every((id) => pointRegionMaskHas(points, id))) {
        setPointRegionMaskPoint(faces, faceId, true);
      }
      faceId += 1;
    }
  }
  return { points, faces };
};

export const meshTopologyKey = (
  mesh: Pick<MeshState, "vertices" | "faces">,
): string => topologyKey(mesh.vertices.length, mesh.faces);

export const objectEffectiveVisibility = (
  object: SceneObjectState,
  objects: readonly SceneObjectState[],
): boolean => {
  let current: SceneObjectState | undefined = object;
  const visited = new Set<string>();
  while (current) {
    if (visited.has(current.id)) {
      throw new Error(`Object hierarchy contains a cycle at ${current.id}.`);
    }
    visited.add(current.id);
    if (!current.visible) {
      return false;
    }
    current = current.parentObjectId
      ? objects.find((item) => item.id === current!.parentObjectId)
      : undefined;
  }
  return true;
};

export const objectRegionElements = (
  object: SceneObjectState,
  regions: readonly PointRegionState[],
): RegionElementMembership[] =>
  mergeRegionElements(
    (object.sourceRegionIds ?? []).flatMap((id) => {
      const region = regions.find((region) => region.id === id);
      if (!region) {
        throw new Error(`Object ${object.id} refers to missing region ${id}.`);
      }
      if (!region.membership || region.membership.kind === "volume") {
        throw new Error(
          `Region ${id} must have exact membership before assigning source ownership.`,
        );
      }
      return regionElements(region.membership);
    }),
  );

export const validateRegionOwnership = (
  objects: readonly SceneObjectState[],
  regions: readonly PointRegionState[],
  sourceGeometry: BufferGeometry | null = null,
): void => {
  const masks = new Map<string, Array<{ owner: string; mask: Uint8Array }>>();
  const componentOwners = new Map<string, string>();
  const meshFaceOwners = new Map<string, Set<string>>();
  const sourceOwners = new Map<
    string,
    Array<{ owner: string; kind: "point-mask" | "face-mask" }>
  >();
  for (const object of objects) {
    let items = objectRegionElements(object, regions);
    if (sourceGeometry) {
      const sourceKeys = new Set(
        items.flatMap((item) =>
          item.kind === "point-mask" || item.kind === "face-mask"
            ? [item.sourceKey]
            : [],
        ),
      );
      for (const sourceKey of sourceKeys) {
        const sourceItems = items.filter(
          (item) =>
            (item.kind === "point-mask" || item.kind === "face-mask") &&
            item.sourceKey === sourceKey,
        );
        const resolved = sourceSelectionMasks(
          sourceItems,
          sourceGeometry,
          sourceKey,
        );
        if (
          sourceItems.some((item) => item.kind === "point-mask") &&
          sourceGeometry.index &&
          countPointRegionMaskPoints(resolved.faces) > 0
        ) {
          items = mergeRegionElements([
            ...items,
            {
              kind: "face-mask",
              sourceKey,
              topologyKey: sourceTopologyKey(sourceGeometry),
              faceCount: sourceGeometry.index.count / 3,
              encoding: POINT_REGION_MASK_ENCODING,
              data: encodePointRegionMask(resolved.faces),
            },
          ]);
        }
      }
    }
    const componentIds = new Set([
      ...object.componentIds,
      ...items.flatMap((item) => (item.kind === "components" ? item.ids : [])),
    ]);
    for (const componentId of componentIds) {
      const owner = componentOwners.get(componentId);
      if (owner && owner !== object.id) {
        throw new Error(
          `CAD component ${componentId} cannot belong to both ${owner} and ${object.id}; unassign it first.`,
        );
      }
      componentOwners.set(componentId, object.id);
    }
    for (const item of items) {
      if (item.kind === "components") {
        continue;
      }
      if (
        !sourceGeometry &&
        (item.kind === "point-mask" || item.kind === "face-mask")
      ) {
        const owners = sourceOwners.get(item.sourceKey) ?? [];
        const other = owners.find(
          (entry) => entry.owner !== object.id && entry.kind !== item.kind,
        );
        if (other) {
          throw new Error(
            `Cannot validate point/face ownership between ${object.id} and ${other.owner} without the source topology for ${item.sourceKey}. Load its full geometry before assigning or restoring these regions.`,
          );
        }
        owners.push({ owner: object.id, kind: item.kind });
        sourceOwners.set(item.sourceKey, owners);
      }
      const key = regionElementKey(item);
      const mask = decodePointRegionMask(item.data, regionMaskCount(item));
      const existing = masks.get(key) ?? [];
      for (const entry of existing) {
        let conflicts = 0;
        for (let i = 0; i < mask.length; i += 1) {
          let bits = mask[i]! & (entry.mask[i] ?? 0);
          while (bits) {
            conflicts += bits & 1;
            bits >>>= 1;
          }
        }
        if (conflicts > 0) {
          throw new Error(
            `${object.id} conflicts with ${entry.owner}: ${conflicts} source elements are already owned. Unassign them first.`,
          );
        }
      }
      existing.push({ owner: object.id, mask });
      masks.set(key, existing);
      if (item.kind === "mesh-face-mask") {
        const owners = meshFaceOwners.get(item.meshId) ?? new Set<string>();
        owners.add(object.id);
        meshFaceOwners.set(item.meshId, owners);
      }
    }
  }
  for (const [meshId, owners] of meshFaceOwners) {
    const wholeOwner = componentOwners.get(meshId);
    if (wholeOwner && [...owners].some((owner) => owner !== wholeOwner)) {
      throw new Error(
        `Mesh ${meshId} is owned in full by ${wholeOwner}; unassign that component before assigning its faces elsewhere.`,
      );
    }
  }
};

/** Match the viewport: the outermost owning ancestor supplies the CAD colour. */
export const componentColor = (
  id: string,
  fallback: string,
  objects: readonly SceneObjectState[],
): string => {
  let object = objects.find((object) => object.componentIds.includes(id));
  let color = fallback;
  while (object) {
    color = object.color;
    object = object.parentObjectId
      ? objects.find((candidate) => candidate.id === object!.parentObjectId)
      : undefined;
  }
  return color;
};

export const componentVisible = (
  id: string,
  visible: boolean,
  scene: Pick<CadgroundSnapshot, "objects" | "regions">,
): boolean =>
  visible &&
  scene.objects.every((object) => {
    const owns =
      object.componentIds.includes(id) ||
      objectRegionElements(object, scene.regions).some(
        (item) => item.kind === "components" && item.ids.includes(id),
      );
    return !owns || objectEffectiveVisibility(object, scene.objects);
  });

export const regionVolumeExclusions = (
  regions: readonly PointRegionState[],
): PointRegionState[] =>
  regions.filter(
    (region) =>
      region.mode === "exclude" &&
      (!region.membership || region.membership.kind === "volume"),
  );

export const regionMaskHas = (item: RegionMask, id: number): boolean =>
  id >= 0 &&
  id < regionMaskCount(item) &&
  pointRegionMaskHas(
    decodePointRegionMask(item.data, regionMaskCount(item)),
    id,
  );
