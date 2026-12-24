import { evaluatePreparedFit, prepareFitModel, scanSupport, type PointCloudSample } from "./evaluateFit";
import { measureScan, measureSurface, pointScope, sampleResidentCloud, type FitReply, type FitRequest } from "./heatmap";

let model: ReturnType<typeof prepareFitModel>;
let scope: ReturnType<typeof pointScope>;
let support: ReturnType<typeof scanSupport>;
let entityIndices: Map<string, number>;

function reply(message: FitReply, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer });
}

function analyse(cloud: PointCloudSample) {
  support = scanSupport(cloud);
  const analysis = evaluatePreparedFit(cloud, model, support);
  reply({ kind: "analysis", analysis });
}

self.onmessage = ({ data }: MessageEvent<FitRequest>) => {
  try {
    switch (data.kind) {
      case "start": {
        model = prepareFitModel(data.snapshot, data.options, data.focus);
        if (data.requireModel && model.cad.samples.length === 0) {
          throw new Error("No eligible model geometry in this scope. Add a component or change the focus.");
        }
        scope = pointScope(data.snapshot, data.source, data.focus);
        entityIndices = new Map(model.cad.entities.map(({ id }, index) => [id, index]));
        if (data.source.cloud) {
          analyse(sampleResidentCloud(data.source, model, scope));
        } else {
          reply({ kind: "sample" });
        }
        break;
      }
      case "sample":
        analyse(data.cloud);
        break;
      case "model": {
        const surface = measureSurface(data.surface, model, support);
        reply({ kind: "model", surface, key: data.key }, [surface.positions.buffer, surface.distances.buffer]);
        break;
      }
      case "points": {
        const { distances, entities } = measureScan(data.positions, data.start, model, scope, entityIndices);
        reply({ kind: "points", distances, entities }, [distances.buffer, entities.buffer]);
        break;
      }
    }
  } catch (error) {
    reply({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
