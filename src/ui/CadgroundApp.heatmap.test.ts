// @vitest-environment jsdom
import { Group, PointsMaterial } from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { CadgroundSnapshot } from "../core/types";
import { evaluateFit } from "../fit/evaluateFit";
import type { FitReply } from "../fit/heatmap";
import { CadgroundViewer } from "../viewer/CadgroundViewer";
import { CadgroundApp } from "./CadgroundApp";

afterEach(() => vi.unstubAllGlobals());

function controls() {
  const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: (_event: { data: FitReply }) => {} };
  vi.stubGlobal("Worker", class { constructor() { return worker; } });
  document.body.innerHTML = '<div id="editor"></div>';
  const root = document.querySelector<HTMLElement>("#editor")!;
  const engine = new CadgroundEngine();
  engine.addSurface("plane", { domain: { u: [-1, 1], v: [-1, 1] } });
  const viewer = Object.assign(Object.create(CadgroundViewer.prototype), {
    engine, cloudGroup: new Group(), cadGroup: new Group(), sourceMeshGroup: new Group(),
    hasSourceMesh: vi.fn(() => true), getPointCloudPointCount: () => 2,
    pointCloudMaterial: new PointsMaterial(), progressivePointClouds: new Map(),
    syncSourceVisibility: vi.fn(), syncCad: vi.fn(),
  });
  const app = Object.assign(Object.create(CadgroundApp.prototype), {
    root, engine, viewer, workspaceId: "default", startScreen: false, copcStream: {},
    pointCloud: { name: "Scan", pointCount: 2 }, sceneSource: { kind: "builtin", id: "demo" },
    traceRows: new Map(), pictures: new Map(), pictureKeys: new Set(), showNotice: vi.fn(),
  });
  root.innerHTML = app.template();
  app.bindControls();
  engine.subscribe((snapshot: CadgroundSnapshot) => {
    viewer.latestSnapshot = snapshot;
    viewer.syncVisibility(snapshot);
    app.syncHeatmap(snapshot);
    app.renderLayers(snapshot);
  });
  const get = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
  const finish = async () => {
    const analysis = evaluateFit({ points: [[0,0,0.02], [0,0,-0.05]], sourceIndices: [0,1], totalPoints: 2 },
      engine.snapshot(), { ...viewer.heatmap.options, cadSampleLimit: 100 });
    worker.onmessage({ data: { kind: "analysis", analysis } });
    await viewer.heatmap.result;
  };
  return { app, viewer, engine, worker, get, finish };
}

