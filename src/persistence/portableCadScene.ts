import type { BrowserSceneDocument } from "../bridge/protocol";
import { regionElements } from "../geometry/regionMembership";

/** Editable geometry is embedded; the source scan and project files are not. */
export const portableCadScene = (
  document: BrowserSceneDocument,
): BrowserSceneDocument => {
  const scene = structuredClone(document.scene);
  const name = scene.pointCloud.name;
  scene.pointCloud = {
    name,
    pointCount: 0,
    volume: scene.pointCloud.volume,
    centroid: scene.pointCloud.centroid,
  };
  scene.visibility = {
    ...scene.visibility,
    cad: true,
    sourceMesh: false,
    pointCloud: false,
    residualHeatmap: false,
  };
  delete scene.fitEvaluation;
  if (scene.selectedObjectId === "point-cloud") {
    delete scene.selectedObjectId;
  }
  for (const mesh of scene.meshes) {
    delete mesh.geometryAsset;
    if (mesh.reconstruction) {
      delete mesh.reconstruction.asset;
    }
  }
  for (const object of scene.objects) {
    delete object.surfaceExtraction;
    // Keep the embedded display geometry, without a dependency on an original STEP.
    delete object.importedModel;
  }
  for (const region of scene.regions) {
    delete region.membershipAsset;
    region.sourcePointCount = 0;
    region.eligiblePointCount = 0;
    if (region.membership && region.membership.kind !== "volume") {
      region.membership = {
        kind: "selection",
        items: regionElements(region.membership).filter(
          (item) => item.kind === "components" || item.kind === "mesh-face-mask",
        ),
      };
    }
  }
  return {
    source: {
      kind: "model",
      id: document.source.kind === "model"
        ? document.source.id
        : `${document.source.kind}-${document.source.id}-cad`,
      name,
    },
    scene,
  };
};
