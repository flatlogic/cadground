import type { CadgroundSnapshot } from "../core/types";

type GeometryScene = Pick<
  CadgroundSnapshot,
  "objects" | "shapes" | "surfaces" | "meshes"
>;

const hashGeometry = (value: string): string => {
  let first = 0x811c9dc5;
  let second = 0x1505;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second, 33) ^ code;
  }
  return `geometry-v1-${value.length.toString(16)}-${(first >>> 0)
    .toString(16)
    .padStart(8, "0")}-${(second >>> 0)
    .toString(16)
    .padStart(8, "0")}`;
};

export const objectGeometrySignature = (
  scene: GeometryScene,
  objectId: string,
): string => {
  const objectById = new Map(
    scene.objects.map((object) => [object.id, object]),
  );
  const objectIds: string[] = [];
  const visit = (id: string): void => {
    const object = objectById.get(id);
    if (!object) {
      throw new Error(`Unknown scene object: ${id}`);
    }
    objectIds.push(id);
    for (const childId of object.childObjectIds ?? []) {
      visit(childId);
    }
  };
  visit(objectId);

  const componentIds = [
    ...new Set(
      objectIds.flatMap(
        (id) => objectById.get(id)!.componentIds,
      ),
    ),
  ].sort();
  const shapeById = new Map(scene.shapes.map((shape) => [shape.id, shape]));
  const surfaceById = new Map(
    scene.surfaces.map((surface) => [surface.id, surface]),
  );
  const meshById = new Map(scene.meshes.map((mesh) => [mesh.id, mesh]));
  const components = componentIds.map((id) => {
    const shape = shapeById.get(id);
    if (shape) {
      return {
        type: "shape",
        id,
        kind: shape.kind,
        position: shape.position,
        rotation: shape.rotation,
        parameters: shape.parameters,
        cut: shape.cut,
        visible: shape.visible,
      };
    }
    const surface = surfaceById.get(id);
    if (surface) {
      return {
        type: "surface",
        id,
        kind: surface.kind,
        frame: surface.frame,
        parameters: surface.parameters,
        domain: surface.domain,
        boundary: surface.boundary,
        visible: surface.visible,
      };
    }
    const mesh = meshById.get(id);
    if (mesh) {
      return {
        type: "mesh",
        id,
        vertices: mesh.vertices,
        faces: mesh.faces,
        visible: mesh.visible,
      };
    }
    return { type: "missing", id };
  });

  return hashGeometry(
    JSON.stringify({ objectIds: [...objectIds].sort(), components }),
  );
};

export const focusedObjectGeometrySignatures = (
  scene: GeometryScene,
  objectIds: readonly string[] | undefined,
): Record<string, string> | undefined => {
  if (!objectIds || objectIds.length === 0) {
    return undefined;
  }
  const sceneObjectIds = new Set(scene.objects.map(({ id }) => id));
  const entries = [...new Set(objectIds)]
    .filter((id) => sceneObjectIds.has(id))
    .map((id) => [id, objectGeometrySignature(scene, id)] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};
