import {
  Box3,
  BufferGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  Object3D,
  Points,
  Sphere,
  Vector3,
} from "three";
import type {
  PointRegionMembership,
  PointRegionState,
  SceneObjectState,
} from "../core/types";
import {
  createPointRegionMask,
  pointRegionMaskHas,
  setPointRegionMaskPoint,
} from "./pointRegionMask";
import {
  regionElements,
  geometryTriangles,
  objectRegionElements,
  sourceSelectionMasks,
  type SourceSelectionMasks,
} from "./regionMembership";
export {
  geometryTriangles,
  sourceTopologyKey,
  sourceSelectionMasks,
  type SourceSelectionMasks,
} from "./regionMembership";

/** Resolve each owner's faces before combining owners, so partial point selections cannot claim another owner's triangle. */
export const objectSourceSelectionMasks = (
  objects: readonly SceneObjectState[],
  regions: readonly PointRegionState[],
  geometry: BufferGeometry,
  sourceKey?: string,
): SourceSelectionMasks => {
  const combined = sourceSelectionMasks([], geometry, sourceKey);
  for (const object of objects) {
    const masks = sourceSelectionMasks(
      objectRegionElements(object, regions),
      geometry,
      sourceKey,
    );
    for (const kind of ["points", "faces"] as const) {
      for (let i = 0; i < combined[kind].length; i += 1) {
        combined[kind][i] = combined[kind][i]! | masks[kind][i]!;
      }
    }
  }
  return combined;
};

export interface SourceMeshInstance {
  mesh: Mesh | Points;
  geometry: BufferGeometry;
  matrix: Matrix4;
  instance: number;
  vertexStart: number;
  faceStart: number;
  faceCount: number;
}

export const sourceMeshInstances = (
  root: Object3D,
  includePoints = false,
): SourceMeshInstance[] => {
  root.updateWorldMatrix(true, true);
  const instances: SourceMeshInstance[] = [];
  let vertexStart = 0;
  let faceStart = 0;
  root.traverse((object) => {
    if (
      !(object instanceof Mesh) &&
      !(includePoints && object instanceof Points)
    ) {
      return;
    }
    const renderable = object as Mesh | Points;
    const positions = renderable.geometry.getAttribute("position");
    if (!positions || positions.count === 0) {
      return;
    }
    const faceCount =
      object instanceof Points
        ? 0
        : (renderable.geometry.index?.count ?? positions.count) / 3;
    if (!Number.isInteger(faceCount)) {
      throw new Error(
        "Source mesh primitives must contain complete triangles.",
      );
    }
    for (
      let instance = 0;
      instance < (object instanceof InstancedMesh ? object.count : 1);
      instance += 1
    ) {
      const matrix = object.matrixWorld.clone();
      if (object instanceof InstancedMesh) {
        const local = new Matrix4();
        object.getMatrixAt(instance, local);
        matrix.multiply(local);
      }
      instances.push({
        mesh: renderable,
        geometry: renderable.geometry,
        matrix,
        instance,
        vertexStart,
        faceStart,
        faceCount,
      });
      vertexStart += positions.count;
      faceStart += faceCount;
    }
  });
  return instances;
};

export const filterMeshFaces = (
  geometry: BufferGeometry,
  keep: (face: number) => boolean,
): BufferGeometry => {
  const filtered = geometry.clone();
  const indices: number[] = [];
  const faceIds: number[] = [];
  filtered.clearGroups();
  let face = 0;
  let currentMaterial = -1;
  let groupStart = 0;
  for (const triangle of geometryTriangles(geometry)) {
    if (keep(face)) {
      const materialIndex =
        geometry.groups.find(
          (group) =>
            face * 3 >= group.start && face * 3 < group.start + group.count,
        )?.materialIndex ?? 0;
      if (materialIndex !== currentMaterial) {
        if (currentMaterial >= 0) {
          filtered.addGroup(
            groupStart,
            indices.length - groupStart,
            currentMaterial,
          );
        }
        currentMaterial = materialIndex;
        groupStart = indices.length;
      }
      indices.push(...triangle);
      faceIds.push(face);
    }
    face += 1;
  }
  if (currentMaterial >= 0) {
    filtered.addGroup(groupStart, indices.length - groupStart, currentMaterial);
  }
  filtered.setIndex(indices);
  const positions = filtered.getAttribute("position");
  const bounds = new Box3();
  for (const id of new Set(indices))
    bounds.expandByPoint(new Vector3().fromBufferAttribute(positions, id));
  filtered.boundingBox = bounds;
  filtered.boundingSphere = bounds.getBoundingSphere(new Sphere());
  filtered.userData.regionFaceIds = faceIds;
  return filtered;
};

/** Keep shared vertices while at least one incident triangle remains eligible. */
export const sourceRemovedPoints = (
  geometry: BufferGeometry,
  masks: SourceSelectionMasks,
): Uint8Array => {
  const removed = masks.points.slice();
  if (!geometry.index) {
    return removed;
  }
  const retained = createPointRegionMask(
    geometry.getAttribute("position").count,
  );
  const touched = createPointRegionMask(
    geometry.getAttribute("position").count,
  );
  let faceId = 0;
  for (const triangle of geometryTriangles(geometry)) {
    const selected = pointRegionMaskHas(masks.faces, faceId);
    for (const id of triangle) {
      setPointRegionMaskPoint(selected ? touched : retained, id, true);
    }
    faceId += 1;
  }
  for (let i = 0; i < removed.length; i += 1) {
    removed[i] = removed[i]! | (touched[i]! & ~retained[i]!);
  }
  return removed;
};

export const sourceRegionPoints = (
  membership: PointRegionMembership,
  geometry: BufferGeometry,
): Uint8Array => {
  const masks = sourceSelectionMasks(regionElements(membership), geometry);
  if (geometry.index) {
    let faceId = 0;
    for (const triangle of geometryTriangles(geometry)) {
      if (pointRegionMaskHas(masks.faces, faceId)) {
        for (const id of triangle) {
          setPointRegionMaskPoint(masks.points, id, true);
        }
      }
      faceId += 1;
    }
  }
  return masks.points;
};
