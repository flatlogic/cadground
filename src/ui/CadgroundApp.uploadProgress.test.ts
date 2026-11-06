// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./uploadPolicy", async (importOriginal) => ({
  ...await importOriginal<typeof import("./uploadPolicy")>(),
  loadUploadPolicy: vi.fn().mockResolvedValue({ tier: "local", sceneExtensions: [".glb", ".ply", ".pcd", ".e57", ".las", ".laz", ".zip"], fileExtensions: null, remoteConversion: false }),
}));
import { CadgroundApp, type PointCloudUploadProgress } from "./CadgroundApp";
import { ModelUploadProgress } from "./ModelUploadProgress";

let app: CadgroundApp;
let report: (progress: PointCloudUploadProgress) => void;
let finishUpload: (result: { id: string }) => void;
let failUpload: (error: Error) => void;
let finishOpening: () => void;
let loadScene: ReturnType<typeof vi.fn>;
const panel = () => document.querySelector<HTMLElement>(".model-upload-progress")!;
const progress = () => panel().querySelector("progress")!;
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

beforeEach(() => {
  document.body.innerHTML = `<div id="fixture"><details><summary>File</summary><button id="cloud-file-button"><span>Open / convert…</span></button><input id="cloud-file" type="file"></details><select id="scene-select"></select><div id="main-viewport"></div></div>`;
  const root = document.querySelector<HTMLElement>("#fixture")!;
  const upload = { id: "hotel", source: { name: "Hotel Alba.laz" }, preview: { format: "COPC", pointCount: 100 }, previewUrl: "/preview" };
  loadScene = vi.fn(() => new Promise<void>((resolve) => { finishOpening = resolve; }));
  app = Object.assign(Object.create(CadgroundApp.prototype), {
    root, hubUrl: () => "https://cadground.example/hub/upload-policy", pointCloudUploadRunning: false, sceneSourceLoading: false,
    uploadProgress: new ModelUploadProgress(root.querySelector("#main-viewport")!),
    sceneSource: { kind: "shared-file", id: "survey", name: "Survey" },
    pointCloud: { pointCount: 100 }, userUploads: new Map([["hotel", upload]]),
    renderSceneSourceSelect: vi.fn(), showNotice: vi.fn(),
    requestPointCloudConversion: vi.fn((_file, callback) => {
      report = callback;
      return new Promise<{ id: string }>((resolve, reject) => { finishUpload = resolve; failUpload = reject; });
    }),
    refreshUserUploads: vi.fn().mockResolvedValue(undefined), loadUserUploadEntry: loadScene,
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("model upload progress in the editor", () => {
  it("keeps upload, preparation and opening visible outside the closed File menu until the scene loads", async () => {
    const pending = app.uploadPointCloud(new File([new Uint8Array(1024)], "Hotel Alba.laz"));
    expect(document.querySelector("details")!.open).toBe(false);
    expect(panel().hidden).toBe(false);
    expect(panel().closest("#main-viewport")).not.toBeNull();
    expect(panel().textContent).toContain("Hotel Alba.laz");
    expect(progress().value).toBe(0);
    await tick();
    report({ phase: "uploading", message: "Uploading", percent: 37, loadedBytes: 379, totalBytes: 1024 });
    expect(progress().value).toBe(37);
    expect(panel().textContent).toContain("37%");
    report({ phase: "processing", message: "Preparing", percent: 100 });
    expect(panel().dataset.phase).toBe("processing");
    expect(progress().hasAttribute("value")).toBe(false);
    expect(panel().textContent).not.toContain("100%");
    finishUpload({ id: "hotel" });
    await tick();
    expect(loadScene).toHaveBeenCalled();
    expect(panel().dataset.phase).toBe("loading");
    expect(panel().hidden).toBe(false);
    expect(progress().hasAttribute("value")).toBe(false);
    finishOpening();
    await pending;
    expect(panel().dataset.phase).toBe("complete");
    expect(panel().textContent).toContain("Model ready");
    expect(progress().value).toBe(100);
    expect(document.querySelector<HTMLButtonElement>("#cloud-file-button")!.disabled).toBe(false);
  });

  it("preserves a conversion error until dismissed and allows another upload", async () => {
    const pending = app.uploadPointCloud(new File(["scan"], "bad.laz"));
    const rejected = expect(pending).rejects.toThrow("Conversion unavailable");
    await tick();
    failUpload(new Error("Conversion unavailable"));
    await rejected;
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(panel().hidden).toBe(false);
    expect(panel().dataset.phase).toBe("error");
    expect(panel().textContent).toContain("Conversion unavailable");
    expect(panel().querySelector('[role="alert"]')!.textContent).toContain("Conversion unavailable");
    panel().querySelector<HTMLButtonElement>("button")!.click();
    expect(panel().hidden).toBe(true);
    const retry = app.uploadPointCloud(new File(["scan"], "retry.laz"));
    expect(panel().hidden).toBe(false);
    expect(panel().dataset.phase).toBe("uploading");
    expect(panel().textContent).toContain("retry.laz");
    expect(panel().textContent).not.toContain("Conversion unavailable");
    expect(panel().querySelector<HTMLButtonElement>("button")!.hidden).toBe(true);
    const retryRejected = expect(retry).rejects.toThrow("Offline");
    await tick();
    failUpload(new Error("Offline"));
    await retryRejected;
  });

  it("keeps a filename as text and supports uploads with no computable percentage", async () => {
    const pending = app.uploadPointCloud(new File(["scan"], '<img src=x onerror="alert(1)">.ply'));
    await tick();
    report({ phase: "uploading", message: "Uploading" });
    expect(progress().hasAttribute("value")).toBe(false);
    expect(panel().querySelector("img")).toBeNull();
    expect(panel().textContent).toContain("<img src=x");
    const rejected = expect(pending).rejects.toThrow("Offline");
    await tick();
    failUpload(new Error("Offline"));
    await rejected;
  });

  it("reports a failed scene load instead of announcing that conversion alone means ready", async () => {
    loadScene.mockRejectedValue(new Error("The scene preview could not be loaded"));
    const callback = vi.fn();
    const pending = app.uploadPointCloud(new File(["scan"], "hotel.ply"), callback);
    const rejected = expect(pending).rejects.toThrow("scene preview");
    await tick();
    finishUpload({ id: "hotel" });
    await rejected;
    expect(panel().dataset.phase).toBe("error");
    expect(panel().textContent).not.toContain("Model ready");
    expect(callback.mock.calls.map(([event]) => event.phase)).toEqual(["uploading", "loading"]);
    expect(document.querySelector<HTMLInputElement>("#cloud-file")!.disabled).toBe(false);
  });
});
