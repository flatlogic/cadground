// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../clouds/CopcPointCloudStream", () => ({ CopcPointCloudStream: class {} }));

import { CadgroundApp } from "./CadgroundApp";
import { CodexChat } from "./CodexChat";
import { WorkspaceFiles } from "./WorkspaceFiles";
import { browserUrlForWorkspace, urlForWorkspace } from "../workspaces";
import { sessionHubWebSocketUrl } from "../runtimeUrls";
import type { BrowserSceneSource } from "../bridge/protocol";

const selector = "11111111-1111-4111-8111-111111111111";
const prefix = "/o/o0123456789ab/";
const originalUrl = window.location.href;
let chat: CodexChat | undefined;
let files: WorkspaceFiles | undefined;
afterEach(() => {
  chat?.dispose();
  files?.dispose();
  chat = undefined;
  files = undefined;
  window.history.replaceState(null, "", originalUrl);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("browser editor session routing", () => {
  it("uses this editor session for SSE, reopened chat file downloads and Files previews", async () => {
    window.history.replaceState(null, "", `${prefix}?workspace=default&scene=upload%3Ascan-1&editorSession=${selector}`);
    vi.stubEnv("BASE_URL", prefix);
    const streams: string[] = [];
    vi.stubGlobal("EventSource", class {
      constructor(readonly url: string) { streams.push(url); }
      addEventListener() {}
      close() {}
    });
    document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
    const hosts = { workspaceId: "default", launcherHost: document.querySelector<HTMLElement>("#launcher")!, panelHost: document.querySelector<HTMLElement>("#panel")!, onOpen: vi.fn() };
    chat = new CodexChat({ ...hosts, uploadPointCloud: vi.fn() });
    const events = new URL(streams[0]!);
    expect(events.searchParams.getAll("editorSession")).toEqual([selector]);
    expect(events.searchParams.get("workspace")).toBe("default");
    expect(events.searchParams.get("scene")).toBe("upload:scan-1");
    const content = (chat as unknown as { messageItem(role: string, text: string): HTMLElement })
      .messageItem("assistant", `[Report](<${window.location.origin}${prefix}hub/project-files/content?path=outputs%2Freport.pdf&workspace=old&editorSession=another-session>)`);
    const download = new URL(content.querySelector<HTMLAnchorElement>("a")!.href);
    expect(download.searchParams.getAll("editorSession")).toEqual([selector]);
    expect(download.searchParams.get("path")).toBe("outputs/report.pdf");
    expect(download.searchParams.get("workspace")).toBe("default");
    expect(download.searchParams.get("download")).toBe("1");

    const savedImage = (chat as unknown as { messageItem(role: string, text: string): HTMLElement })
      .messageItem("assistant", `![View](<${window.location.origin}${prefix}hub/project-files/content?path=outputs%2Fview.png&workspace=old&editorSession=another-session>)\n![External](https://other.example/view.png)`);
    const savedImages = savedImage.querySelectorAll<HTMLImageElement>("img");
    const privateImage = new URL(savedImages[0]!.src);
    expect(privateImage.searchParams.getAll("editorSession")).toEqual([selector]);
    expect(privateImage.searchParams.get("workspace")).toBe("default");
    expect(privateImage.searchParams.get("path")).toBe("outputs/view.png");
    expect(savedImages[1]!.src).toBe("https://other.example/view.png");

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, path: "", entries: [{ path: "project/files/photo.png", name: "photo.png", kind: "file", byteLength: 12, modifiedAt: "2026-10-22T12:00:00Z", canDelete: true }], uploadsPath: "project/files", outputsPath: "project/outputs" })));
    vi.stubGlobal("fetch", fetchMock);
    files = new WorkspaceFiles(hosts);
    files.open();
    await vi.waitFor(() => expect(document.querySelector(".workspace-files-entry")).not.toBeNull());
    document.querySelector<HTMLButtonElement>(".workspace-files-entry")!.click();
    const image = new URL(document.querySelector<HTMLImageElement>("#files-preview-content img")!.src);
    const fileDownload = new URL(document.querySelector<HTMLAnchorElement>("#files-download")!.href);
    for (const url of [new URL(fetchMock.mock.calls[0]![0]), image, fileDownload]) {
      expect(url.searchParams.getAll("editorSession")).toEqual([selector]);
      expect(url.searchParams.get("workspace")).toBe("default");
    }
  });

  it("keeps the selector through scene changes, project navigation and private conversion URLs", () => {
    window.history.replaceState(null, "", `${prefix}?workspace=default&editorSession=${selector}`);
    vi.stubEnv("BASE_URL", prefix);
    const app = Object.assign(Object.create(CadgroundApp.prototype), {
      workspaceId: "default", sceneSource: { kind: "shared-file", id: "scan-1", name: "scan.ply" },
    }) as { hubUrl(path: string): string; updateSceneUrl(source: BrowserSceneSource): void };
    app.updateSceneUrl({ kind: "shared-file", id: "scan-2", name: "next.ply" });
    const pageUrl = new URL(window.location.href);
    expect(pageUrl.searchParams.getAll("editorSession")).toEqual([selector]);
    expect(pageUrl.searchParams.get("scene")).toBe("upload:scan-2");
    const reload = browserUrlForWorkspace(window.location.href, "default");
    window.history.replaceState(null, "", reload);
    expect(new URL(reload).searchParams.getAll("editorSession")).toEqual([selector]);
    const conversion = new URL(app.hubUrl("/conversions/scan-1/preview?editorSession=stale"));
    expect(conversion.searchParams.getAll("editorSession")).toEqual([selector]);
    expect(conversion.searchParams.get("workspace")).toBe("default");
    expect(conversion.searchParams.get("scene")).toBe("upload:scan-1");
    const websocket = new URL(urlForWorkspace(sessionHubWebSocketUrl(), "default"));
    expect(websocket.searchParams.getAll("editorSession")).toEqual([selector]);
    expect(websocket.searchParams.get("workspace")).toBe("default");
  });
});
