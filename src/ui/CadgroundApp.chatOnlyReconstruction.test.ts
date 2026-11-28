// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { CadgroundApp } from "./CadgroundApp";
import { CodexChat } from "./CodexChat";

class EventStream {
  static current: EventStream;
  private listeners = new Map<string, (event: { data: string }) => void>();
  constructor() { EventStream.current = this; }
  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    this.listeners.set(type, listener);
  }
  close(): void {}
  open(): void { this.listeners.get("open")?.({ data: "" }); }
  notify(method: string, params: object): void {
    this.listeners.get("message")?.({ data: JSON.stringify({ kind: "notification", method, params }) });
  }
}

interface Editor {
  template(): string;
  bindControls(): void;
}
let app: CadgroundApp;
let editor: Editor;
let engine: CadgroundEngine;
let root: HTMLElement;
let chat: CodexChat | undefined;

beforeEach(() => {
  document.body.innerHTML = '<div id="editor"></div>';
  root = document.querySelector<HTMLElement>("#editor")!;
  engine = new CadgroundEngine();
  app = Object.assign(Object.create(CadgroundApp.prototype), {
    root, engine, workspaceId: "default", startScreen: false, poissonRunning: false,
    viewer: { discardPictureGeometry: vi.fn(), exportIndexedPointCloudMesh: vi.fn(),
    sourceGeometrySummary: vi.fn(() => ({ pointCount: 3, faceCount: 1, topologyKey: "fixture" })),
      exportPointCloudPositions: vi.fn(() => ({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]), sourcePointCount: 3, eligiblePointCount: 3 })) },
    pointCloud: { name: "Scan", pointCount: 3 }, sceneSource: { kind: "builtin", id: "demo" },
    traceRows: new Map(), pictures: new Map(), pictureKeys: new Set(),
    showNotice: vi.fn(), selectMesh: vi.fn(), captureFromButton: vi.fn(),
  });
  editor = app as unknown as Editor;
  root.innerHTML = editor.template();
});
afterEach(() => { chat?.dispose(); chat = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("chat-only reconstruction", () => {
  it("removes standalone launches and resume controls while keeping Tools functional", () => {
    expect(root.querySelector('[data-menu-target="reconstruct-ai"]')).toBeNull();
    expect(root.querySelector('#reconstruct-ai, #reconstruction-instructions, #reconstruction-qa-depth')).toBeNull();
    expect(root.querySelector('[data-menu-target="experimental-poisson"], #experimental-poisson, #poisson-region')).toBeNull();
    expect(root.querySelector('#pause-reconstruction, #resume-reconstruction, #stop-reconstruction')).toBeNull();
    expect(() => editor.bindControls()).not.toThrow();
    const tools = [...root.querySelectorAll("details")].find(group => group.querySelector("summary")?.textContent === "Tools")!;
    tools.open = true;
    tools.dispatchEvent(new Event("toggle"));
    const picture = tools.querySelector<HTMLButtonElement>('[data-menu-target="take-picture"]')!;
    expect(picture.disabled).toBe(false);
    picture.click();
    expect(tools.open).toBe(false);
    expect(root.querySelector('#take-picture')).not.toBeNull();
  });

  it("can display a saved reconstruction report and reset history without launch form elements", () => {
    root.querySelector('.reconstruction-launch')?.remove();
    root.querySelector('#reconstruction-controls')?.remove();
    expect(() => app.recordReconstructionRun({
      id: "saved", status: "running", model: "fixture", message: "Saved progress", startedAt: "2026-10-22T00:00:00Z",
    } as Parameters<CadgroundApp["recordReconstructionRun"]>[0])).not.toThrow();
    expect(root.querySelector('#reconstruction-message')!.textContent).toBe("Saved progress");
    expect(() => app.resetWorkspaceHistory()).not.toThrow();
    expect(root.querySelector<HTMLElement>('#reconstruction-run')!.hidden).toBe(true);
  });

  it("submits a reconstruction message through the chat and renders its streamed result", async () => {
    vi.stubGlobal("EventSource", EventStream);
    const turn = { id: "turn", status: "inProgress", items: [], error: null };
    const thread = { id: "thread", name: "Reconstruction", turns: [], preview: "", status: { type: "active" } };
    const posts: Array<{ path: string; body: { message: string } }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      const path = new URL(url).pathname;
      if (options?.method === "POST") {
        posts.push({ path, body: JSON.parse(options.body as string) });
        return Response.json({ ok: true, thread, turn }, { status: 201 });
      }
      return Response.json({ ok: true, data: [], nextCursor: null });
    }));
    chat = new CodexChat({ workspaceId: "default", launcherHost: root.querySelector('#codex-chat-launcher-host')!,
      panelHost: root.querySelector('#codex-chat-panel-host')!, onOpen: vi.fn(), uploadPointCloud: vi.fn() });
    root.querySelector<HTMLButtonElement>('#toggle-agent-dock')!.click();
    EventStream.current.open();
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('#codex-chat-send')!.disabled).toBe(false));
    const input = root.querySelector<HTMLTextAreaElement>('#codex-chat-input')!;
    input.value = "Reconstruct the scan as editable CAD";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ path: "/codex/threads", body: { message: "Reconstruct the scan as editable CAD" } });
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('#codex-chat-stop')!.hidden).toBe(false));
    const answer = { id: "answer", type: "agentMessage", text: "The editable CAD is ready." };
    EventStream.current.notify("item/completed", { threadId: "thread", turnId: "turn", item: answer });
    EventStream.current.notify("turn/completed", { threadId: "thread", turn: { ...turn, status: "completed", items: [answer] } });
    expect(root.querySelector('#codex-chat-messages')!.textContent).toContain(answer.text);
    expect(root.querySelector<HTMLButtonElement>('#codex-chat-stop')!.hidden).toBe(true);
  });

  it("keeps point-cloud reconstruction callable by the agent without UI launch controls", async () => {
    root.querySelector('.reconstruction-launch')?.remove();
    root.querySelector('#poisson-region')?.remove();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: false, error: "Poisson unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(app.reconstructPoisson()).rejects.toThrow("Poisson unavailable");
    expect(new URL(fetchMock.mock.calls[0]![0]).pathname).toBe("/experimental/poisson");
  });

  it("keeps source-topology reconstruction callable by the agent without UI launch controls", async () => {
    root.querySelector('.reconstruction-launch')?.remove();
    root.querySelector('#poisson-region')?.remove();
    const volume = { kind: "obb" as const, center: [0,0,0] as [number,number,number],
      axes: [[1,0,0],[0,1,0],[0,0,1]] as [[number,number,number],[number,number,number],[number,number,number]], halfExtents: [1,1,1] as [number,number,number] };
    const region = engine.addRegion(volume, 3, 3, "inspect");
    const viewer = (app as unknown as { viewer: { exportIndexedPointCloudMesh: ReturnType<typeof vi.fn> } }).viewer;
    viewer.exportIndexedPointCloudMesh.mockReturnValue({ vertices: [[0,0,0],[1,0,0],[0,1,0]], faces: [[0,1,2]], statistics: { faceCount: 1 }, warnings: [] });
    const result = await app.reconstructRegion({ regionId: region.id });
    expect(result).toMatchObject({ method: "source-topology", mesh: { reference: false } });
    expect(engine.snapshot().meshes[0]!.faces).toEqual([[0,1,2]]);
  });
});
