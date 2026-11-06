import { Euler, Vector3 } from "three";
import type {
  FocusBounds,
  MeshState,
  SceneObjectState,
  ShapeState,
  SpatialVolume,
  SurfaceState,
  Vec3,
} from "../core/types";
import { bsplineSurfaceVolume, tessellateBsplineSurface } from "./bsplineSurface";
import { spatialVolumeFromPoints } from "./manualBoundingBox";
import { spatialVolumeCorners } from "./spatialVolume";
import { planarBoundaryForSurface } from "./planarSurface";

export interface ComponentGeometryBounds extends FocusBounds {
  id: string;
  exact: boolean;
  volumetric: boolean;
}

export type GeometryBoundsMesh =
  | Pick<MeshState, "id" | "vertices">
  | {
      id: string;
      bounds: FocusBounds;
      vertexCount?: number;
    };

export interface GeometryBoundsScene {
  shapes: readonly ShapeState[];
  surfaces: readonly SurfaceState[];
  meshes: readonly GeometryBoundsMesh[];
  objects: readonly Pick<
    SceneObjectState,
    "id" | "componentIds" | "childObjectIds" | "parentObjectId"
  >[];
}

const cloneBounds = (bounds: FocusBounds): FocusBounds => ({
  min: [...bounds.min] as Vec3,
  max: [...bounds.max] as Vec3,
});

export const shapeGeometryBounds = (
  shape: ShapeState,
): ComponentGeometryBounds => {
  let halfSize: Vec3;
  let exact = false;
  switch (shape.kind) {
    case "box": {
      const size = (shape.parameters as { size: Vec3 }).size;
      halfSize = [size[0] / 2, size[1] / 2, size[2] / 2];
      exact = true;
      break;
    }
    case "sphere": {
      const radius = (shape.parameters as { radius: number }).radius;
      halfSize = [radius, radius, radius];
      break;
    }
    case "cylinder": {
      const parameters = shape.parameters as {
        radius: number;
        height: number;
      };
      halfSize = [
        parameters.radius,
        parameters.radius,
        parameters.height / 2,
      ];
      break;
    }
  }
  let min: Vec3;
  let max: Vec3;
  if (shape.kind === "box" && shape.rotation) {
    const rotation = new Euler(
      shape.rotation[0] * Math.PI / 180,
      shape.rotation[1] * Math.PI / 180,
      shape.rotation[2] * Math.PI / 180,
      "XYZ",
    );
    const center = new Vector3().fromArray(shape.position);
    min = [Infinity, Infinity, Infinity];
    max = [-Infinity, -Infinity, -Infinity];
    for (const x of [-halfSize[0], halfSize[0]]) {
      for (const y of [-halfSize[1], halfSize[1]]) {
        for (const z of [-halfSize[2], halfSize[2]]) {
          const corner = new Vector3(x, y, z)
            .applyEuler(rotation)
            .add(center);
          for (let axis = 0; axis < 3; axis += 1) {
            min[axis] = Math.min(
              min[axis]!,
              corner.getComponent(axis),
            );
            max[axis] = Math.max(
              max[axis]!,
              corner.getComponent(axis),
            );
          }
        }
      }
    }
  } else {
    min = [
      shape.position[0] - halfSize[0],
      shape.position[1] - halfSize[1],
      shape.position[2] - halfSize[2],
    ];
    max = [
      shape.position[0] + halfSize[0],
      shape.position[1] + halfSize[1],
      shape.position[2] + halfSize[2],
    ];
  }
  if (shape.cut) {
    if (shape.cut.keep === "above") {
      min[2] = Math.max(min[2], shape.cut.z);
    } else {
      max[2] = Math.min(max[2], shape.cut.z);
    }
  }
  return {
    id: shape.id,
    min,
    max,
    exact,
    volumetric: true,
  };
};

