import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserSceneDocument } from "./protocol";
import { BROWSER_PROTOCOL_VERSION } from "./protocol";
import { AgentBridgeClient } from "./AgentBridgeClient";

class FakeWebSocket extends EventTarget {
  static readonly OPEN = 1;
  readonly sent: string[] = [];
  readyState = 0;

  constructor(readonly url: string) {
    super();
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receive(message: unknown): void {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify(message),
      }),
    );
  }

  send(message: string): void {
    this.sent.push(message);
  }

  close(): void {
    this.readyState = 3;
  }
}

const document = {
  source: { kind: "builtin", id: "cube" },
  scene: {},
} as BrowserSceneDocument;

describe("AgentBridgeClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports ready and accepts hub state only after protocol confirmation", async () => {
    const sockets: FakeWebSocket[] = [];
    class CapturedWebSocket extends FakeWebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    Object.defineProperty(CapturedWebSocket, "OPEN", {
      value: FakeWebSocket.OPEN,
    });
    const sessionStorage = new Map<string, string>();
    vi.stubGlobal("WebSocket", CapturedWebSocket);
    vi.stubGlobal("crypto", { randomUUID: () => "page-1" });
    vi.stubGlobal("window", {
      clearTimeout,
      setTimeout,
      sessionStorage: {
        getItem: (key: string) => sessionStorage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          sessionStorage.set(key, value);
        },
      },
    });
    const onStatusChange = vi.fn();
    let finishBootstrap!: () => void;
    const applied = new Promise<void>((resolve) => { finishBootstrap = resolve; });
    const applyDocument = vi.fn(() => applied);
    const onReady = vi.fn();
    const client = new AgentBridgeClient({
      execute: vi.fn(async () => null),
      getDocument: () => document,
      applyDocument,
      recordTrace: vi.fn(),
      recordPicture: vi.fn(),
      highlightPoints: vi.fn(),
      recordReconstruction: vi.fn(),
      resetWorkspace: vi.fn(),
      onStatusChange,
      onReady,
    });

    client.start();
    const socket = sockets[0]!;
    socket.open();
    expect(onStatusChange).not.toHaveBeenCalled();
    expect(JSON.parse(socket.sent[0]!)).toMatchObject({
      kind: "hello",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      sceneId: "cube",
    });

    socket.receive({
      kind: "session.bootstrap",
      session: { revision: 1, document },
      traces: [],
      pictures: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(applyDocument).not.toHaveBeenCalled();

    socket.receive({
      kind: "protocol.accepted",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
    });
    await vi.waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith(true);
    });
    expect(onReady).not.toHaveBeenCalled();

    socket.receive({
      kind: "session.bootstrap",
      session: { revision: 1, document },
      traces: [],
      pictures: [],
    });
    await vi.waitFor(() => {
      expect(applyDocument).toHaveBeenCalledWith(document);
    });
    expect(onReady).not.toHaveBeenCalled();
    finishBootstrap();
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());

    client.stop();
  });
});

describe("managed command serialization", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("waits for capture restoration, reports its error once, then runs the queued command", async () => {
    const sockets: FakeWebSocket[] = [];
    class CapturedWebSocket extends FakeWebSocket {
      constructor(url: string) { super(url); sockets.push(this); }
    }
    Object.defineProperty(CapturedWebSocket, "OPEN", { value: FakeWebSocket.OPEN });
    vi.stubGlobal("WebSocket", CapturedWebSocket);
    vi.stubGlobal("crypto", { randomUUID: () => "managed-page" });
    vi.stubGlobal("window", { clearTimeout, setTimeout, sessionStorage: { getItem: () => null, setItem: vi.fn() } });
    let finish!: () => void;
    const pendingCapture = new Promise<void>((resolve) => { finish = resolve; });
    let visibilityRestored = true;
    const execute = vi.fn(async () => {
      if (execute.mock.calls.length === 1) {
        visibilityRestored = false;
        try { await pendingCapture; throw new Error("PNG capture failed"); }
        finally { visibilityRestored = true; }
      }
      expect(visibilityRestored).toBe(true);
      return "second command completed";
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new AgentBridgeClient({
      managedToken: "private-managed-token", execute, getDocument: () => document,
      applyDocument: vi.fn(async () => {}), recordTrace: vi.fn(), recordPicture: vi.fn(),
      highlightPoints: vi.fn(), recordReconstruction: vi.fn(), resetWorkspace: vi.fn(), onStatusChange: vi.fn(),
    });
    try {
      client.start();
      const socket = sockets[0]!;
      socket.open();
      socket.receive({ kind: "protocol.accepted", protocolVersion: BROWSER_PROTOCOL_VERSION });
      socket.receive({ kind: "request", id: "capture", command: { type: "viewport.getUserViewpoint", args: { includePicture: true } } });
      socket.receive({ kind: "request", id: "next", command: { type: "scene.get" } });
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      expect(visibilityRestored).toBe(false);
      finish();
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(socket.sent).toHaveLength(3));
      expect(socket.sent.slice(1).map((value) => JSON.parse(value))).toEqual([
        { kind: "response", id: "capture", ok: false, error: "PNG capture failed" },
        { kind: "response", id: "next", ok: true, result: "second command completed" },
      ]);
      expect(log).not.toHaveBeenCalled();
    } finally {
      finish();
      client.stop();
      log.mockRestore();
    }
  });
});