describe("heatmap controls", () => {
  it("remembers a combined scan and explains a missing representation", () => {
    const { get, engine, viewer, app } = controls();
    get("#scan-options").click();
    expect(get("#scan-layers").hidden).toBe(false);
    get("#view-mesh").click();
    expect(engine.snapshot().visibility).toMatchObject({ sourceMesh: true, pointCloud: true });
    get("#view-scan").click();
    expect(engine.snapshot().visibility).toMatchObject({ sourceMesh: false, pointCloud: false });
    get("#view-scan").click();
    expect(engine.snapshot().visibility).toMatchObject({ sourceMesh: true, pointCloud: true });
    viewer.hasSourceMesh.mockReturnValue(false);
    app.renderLayers(engine.snapshot());
    expect(get("#view-mesh").disabled).toBe(true);
    expect(get("#scan-mesh-hint").hidden).toBe(false);
  });

  it("keeps the active view, capture metadata and explicit agent visibility in sync", async () => {
    const { get, engine, viewer, app, worker, finish } = controls();
    get("#toggle-residuals").click();
    expect(engine.snapshot().visibility).toMatchObject({ residualHeatmap: true, pointCloud: true, cad: false });
    expect(viewer.captureFitState().heatmap).toMatchObject({ onModel: false, pending: true });
    await finish();
    expect(get("#heatmap-coverage").textContent).toBe("50.0%");
    expect(viewer.captureFitState().heatmap.pending).toBe(false);
    get("[data-mm='10']").click();
    expect(get("#heatmap-coverage").textContent).toBe("0.0%");
    expect(viewer.captureFitState().fitEvaluation).toBeUndefined();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    get("#heatmap-model").click();
    get("#heatmap-outliers").click();
    expect(viewer.cadGroup.visible).toBe(true);
    expect(viewer.cloudGroup.visible).toBe(false);
    expect(get("#view-scan").getAttribute("aria-pressed")).toBe("false");
    expect(viewer.captureFitState().heatmap).toMatchObject({ onModel: true, tolerance: 0.01, outsideOnly: true });
    const model = engine.snapshot().visibility;
    app.suppressSessionPublish = true;
    engine.setVisibility({ residualHeatmap: false, pointCloud: true, cad: false });
    expect(viewer.captureFitState().heatmap).toBeUndefined();
    engine.setVisibility(model);
    app.suppressSessionPublish = false;
    expect(viewer.captureFitState().heatmap).toMatchObject({ onModel: true, tolerance: 0.01, outsideOnly: true });
    engine.execute({ type: "visibility.set", args: { residualHeatmap: false } });
    expect(viewer.captureFitState().heatmap).toBeUndefined();
    expect(get("#heatmap-panel").hidden).toBe(true);
    expect(get("#toggle-residuals").getAttribute("aria-pressed")).toBe("false");
    get("#toggle-residuals").click();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    get("#view-scan").click();
    expect(engine.snapshot().visibility).toMatchObject({ residualHeatmap: false, pointCloud: false });
    expect(viewer.cloudGroup.visible).toBe(false);
  });

  it("cancels a pending evaluation, surfaces errors, and reports a stale model", async () => {
    const { get, viewer, engine, worker, finish } = controls();
    get("#toggle-residuals").click();
    const fit = viewer.heatmap;
    expect(worker.postMessage.mock.calls[0]![0]).toMatchObject({ kind: "start", requireModel: true });
    get("#heatmap-close").click();
    await expect(fit.result).rejects.toThrow("cancelled");
    expect(fit.controller.signal.aborted).toBe(true);
    expect(engine.snapshot().visibility).toMatchObject({ pointCloud: true, cad: true, residualHeatmap: false });
    get("#toggle-residuals").click();
    worker.onmessage({ data: { kind: "error", message: "No eligible model geometry" } });
    expect(get("#heatmap-status").textContent).toMatch(/No eligible model/);
    expect(engine.snapshot().visibility.residualHeatmap).toBe(false);
    expect(get("#heatmap-retry").hidden).toBe(false);
    get("#heatmap-retry").click();
    await finish();
    viewer.resetHeatmap("The model changed.");
    engine.addShape("sphere");
    expect(get("#heatmap-status").textContent).toMatch(/Recalculate/);
    expect(get("#heatmap-metrics").hidden).toBe(true);
    expect(get("#toggle-residuals").getAttribute("aria-pressed")).toBe("false");
  });

  it("can show a previously hidden agent evaluation with its original tolerance", async () => {
    const { app, worker, engine, get, finish, viewer } = controls();
    const result = app.evaluateFit({ showHeatmap: false, tolerance: 0.015 });
    expect(worker.postMessage.mock.calls[0]![0]).toMatchObject({ kind: "start", requireModel: false });
    await finish();
    await result;
    expect(engine.snapshot().fitEvaluation).toBeDefined();
    expect(get("#heatmap-panel").hidden).toBe(true);
    engine.execute({ type: "visibility.set", args: { pointCloud: false, cad: false } });
    engine.execute({ type: "visibility.set", args: { residualHeatmap: true } });
    expect(viewer.cloudGroup.visible).toBe(true);
    expect(get("#heatmap-scope").textContent).toContain("Whole scene");
    expect(get("#heatmap-mm").valueAsNumber).toBe(15);
    expect(get("#heatmap-coverage").textContent).toBe("0.0%");
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    engine.execute({ type: "visibility.set", args: { pointCloud: false } });
    expect(engine.snapshot().visibility.residualHeatmap).toBe(false);
    expect(viewer.captureFitState().heatmap).toBeUndefined();
  });
});