export const meshGeometryBounds = (
  mesh: GeometryBoundsMesh,
): ComponentGeometryBounds | undefined => {
  if ("bounds" in mesh) {
    if (mesh.vertexCount === 0) {
      return undefined;
    }
    return {
      id: mesh.id,
      ...cloneBounds(mesh.bounds),
      exact: false,
      volumetric: true,
    };
  }
  if (mesh.vertices.length === 0) {
    return undefined;
  }
  const min: Vec3 = [...mesh.vertices[0]!] as Vec3;
  const max: Vec3 = [...mesh.vertices[0]!] as Vec3;
  for (const vertex of mesh.vertices.slice(1)) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, vertex[axis]!);
      max[axis] = Math.max(max[axis]!, vertex[axis]!);
    }
  }
  return {
    id: mesh.id,
    min,
    max,
    exact: false,
    volumetric: true,
  };
};

export const surfaceGeometryBounds = (
  surface: SurfaceState,
): ComponentGeometryBounds => {
  const rotation = new Euler(
    surface.frame.rotation[0] * Math.PI / 180,
    surface.frame.rotation[1] * Math.PI / 180,
    surface.frame.rotation[2] * Math.PI / 180,
    "XYZ",
  );
  const origin = new Vector3().fromArray(surface.frame.origin);
  const [uMin, uMax] = surface.domain.u;
  const [vMin, vMax] = surface.domain.v;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];

  const localPoints: Vec3[] = [];
  if (surface.kind === "plane") {
    for (const [u, v] of planarBoundaryForSurface(surface).outer) {
      localPoints.push([u, v, 0]);
    }
  } else {
    const radius = (surface.parameters as { radius: number }).radius;
    const uSteps = 64;
    const vSteps = surface.kind === "sphere" ? 32 : 1;
    for (let uIndex = 0; uIndex <= uSteps; uIndex += 1) {
      const u = uMin + (uMax - uMin) * uIndex / uSteps;
      for (let vIndex = 0; vIndex <= vSteps; vIndex += 1) {
        const v = vMin + (vMax - vMin) * vIndex / vSteps;
        localPoints.push(
          surface.kind === "cylinder"
            ? [radius * Math.cos(u), radius * Math.sin(u), v]
            : [
                radius * Math.cos(v) * Math.cos(u),
                radius * Math.cos(v) * Math.sin(u),
                radius * Math.sin(v),
              ],
        );
      }
    }
  }
  for (const local of localPoints) {
    const world = new Vector3()
      .fromArray(local)
      .applyEuler(rotation)
      .add(origin);
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, world.getComponent(axis));
      max[axis] = Math.max(max[axis]!, world.getComponent(axis));
    }
  }

  return {
    id: surface.id,
    min,
    max,
    exact: false,
    volumetric: false,
  };
};

export const unionGeometryBounds = (
  bounds: ReadonlyArray<FocusBounds | undefined>,
): FocusBounds | undefined => {
  const present = bounds.filter(
    (candidate): candidate is FocusBounds => candidate !== undefined,
  );
  if (present.length === 0) {
    return undefined;
  }
  const min: Vec3 = [...present[0]!.min] as Vec3;
  const max: Vec3 = [...present[0]!.max] as Vec3;
  for (const candidate of present.slice(1)) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, candidate.min[axis]!);
      max[axis] = Math.max(max[axis]!, candidate.max[axis]!);
    }
  }
  return { min, max };
};

