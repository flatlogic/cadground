// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { parseSceneExport } from "../persistence/sceneExchange";
import { CadgroundApp } from "./CadgroundApp";

interface ExportApp {
  root: HTMLElement;
  engine: CadgroundEngine;
  template(): string;
  bindControls(): void;
  exportCurrentScene(format?: "json"): Promise<void>;
  importSceneFile(file: File): Promise<void>;
  showNotice: ReturnType<typeof vi.fn>;
}

let app: ExportApp;
let saved: BrowserSceneDocument;
let blobs: NodeBlob[];
let downloads: string[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  const engine = new CadgroundEngine();
  engine.addShape("box", { position: [1, 2, 3] });
  saved = {
    source: { kind: "shared-file", id: "tower", name: "Tower.laz" },
    scene: {
      ...engine.snapshot(), coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
      pointCloud: { name: "Tower", pointCount: 215_356_646, centroid: [0, 0, 0],
        volume: { kind: "obb", center: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [10, 10, 20] } },
    },
  };
  const root = document.createElement("div");
  app = Object.assign(Object.create(CadgroundApp.prototype), {
    root, engine, workspaceId: "tower", pointCloud: saved.scene.pointCloud, sceneSource: saved.source,
    getBrowserSceneDocument: () => saved, showNotice: vi.fn(),
    hubUrl: (path: string) => `http://localhost:5174${path}?workspace=tower`,
    stopCopcStream: vi.fn(), hidePointPick: vi.fn(), rememberActiveScene: vi.fn(),
    setRegionInputVolumeDefaults: vi.fn(), renderSceneSourceSelect: vi.fn(), updateSceneUrl: vi.fn(),
    resetSharedWorkspaceHistory: vi.fn(), resetWorkspaceHistory: vi.fn(), notifySessionChange: vi.fn(),
    viewer: { clearPointCloud: vi.fn(), setSourceMesh: vi.fn(), fitScene: vi.fn() },
  }) as ExportApp;
  root.innerHTML = app.template();
  app.bindControls();
  blobs = [];
  downloads = [];
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    blobs.push(blob as unknown as NodeBlob);
    return "blob:export";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  });
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("scene downloads", () => {
  it("downloads portable editable CAD from File even when the geometry selector is GLB, then imports without the scan", async () => {
    const selector = app.root.querySelector<HTMLSelectElement>("#export-format")!;
    expect(selector.value).toBe("json");
    expect(app.root.querySelector<HTMLSelectElement>("#export-scope")!.disabled).toBe(true);
    selector.value = "glb";
    selector.dispatchEvent(new Event("change"));
    expect(app.root.querySelector<HTMLSelectElement>("#export-scope")!.disabled).toBe(false);
    app.root.querySelector<HTMLButtonElement>("#download-cadground")!.click();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(downloads[0]).toMatch(/\.cadground\.json$/);
    const text = await blobs[0]!.text();
    const exported = parseSceneExport(text);
    expect(exported.document.source.kind).toBe("model");
    expect(exported.document.scene.shapes).toEqual(JSON.parse(JSON.stringify(saved.scene.shapes)));
    app.engine = new CadgroundEngine();
    await app.importSceneFile({ text: async () => text } as File);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(app.engine.snapshot().shapes[0]!.position).toEqual([1, 2, 3]);
    expect(app.showNotice).toHaveBeenLastCalledWith("Imported 0 objects and 1 CAD components.");
  });

  it("requests CAD-only GLB explicitly and restores the controls after a server error", async () => {
    app.root.querySelector<HTMLSelectElement>("#export-format")!.value = "glb-cad";
    fetchMock.mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
    await app.exportCurrentScene();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ format: "glb", scope: "visible", includeSource: false });
    expect(downloads[0]).toMatch(/\.glb$/);
    app.root.querySelector<HTMLSelectElement>("#export-format")!.value = "glb";
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "Choose CAD only (.glb)." }), { status: 422 }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await app.exportCurrentScene();
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).includeSource).toBe(true);
    expect(app.showNotice).toHaveBeenLastCalledWith("Choose CAD only (.glb).", true, 10_000);
    expect(log).toHaveBeenCalled();
    expect(app.root.querySelector<HTMLButtonElement>("#download-cadground")!.disabled).toBe(false);
    expect(app.root.querySelector<HTMLButtonElement>("#export-scene")!.disabled).toBe(false);
  });
});
