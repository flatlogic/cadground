import type { BrowserSceneDocument } from "../bridge/protocol";
import type { RegionElementMembership } from "../core/types";
import {
  componentVisible,
  objectEffectiveVisibility,
  objectRegionElements,
  regionElements,
} from "../geometry/regionMembership";
import {
  decodePointRegionMask,
  pointRegionMaskHas,
} from "../geometry/pointRegionMask";
import { sceneSourceKey } from "../sceneIdentity";

export type ExportScope = "visible" | "all";

export const excludedElements = (
  document: BrowserSceneDocument,
): RegionElementMembership[] =>
  document.scene.regions
    .filter((region) => region.mode === "exclude")
    .flatMap((region) => regionElements(region.membership));

/** Only explicit scoped requests change the legacy unfiltered STEP/STL contract. */
export const scopedCadDocument = (
  document: BrowserSceneDocument,
  scope: ExportScope,
): BrowserSceneDocument => {
  const scene = structuredClone(document.scene);
  const excluded = excludedElements(document);
  const excludedComponents = new Set(
    excluded.flatMap((item) => (item.kind === "components" ? item.ids : [])),
  );
  const include = (component: { id: string; visible: boolean }): boolean =>
    !excludedComponents.has(component.id) &&
    (scope === "all" ||
      (scene.visibility.cad &&
        componentVisible(component.id, component.visible, scene)));
  scene.shapes = scene.shapes.filter(include);
  scene.surfaces = scene.surfaces.filter(include);
  const hidden =
    scope === "all"
      ? []
      : scene.objects
          .filter((object) => !objectEffectiveVisibility(object, scene.objects))
          .flatMap((object) => objectRegionElements(object, scene.regions));
  const changedMeshes = new Set<string>();
  scene.meshes = scene.meshes
    .filter(include)
    .filter((mesh) => !mesh.reference)
    .map((mesh) => {
      const masks = [...excluded, ...hidden].flatMap((item) =>
        item.kind === "mesh-face-mask" && item.meshId === mesh.id
          ? [decodePointRegionMask(item.data, item.faceCount)]
          : [],
      );
      const provenance = mesh.reconstruction;
      const sourceMasks = excluded.flatMap((item) =>
        item.kind === "face-mask" &&
        item.sourceKey === provenance?.sourceKey &&
        item.topologyKey === provenance.sourceTopologyKey
          ? [decodePointRegionMask(item.data, item.faceCount)]
          : [],
      );
      const sourcePointMasks = excluded.flatMap((item) =>
        item.kind === "point-mask" && item.sourceKey === provenance?.sourceKey
          ? [decodePointRegionMask(item.data, item.pointCloudPointCount)]
          : [],
      );
      if (
        provenance?.method === "source-topology" &&
        provenance.sourceKey === sceneSourceKey(document.source) &&
        sourceMasks.length &&
        !provenance.sourceFaceIds
      ) {
        throw new Error(
          `Recreate source extraction ${mesh.name} to apply exact source exclusions; its legacy record has no source-face mapping.`,
        );
      }
      if (
        provenance?.method === "source-topology" &&
        sourcePointMasks.length &&
        !provenance.sourcePointIds
      ) {
        throw new Error(
          `Recreate source extraction ${mesh.name} to apply exact point exclusions; its legacy record has no source-point mapping.`,
        );
      }
      if (masks.length || sourceMasks.length || sourcePointMasks.length) {
        mesh.faces = mesh.faces.filter(
          (face, id) =>
            !masks.some((mask) => pointRegionMaskHas(mask, id)) &&
            !sourceMasks.some((mask) =>
              pointRegionMaskHas(mask, provenance!.sourceFaceIds![id]!),
            ) &&
            !face.every((vertex) =>
              sourcePointMasks.some((mask) =>
                pointRegionMaskHas(mask, provenance!.sourcePointIds![vertex]!),
              ),
            ),
        );
        changedMeshes.add(mesh.id);
      }
      return mesh;
    })
    .filter((mesh) => mesh.faces.length > 0);
  const retained = new Set(scene.meshes.map((mesh) => mesh.id));
  for (const object of scene.objects) {
    // An original STEP cannot be reused when it would reintroduce omitted faces/components.
    if (
      object.importedModel?.format === "step" &&
      object.componentIds.some(
        (id) => !retained.has(id) || changedMeshes.has(id),
      )
    ) {
      delete object.importedModel;
    }
  }
  return { source: document.source, scene };
};