describe("saving scene changes", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  async function editor() {
    const sockets: FakeWebSocket[] = [];
    class CapturedWebSocket extends FakeWebSocket {
      constructor(url: string) { super(url); sockets.push(this); }
    }
    Object.defineProperty(CapturedWebSocket, "OPEN", { value: FakeWebSocket.OPEN });
    vi.stubGlobal("WebSocket", CapturedWebSocket);
    vi.stubGlobal("window", { clearTimeout, setTimeout, sessionStorage: { getItem: () => "test-page", setItem: vi.fn() } });
    let current = { source: { kind: "builtin", id: "demo" }, scene: { meshes: [], camera: { position: [0, 0, 0] } } } as unknown as BrowserSceneDocument;
    const onSaveError = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new AgentBridgeClient({
      execute: vi.fn(), getDocument: () => current,
      applyDocument: async value => { current = value; },
      recordTrace: vi.fn(), recordPicture: vi.fn(), highlightPoints: vi.fn(), recordReconstruction: vi.fn(),
      resetWorkspace: vi.fn(), onStatusChange: vi.fn(), onSaveError,
    });
    client.start();
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ kind: "protocol.accepted", protocolVersion: BROWSER_PROTOCOL_VERSION });
    socket.receive({ kind: "session.bootstrap", session: { revision: 1, document: current }, traces: [], pictures: [] });
    await new Promise(resolve => setTimeout(resolve, 0));
    return { client, socket, onSaveError, log, current: () => current, change: (x: number) => {
      current = structuredClone(current); current.scene.camera.position = [x, 0, 0]; client.publishScene(current);
    } };
  }

  it("reports failed persistence and allows another save at the in-memory revision", async () => {
    const e = await editor();
    try {
      e.change(1);
      e.socket.receive({ kind: "scene.saveFailed", revision: 2, error: "Scene changes were not saved." });
      await vi.waitFor(() => expect(e.onSaveError).toHaveBeenCalledWith("Scene changes were not saved."));
      expect(e.current().scene.camera.position).toEqual([1, 0, 0]);
      e.change(2);
      expect(JSON.parse(e.socket.sent[2]!)).toMatchObject({ kind: "scene.patch", baseRevision: 2 });
    } finally { e.client.stop(); }
  });

  it("coalesces rapid changes and sends the next edit at the acknowledged revision", async () => {
    const e = await editor();
    try {
      e.change(1); e.change(2); e.change(3);
      expect(e.socket.sent).toHaveLength(2);
      expect(JSON.parse(e.socket.sent[1]!)).toMatchObject({ kind: "scene.patch", baseRevision: 1 });
      e.socket.receive({ kind: "scene.saved", revision: 2 });
      await vi.waitFor(() => expect(e.socket.sent).toHaveLength(3));
      expect(JSON.parse(e.socket.sent[2]!)).toMatchObject({ baseRevision: 2, document: { scene: { camera: { position: [3, 0, 0] } } } });
      e.socket.receive({ kind: "scene.saved", revision: 3 });
      await new Promise(resolve => setTimeout(resolve, 0));
      e.change(4);
      expect(JSON.parse(e.socket.sent[3]!)).toMatchObject({ baseRevision: 3 });
      expect(e.onSaveError).not.toHaveBeenCalled();
    } finally { e.client.stop(); }
  });

  it("restores the winning edit, explains the conflict and does not replay queued changes", async () => {
    const e = await editor();
    try {
      e.change(1); e.change(2);
      const saved = structuredClone(e.current()); saved.scene.camera.position = [9, 8, 7];
      e.socket.receive({ kind: "scene.conflict", session: { revision: 4, document: saved }, error: "Another editor saved. Your changes were not saved." });
      await vi.waitFor(() => expect(e.onSaveError).toHaveBeenCalledOnce());
      expect(e.current()).toEqual(saved);
      expect(e.socket.sent).toHaveLength(2);
      e.change(10);
      expect(JSON.parse(e.socket.sent[2]!)).toMatchObject({ baseRevision: 4 });
    } finally { e.client.stop(); }
  });

  it("reports disconnected edits instead of silently claiming a save", async () => {
    const e = await editor();
    e.client.stop();
    e.change(3);
    expect(e.onSaveError).toHaveBeenCalledWith(expect.stringContaining("not saved"));
    expect(e.socket.sent).toHaveLength(1);
  });
});
