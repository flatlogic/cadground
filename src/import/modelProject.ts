import type { BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { parseModelFile, prepareImportedModel } from "./modelImport";

export const createModelProject = async (file: File): Promise<BrowserSceneDocument> => {
  const model = await parseModelFile(file);
  const engine = new CadgroundEngine();
  const imported = prepareImportedModel(model, file.name, `files/${file.name}`, { anchor: "origin" });
  const { object } = engine.addImportedModel(imported);
  engine.setVisibility({ cad: true, pointCloud: false, sourceMesh: false, residualHeatmap: false });
  const volume = object.planningVolume!;
  return {
    source: { kind: "model", id: file.name, name: file.name },
    scene: {
      ...engine.snapshot(),
      coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
      pointCloud: { name: file.name, pointCount: 0, volume, centroid: volume.center },
    },
  };
};
