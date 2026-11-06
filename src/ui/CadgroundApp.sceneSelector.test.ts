// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSceneSource } from "../bridge/protocol";
import type { PointCloudConversionCatalogEntry } from "../conversion/types";
import { CadgroundApp } from "./CadgroundApp";

interface SelectorApp {
  root: HTMLElement;
  sceneSource: BrowserSceneSource;
  pointCloud: { name: string };
  userUploads: Map<string, PointCloudConversionCatalogEntry>;
  savedSceneSources: Map<string, string>;
  sceneSourceLoading: boolean;
  pointCloudUploadRunning: boolean;
  renderSceneSourceSelect(): void;
  refreshUserUploads(): Promise<void>;
  selectProjectScene(value: string): Promise<void>;
  openInitialScene(value: string): Promise<void>;
  uploadPointCloud(file: File): Promise<unknown>;
  loadExample: ReturnType<typeof vi.fn>;
  showNotice: ReturnType<typeof vi.fn>;
}

const conversion = (id: string, name: string, status = "ready", demoName?: string) => ({
  id, status, source: { name, format: "PLY" },
  preview: { name }, previewUrl: `/conversions/${id}/preview`,
  ...(demoName ? { projectDemo: { name: demoName } } : {}),
}) as unknown as PointCloudConversionCatalogEntry;
let app: SelectorApp;
let select: HTMLSelectElement;
const choices = () => [...select.options].map(({ value, text }) => [value, text]);

beforeEach(() => {
  document.body.innerHTML = '<div id="fixture"><select id="scene-select"></select><button id="cloud-file-button"></button><input id="cloud-file" type="file"></div>';
  app = Object.assign(Object.create(CadgroundApp.prototype), {
    root: document.querySelector("#fixture")!,
    sceneSource: { kind: "shared-file", id: "chair", name: "Chair" },
    pointCloud: { name: "Chair" }, userUploads: new Map(), savedSceneSources: new Map(),
    sceneSourceLoading: false, pointCloudUploadRunning: false,
    loadExample: vi.fn(), showNotice: vi.fn(),
    hubUrl: (path: string) => `http://127.0.0.1:5174${path}?workspace=fixture`,
  }) as SelectorApp;
  select = document.querySelector("#scene-select")!;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("project scene source selector", () => {
  it("lists only this workspace's ready conversions and uses the copied demo name", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, conversions: [
      conversion("chair", "cloud.ply", "ready", "Wooden chair"),
      conversion("survey", "My survey.ply"), conversion("pending", "Pending.ply", "processing"),
      { ...conversion("missing", "Missing.ply"), previewUrl: undefined },
    ] })));
    vi.stubGlobal("fetch", fetchMock);
    await app.refreshUserUploads();
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:5174/conversions?workspace=fixture");
    expect(choices()).toEqual([["upload:chair", "Wooden chair"], ["upload:survey", "My survey.ply"]]);
    expect(select.value).toBe("upload:chair");
  });

  it("restores saved builtins after reloading directly into an uploaded scene", async () => {
    app.sceneSource = { kind: "shared-file", id: "hotel", name: "Hotel Alba" };
    app.pointCloud.name = "Hotel Alba";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true, conversions: [conversion("hotel", "Hotel Alba.laz")],
      savedScenes: [{ value: "starter-chair", name: "Chair" }, { value: "e1", name: "E1" }],
    }))));
    await app.refreshUserUploads();
    expect(choices()).toEqual([["starter-chair", "Chair"], ["e1", "E1"], ["upload:hotel", "Hotel Alba.laz"]]);
    expect(select.value).toBe("upload:hotel");
  });

  it("keeps a legacy source visible without adding the global demo catalog", () => {
    app.sceneSource = { kind: "shared-file", id: "legacy", name: "Original scan" };
    app.pointCloud.name = "Original scan";
    app.userUploads.set("survey", conversion("survey", "Survey.ply"));
    app.renderSceneSourceSelect();
    expect(choices()).toEqual([["upload:survey", "Survey.ply"], ["upload:legacy", "Original scan"]]);
    expect(select.value).toBe("upload:legacy");
  });

  it("retains an existing project's initial builtin when opening another project file", async () => {
    app.loadExample.mockImplementation(async () => {
      app.sceneSource = { kind: "builtin", id: "gabled-building" };
      app.pointCloud.name = "Gabled house";
    });
    await app.openInitialScene("gabled-building");
    app.sceneSource = { kind: "shared-file", id: "survey", name: "Survey.ply" };
    app.pointCloud.name = "Survey.ply";
    app.userUploads.set("survey", conversion("survey", "Survey.ply"));
    app.renderSceneSourceSelect();
    expect(choices()).toEqual([["gabled-building", "Gabled house"], ["upload:survey", "Survey.ply"]]);
  });

  it("blocks overlapping source changes and uploads until the selected scene finishes loading", async () => {
    let finish!: () => void;
    app.loadExample.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const loading = app.selectProjectScene("upload:survey");
    expect(select.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("#cloud-file-button")!.disabled).toBe(true);
    expect(select.getAttribute("aria-busy")).toBe("true");
    await app.selectProjectScene("upload:other");
    await expect(app.uploadPointCloud(new File(["scan"], "scan.ply"))).rejects.toThrow("Another scene");
    expect(app.loadExample).toHaveBeenCalledTimes(1);
    app.sceneSource = { kind: "shared-file", id: "survey", name: "Survey.ply" };
    app.pointCloud.name = "Survey.ply";
    finish();
    await loading;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("upload:survey");
    expect(select.getAttribute("aria-busy")).toBe("false");
  });

  it("returns to the actual scene and reports a failed load", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    app.loadExample.mockRejectedValue(new Error("Preview unavailable"));
    await app.selectProjectScene("upload:broken");
    expect(select.value).toBe("upload:chair");
    expect(select.disabled).toBe(false);
    expect(app.showNotice).toHaveBeenCalledWith("Preview unavailable", true);
    expect(log).toHaveBeenCalled();
  });

  it("keeps the current source and catalog when refreshing fails", async () => {
    app.userUploads.set("chair", conversion("chair", "Chair"));
    app.renderSceneSourceSelect();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, error: "Catalog unavailable" }), { status: 503 })));
    await expect(app.refreshUserUploads()).rejects.toThrow("Catalog unavailable");
    expect(choices()).toEqual([["upload:chair", "Chair"]]);
    expect(select.value).toBe("upload:chair");
  });
});
