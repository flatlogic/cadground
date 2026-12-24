import { Matrix4 } from "three";
import { describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { SpatialVolume, Vec3 } from "../core/types";
import { evaluatePreparedFit, prepareFitModel, scanSupport } from "./evaluateFit";
import { EXCLUDED, UNMEASURED, measureScan, measureSurface, pointScope, sampleResidentCloud, type FitSource } from "./heatmap";

const matrix = new Matrix4().toArray();
const box = (center: Vec3, halfExtents: Vec3): SpatialVolume => ({
  kind: "obb", center, halfExtents,
  axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
});

function plane() {
  const engine = new CadgroundEngine();
  const surface = engine.addSurface("plane", { domain: { u: [-1, 1], v: [-1, 1] } });
  return { engine, surface };
}

describe("heatmap distances", () => {
  it("measures every displayed point, including unsampled IDs, with unsigned offsets on either side", () => {
    const { engine, surface } = plane();
    const snapshot = engine.snapshot();
    const model = prepareFitModel(snapshot, { cadSampleLimit: 100 });
    const positions = new Float32Array(31004 * 3);
    positions.set([0, 0, 0.012, 0, 0, -0.035, 0, 0, 0.03, 2, 0, 0], 31000 * 3);
    const { distances, entities } = measureScan(positions, 502123, model, pointScope(snapshot, {}), new Map([[surface.id, 7]]));
    expect(distances[0]).toBe(0);
    expect(distances[31000]).toBeCloseTo(0.012, 6);
    expect(distances[31001]).toBeCloseTo(0.035, 6);
    expect(distances[31002]).toBeCloseTo(0.03, 6);
    expect(distances[31003]).toBeCloseTo(1);
    expect(entities[31003]).toBe(7);
  });

  it("uses the same volume and exact membership for display, sample, and support", () => {
    const { engine } = plane();
    engine.addRegion(box([0.3, 0, 0], [0.01, 0.01, 0.01]), 1, 0, "exclude", "Noise");
    const focus = { droneId: "drone-1", volume: box([0, 0, 0], [0.6, 0.6, 0.1]) };
    const snapshot = engine.snapshot();
    const source = {
      cloud: { positions: new Float32Array([0,0,0, 0.1,0,0, 0.2,0,0, 0.3,0,0, 1,0,0]), matrix },
      excludedPoints: new Uint8Array([0b00010]),
      focusedPoints: new Uint8Array([0b11011]),
    };
    const model = prepareFitModel(snapshot, {}, focus);
    const scope = pointScope(snapshot, source, focus);
    const { distances } = measureScan(source.cloud.positions, 0, model, scope, new Map());
    expect([...distances]).toEqual([0, EXCLUDED, UNMEASURED, EXCLUDED, UNMEASURED]);
    const cloud = sampleResidentCloud(source, model, scope);
    expect(cloud.sourceIndices).toEqual([0]);
    expect(cloud.supportPoints).toEqual([[0, 0, 0]]);
    expect(cloud.excludedPoints).toBe(2);
    expect(cloud.outsideFocusPoints).toBe(2);
  });

  it("uses transformed source triangles in the worker and keeps local model samples out of the saved result", () => {
    const { engine, surface } = plane();
    const snapshot = engine.snapshot();
    const cloud = {
      positions: new Float32Array([-1,-1,0, 1,-1,0, 1,1,0, -1,1,0]),
      indices: new Uint16Array([0,1,2, 0,2,3]),
      matrix: new Matrix4().makeTranslation(0, 0, 0.012).toArray(),
    };
    const source: FitSource = { cloud, meshes: [cloud] };
    const model = prepareFitModel(snapshot, { cadSampleLimit: 400 });
    const sampled = sampleResidentCloud(source, model, pointScope(snapshot, source));
    const analysis = evaluatePreparedFit(sampled, model);
    expect(analysis.result.distanceMethod.cadToCloud).toBe("source-triangles");
    expect(analysis.result.cadToCloud.p95).toBe(0.012);
    expect(analysis.result.cloudToCad.coverage).toBe(1);
    expect(analysis.cadSamples[0]!.entityId).toBe(surface.id);
    expect(analysis.cadSamples.length).toBe(analysis.cadResiduals.length);
    expect(analysis.cadResiduals[0]).toBeCloseTo(0.012, 6);
    expect(analysis.result).not.toHaveProperty("cadResiduals");
  });

  it("shows a poorly supported interior even if all corners of one component match", () => {
    const { engine, surface } = plane();
    const model = prepareFitModel(engine.snapshot());
    const points: Vec3[] = [[0,0,0], [1,0,0], [0,1,0]];
    const support = scanSupport({ points, sourceIndices: [0,1,2], totalPoints: 3 });
    const { distances, faceIds } = measureSurface({
      id: surface.id, matrix, depth: 6, positions: new Float32Array(points.flat()), faceIds: [17],
    }, model, support);
    expect(distances.length).toBeGreaterThan(3);
    expect(Math.min(...distances)).toBe(0);
    expect(Math.max(...distances)).toBeGreaterThan(0.5);
    expect(new Set(faceIds)).toEqual(new Set([17]));
  });

  it("invalidates both the score and active layer on model edits", () => {
    const { engine } = plane();
    const fit = evaluatePreparedFit({ points: [[0,0,0]], sourceIndices: [0], totalPoints: 1 },
      prepareFitModel(engine.snapshot(), { cadSampleLimit: 100 }));
    engine.setFitEvaluation(fit.result);
    engine.setVisibility({ residualHeatmap: true });
    engine.addShape("sphere");
    expect(engine.snapshot().fitEvaluation).toBeUndefined();
    expect(engine.snapshot().visibility.residualHeatmap).toBe(false);
  });
});

it("reports an empty or excluded model before requesting a progressive sample", async () => {
  const postMessage = vi.fn();
  const worker = { postMessage, onmessage: (_event: { data: object }) => {} };
  vi.stubGlobal("self", worker);
  try {
    await import("./heatmap.worker");
    const { engine } = plane();
    const start = { kind: "start", source: {}, options: {}, requireModel: true };
    worker.onmessage({ data: { ...start, snapshot: new CadgroundEngine().snapshot() } });
    worker.onmessage({ data: { ...start, snapshot: engine.snapshot(),
      focus: { droneId: "drone-1", volume: box([20, 20, 20], [1, 1, 1]) } } });
    expect(postMessage.mock.calls.map(([reply]) => reply)).toEqual([
      { kind: "error", message: expect.stringContaining("No eligible model") },
      { kind: "error", message: expect.stringContaining("No eligible model") },
    ]);
    worker.onmessage({ data: { ...start, snapshot: engine.snapshot() } });
    expect(postMessage.mock.calls[2]![0]).toEqual({ kind: "sample" });
  } finally {
    vi.unstubAllGlobals();
  }
});