export const deriveObjectGeometryBounds = (
  scene: GeometryBoundsScene,
): Map<string, FocusBounds | undefined> => {
  const componentBounds = new Map<string, FocusBounds>();
  for (const shape of scene.shapes) {
    componentBounds.set(shape.id, shapeGeometryBounds(shape));
  }
  for (const surface of scene.surfaces) {
    componentBounds.set(surface.id, surfaceGeometryBounds(surface));
  }
  for (const mesh of scene.meshes) {
    const bounds = meshGeometryBounds(mesh);
    if (bounds) {
      componentBounds.set(mesh.id, bounds);
    }
  }

  const objects = new Map(
    scene.objects.map((object) => [object.id, object]),
  );
  const childIds = new Map<string, Set<string>>();
  for (const object of scene.objects) {
    const children = childIds.get(object.id) ?? new Set<string>();
    for (const childId of object.childObjectIds ?? []) {
      children.add(childId);
    }
    childIds.set(object.id, children);
    if (object.parentObjectId) {
      const siblings =
        childIds.get(object.parentObjectId) ?? new Set<string>();
      siblings.add(object.id);
      childIds.set(object.parentObjectId, siblings);
    }
  }

  const result = new Map<string, FocusBounds | undefined>();
  const derive = (
    objectId: string,
    ancestors: Set<string>,
  ): FocusBounds | undefined => {
    if (result.has(objectId)) {
      return result.get(objectId);
    }
    if (ancestors.has(objectId)) {
      return undefined;
    }
    const object = objects.get(objectId);
    if (!object) {
      return undefined;
    }
    const nextAncestors = new Set(ancestors).add(objectId);
    const bounds = unionGeometryBounds([
      ...object.componentIds.map((id) => componentBounds.get(id)),
      ...[...(childIds.get(objectId) ?? [])].map((childId) =>
        derive(childId, nextAncestors),
      ),
    ]);
    result.set(objectId, bounds);
    return bounds;
  };

  for (const object of scene.objects) {
    derive(object.id, new Set());
  }
  return result;
};

export interface ComponentGeometryVolume {
  id: string;
  volume: SpatialVolume;
  volumetric: boolean;
}

export type GeometryVolumeMesh =
  | Pick<MeshState, "id" | "vertices">
  | {
      id: string;
      volume: SpatialVolume;
      vertexCount?: number;
    };

export interface GeometryVolumeScene {
  shapes: readonly ShapeState[];
  surfaces: readonly SurfaceState[];
  meshes: readonly GeometryVolumeMesh[];
  objects: readonly Pick<
    SceneObjectState,
    "id" | "componentIds" | "childObjectIds" | "parentObjectId"
  >[];
}

const rotatedAxes = (rotation: Vec3 = [0, 0, 0]): [Vec3, Vec3, Vec3] => {
  const euler = new Euler(
    rotation[0] * Math.PI / 180,
    rotation[1] * Math.PI / 180,
    rotation[2] * Math.PI / 180,
    "XYZ",
  );
  return [
    new Vector3(1, 0, 0).applyEuler(euler).toArray() as Vec3,
    new Vector3(0, 1, 0).applyEuler(euler).toArray() as Vec3,
    new Vector3(0, 0, 1).applyEuler(euler).toArray() as Vec3,
  ];
};

export const shapeGeometryVolume = (
  shape: ShapeState,
): ComponentGeometryVolume => {
  let halfExtents: Vec3;
  if (shape.kind === "box") {
    const size = (shape.parameters as { size: Vec3 }).size;
    halfExtents = size.map((value) => value / 2) as Vec3;
  } else if (shape.kind === "sphere") {
    const radius = (shape.parameters as { radius: number }).radius;
    halfExtents = [radius, radius, radius];
  } else {
    const parameters = shape.parameters as { radius: number; height: number };
    halfExtents = [
      parameters.radius,
      parameters.radius,
      parameters.height / 2,
    ];
  }
  return {
    id: shape.id,
    volume: {
      kind: "obb",
      center: [...shape.position] as Vec3,
      axes: rotatedAxes(shape.rotation),
      halfExtents,
    },
    volumetric: true,
  };
};

const analyticSurfacePoints = (surface: SurfaceState): Vec3[] => {
  if (surface.kind === "bspline") {
    return tessellateBsplineSurface(surface, 32, 32).vertices;
  }
  const rotation = new Euler(
    surface.frame.rotation[0] * Math.PI / 180,
    surface.frame.rotation[1] * Math.PI / 180,
    surface.frame.rotation[2] * Math.PI / 180,
    "XYZ",
  );
  const origin = new Vector3().fromArray(surface.frame.origin);
  const [uMinimum, uMaximum] = surface.domain.u;
  const [vMinimum, vMaximum] = surface.domain.v;
  const radius = (surface.parameters as { radius?: number }).radius;
  if (surface.kind === "plane") {
    return planarBoundaryForSurface(surface).outer.map(([u, v]) =>
      new Vector3(u, v, 0)
        .applyEuler(rotation)
        .add(origin)
        .toArray() as Vec3,
    );
  }
  const points: Vec3[] = [];
  for (let uIndex = 0; uIndex <= 32; uIndex += 1) {
    const u = uMinimum + (uMaximum - uMinimum) * uIndex / 32;
    for (let vIndex = 0; vIndex <= 24; vIndex += 1) {
      const v = vMinimum + (vMaximum - vMinimum) * vIndex / 24;
      const local: Vec3 =
        surface.kind === "cylinder"
          ? [radius! * Math.cos(u), radius! * Math.sin(u), v]
          : [
              radius! * Math.cos(v) * Math.cos(u),
              radius! * Math.cos(v) * Math.sin(u),
              radius! * Math.sin(v),
            ];
      points.push(
        new Vector3()
          .fromArray(local)
          .applyEuler(rotation)
          .add(origin)
          .toArray() as Vec3,
      );
    }
  }
  return points;
};

