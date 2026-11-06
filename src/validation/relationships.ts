import type {
  CadgroundSnapshot,
  Vec3,
} from "../core/types";
import {
  meshGeometryBounds,
  shapeGeometryBounds,
  surfaceGeometryBounds,
} from "../geometry/bounds";

export type PotentialRelationshipKind = "contact" | "intersection";

export interface PotentialRelationship {
  pairId: string;
  kind: PotentialRelationshipKind;
  leftId: string;
  rightId: string;
  leftRootObjectId?: string;
  rightRootObjectId?: string;
  overlap: Vec3;
  minimumPenetration?: number;
  approximate: boolean;
}

export interface RelationshipAnalysis {
  modelRevision: number;
  tolerance: number;
  entityCount: number;
  skippedSurfaceCount: number;
  potentialRelationships: PotentialRelationship[];
  warnings: string[];
}

const rounded = (value: number): number =>
  Number(value.toFixed(6));

const pairId = (leftId: string, rightId: string): string =>
  [leftId, rightId].sort().join("::");

export const analyzeRelationships = (
  snapshot: Pick<
    CadgroundSnapshot,
    "modelRevision" | "shapes" | "surfaces" | "meshes" | "objects"
  >,
  tolerance = 0.03,
): RelationshipAnalysis => {
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new Error("Relationship tolerance must be a positive number.");
  }

  const objectsById = new Map(
    snapshot.objects.map((object) => [object.id, object]),
  );
  const rootObjectId = (id: string): string => {
    let object = objectsById.get(id);
    const visited = new Set<string>();
    while (object?.parentObjectId && !visited.has(object.id)) {
      visited.add(object.id);
      object = objectsById.get(object.parentObjectId);
    }
    return object?.id ?? id;
  };
  const ownerByComponent = new Map<string, string>();
  for (const object of snapshot.objects) {
    for (const componentId of object.componentIds) {
      ownerByComponent.set(componentId, rootObjectId(object.id));
    }
  }

  const entities = [
    ...snapshot.shapes.map(shapeGeometryBounds),
    ...snapshot.surfaces.map(surfaceGeometryBounds),
    ...snapshot.meshes
      .filter(
        (mesh) =>
          !mesh.reference &&
          !mesh.name.startsWith("Experimental Poisson ·") &&
          !mesh.name.startsWith("Poisson scene reference ·"),
      )
      .map(meshGeometryBounds)
      .filter((bounds) => bounds !== undefined),
  ].map((bounds) => ({
    ...bounds,
    rootObjectId: ownerByComponent.get(bounds.id),
  }));

  const potentialRelationships: PotentialRelationship[] = [];
  for (let leftIndex = 0; leftIndex < entities.length - 1; leftIndex += 1) {
    const left = entities[leftIndex]!;
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < entities.length;
      rightIndex += 1
    ) {
      const right = entities[rightIndex]!;
      if (
        left.rootObjectId &&
        left.rootObjectId === right.rootObjectId
      ) {
        continue;
      }
      const overlap: Vec3 = [0, 1, 2].map(
        (axis) =>
          Math.min(left.max[axis]!, right.max[axis]!) -
          Math.max(left.min[axis]!, right.min[axis]!),
      ) as Vec3;
      const positiveAxes = overlap.filter(
        (value) => value > tolerance,
      ).length;
      const withinContactRange = overlap.every(
        (value) => value >= -tolerance,
      );
      if (!withinContactRange || positiveAxes < 2) {
        continue;
      }
      const intersects =
        positiveAxes === 3 && left.volumetric && right.volumetric;
      potentialRelationships.push({
        pairId: pairId(left.id, right.id),
        kind: intersects ? "intersection" : "contact",
        leftId: left.id,
        rightId: right.id,
        leftRootObjectId: left.rootObjectId,
        rightRootObjectId: right.rootObjectId,
        overlap: overlap.map(rounded) as Vec3,
        minimumPenetration: intersects
          ? rounded(Math.min(...overlap))
          : undefined,
        approximate: !(left.exact && right.exact),
      });
    }
  }

  return {
    modelRevision: snapshot.modelRevision,
    tolerance: rounded(tolerance),
    entityCount: entities.length,
    skippedSurfaceCount: 0,
    potentialRelationships: potentialRelationships.sort((left, right) =>
      left.pairId.localeCompare(right.pairId, undefined, { numeric: true }),
    ),
    warnings: [
      "Contacts and intersections within one root scene object are treated as intentional assembly relationships and are not reported.",
      "Box-to-box bounds are exact. Curved primitives, analytic surfaces, and polygon meshes use approximate axis-aligned bounds, so inspect approximate findings visually before accepting or correcting them.",
      ...(snapshot.surfaces.length > 0
        ? [
            `${snapshot.surfaces.length} zero-thickness analytic surface(s) were tested as sampled bounds; their findings describe potential contact, not solid-volume topology.`,
          ]
        : []),
    ],
  };
};