export const surfaceGeometryVolume = (
  surface: SurfaceState,
): ComponentGeometryVolume => {
  const volume =
    surface.kind === "bspline"
      ? bsplineSurfaceVolume(surface)
      : spatialVolumeFromPoints(analyticSurfacePoints(surface));
  if (!volume) {
    throw new Error(`Surface ${surface.id} has no measurable geometry volume.`);
  }
  return { id: surface.id, volume, volumetric: false };
};

export const meshGeometryVolume = (
  mesh: GeometryVolumeMesh,
): ComponentGeometryVolume | undefined => {
  if ("volume" in mesh) {
    return {
      id: mesh.id,
      volume: structuredClone(mesh.volume),
      volumetric: true,
    };
  }
  const volume = spatialVolumeFromPoints(mesh.vertices);
  if (!volume) {
    return undefined;
  }
  return { id: mesh.id, volume, volumetric: true };
};

export const unionGeometryVolumes = (
  volumes: ReadonlyArray<SpatialVolume | undefined>,
): SpatialVolume | undefined => {
  const points = volumes.flatMap((volume) =>
    volume ? spatialVolumeCorners(volume) : [],
  );
  return spatialVolumeFromPoints(points);
};

export const deriveObjectGeometryVolumes = (
  scene: GeometryVolumeScene,
): Map<string, SpatialVolume | undefined> => {
  const componentVolumes = new Map<string, SpatialVolume>();
  for (const shape of scene.shapes) {
    componentVolumes.set(shape.id, shapeGeometryVolume(shape).volume);
  }
  for (const surface of scene.surfaces) {
    componentVolumes.set(surface.id, surfaceGeometryVolume(surface).volume);
  }
  for (const mesh of scene.meshes) {
    const result = meshGeometryVolume(mesh);
    if (result) {
      componentVolumes.set(mesh.id, result.volume);
    }
  }
  const objects = new Map(scene.objects.map((object) => [object.id, object]));
  const children = new Map<string, Set<string>>();
  for (const object of scene.objects) {
    const direct = children.get(object.id) ?? new Set<string>();
    for (const childId of object.childObjectIds ?? []) {
      direct.add(childId);
    }
    children.set(object.id, direct);
    if (object.parentObjectId) {
      const siblings = children.get(object.parentObjectId) ?? new Set<string>();
      siblings.add(object.id);
      children.set(object.parentObjectId, siblings);
    }
  }
  const result = new Map<string, SpatialVolume | undefined>();
  const derive = (objectId: string, ancestors: Set<string>): SpatialVolume | undefined => {
    if (result.has(objectId)) {
      return result.get(objectId);
    }
    if (ancestors.has(objectId)) {
      return undefined;
    }
    const object = objects.get(objectId);
    if (!object) {
      return undefined;
    }
    const nextAncestors = new Set(ancestors).add(objectId);
    const volume = unionGeometryVolumes([
      ...object.componentIds.map((id) => componentVolumes.get(id)),
      ...[...(children.get(objectId) ?? [])].map((childId) =>
        derive(childId, nextAncestors),
      ),
    ]);
    result.set(objectId, volume);
    return volume;
  };
  for (const object of scene.objects) {
    derive(object.id, new Set());
  }
  return result;
};
