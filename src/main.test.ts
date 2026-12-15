import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSceneDocument, BrowserSceneSource } from "./bridge/protocol";
import { BROWSER_PROTOCOL_VERSION } from "./bridge/protocol";

const fixture = vi.hoisted(() => ({
  order: [] as string[],
  source: { kind: "builtin", id: "demo" } as BrowserSceneSource,
  openScene: vi.fn(),
  refreshBinding: vi.fn(),
  openChat: vi.fn(),
  sceneChanged: undefined as ((document: BrowserSceneDocument) => void) | undefined,
  applyDocument: undefined as ((document: BrowserSceneDocument) => Promise<void>) | undefined,
  ready: undefined as (() => void) | undefined,
  helloSource: undefined as BrowserSceneSource | undefined,
  eventScene: undefined as string | null | undefined,
}));

vi.mock("./ui/chatResize", () => ({ enableChatResize: vi.fn(() => vi.fn()) }));
vi.mock("./core/CadgroundEngine", () => ({ CadgroundEngine: class {} }));
vi.mock("./ui/CadgroundApp", () => ({
  CadgroundApp: class {
    async openInitialScene(scene: string): Promise<void> {
      fixture.order.push("open-scene");
      fixture.openScene(scene);
      fixture.source = scene.startsWith("upload:")
        ? { kind: "shared-file", id: scene.slice(7), name: "scan.ply" }
        : { kind: "builtin", id: scene };
      window.location.href = `https://cadground.example/?workspace=default&scene=${encodeURIComponent(scene)}`;
    }
    getBrowserSceneDocument(): BrowserSceneDocument {
      return { source: fixture.source } as BrowserSceneDocument;
    }
    async applyBrowserSceneDocument(document: BrowserSceneDocument): Promise<void> {
      fixture.order.push("apply-document");
      fixture.source = document.source;
    }
    setSessionChangeListener(listener: (document: BrowserSceneDocument) => void): void {
      fixture.sceneChanged = listener;
    }
    setPictureListener(): void {}
  },
}));
vi.mock("./ui/CodexChat", () => ({
  CodexChat: class {
    constructor() {
      fixture.order.push("chat");
      fixture.eventScene = new URL(window.location.href).searchParams.get("scene");
    }
    refreshSceneBinding = fixture.refreshBinding;
    open = fixture.openChat;
  },
}));
vi.mock("./ui/WorkspaceFiles", () => ({ WorkspaceFiles: class {} }));
vi.mock("./ui/ProjectLauncher", () => ({
  ProjectLauncher: class {
    constructor() { fixture.order.push("launcher"); }
  },
}));
vi.mock("./bridge/AgentBridgeClient", () => ({
  AgentBridgeClient: class {
    constructor(options: {
      applyDocument: (document: BrowserSceneDocument) => Promise<void>;
      onReady: () => void;
    }) {
      fixture.order.push("bridge");
      fixture.applyDocument = options.applyDocument;
      fixture.ready = options.onReady;
    }
    start(): void {
      fixture.order.push("hello");
      fixture.helloSource = fixture.source;
    }
    publishScene(): void { fixture.order.push("publish-scene"); }
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  fixture.order = [];
  fixture.refreshBinding.mockImplementation(() => {
    fixture.order.push("refresh-binding");
  });
  fixture.source = { kind: "builtin", id: "demo" };
  fixture.sceneChanged = undefined;
  fixture.applyDocument = undefined;
  fixture.ready = undefined;
  fixture.helloSource = undefined;
  fixture.eventScene = undefined;
  const element = { addEventListener: vi.fn(), setAttribute: vi.fn() };
  vi.stubGlobal("document", {
    querySelector: () => ({ querySelector: () => element }),
  });
  vi.stubGlobal("window", {
    location: new URL("https://cadground.example/?workspace=default"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const start = async (source?: BrowserSceneSource, deferBootstrap = false): Promise<void> => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ protocolVersion: BROWSER_PROTOCOL_VERSION, source }),
  }));
  await import("./main");
  await vi.waitFor(() => expect(
    fixture.helloSource !== undefined || fixture.order.includes("launcher"),
  ).toBe(true));
  if (!deferBootstrap) {
    fixture.ready?.();
  }
};

describe("workspace scene restore before agent initialization", () => {
  it("opens the local chat after the scene is ready without taking keyboard focus", async () => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
    await start({ kind: "builtin", id: "demo" });
    expect(fixture.order).toContain("chat");
    expect(fixture.openChat).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("restores the server upload before chat events and browser hello", async () => {
    await start({ kind: "shared-file", id: "scan-1", name: "scan.ply" });
    expect(fixture.openScene).toHaveBeenCalledExactlyOnceWith("upload:scan-1");
    expect(fixture.order).toEqual(["open-scene", "bridge", "hello", "chat"]);
    expect(fixture.openChat).toHaveBeenCalledExactlyOnceWith(false);
    expect(fixture.eventScene).toBe("upload:scan-1");
    expect(fixture.helloSource).toEqual({ kind: "shared-file", id: "scan-1", name: "scan.ply" });
  });

  it.each(["demo", "upload:explicit-scan"])("keeps explicit scene %s instead of the server active scene", async (scene) => {
    window.location.href = `https://cadground.example/?workspace=default&scene=${encodeURIComponent(scene)}`;
    await start({ kind: "shared-file", id: "scan-1", name: "scan.ply" });
    expect(fixture.openScene).toHaveBeenCalledExactlyOnceWith(scene);
    expect(fixture.eventScene).toBe(scene);
    expect(fixture.helloSource?.id).toBe(scene === "demo" ? "demo" : "explicit-scan");
  });

  it("shows setup for a new bound workspace without publishing a default scene", async () => {
    await start();
    expect(fixture.openScene).not.toHaveBeenCalled();
    expect(fixture.order).toEqual(["launcher"]);
    expect(fixture.helloSource).toBeUndefined();
    expect(window.cadgroundAgentBridge).toBeUndefined();
  });

  it("keeps the start screen from opening the server active scene", async () => {
    window.location.href = "https://cadground.example/";
    await start({ kind: "shared-file", id: "scan-1", name: "scan.ply" });
    expect(fetch).not.toHaveBeenCalled();
    expect(fixture.openScene).not.toHaveBeenCalled();
    expect(fixture.order).toEqual(["launcher"]);
  });

  it("refreshes events after applying a server scene or publishing a user scene", async () => {
    await start({ kind: "builtin", id: "demo" });
    const document = { source: { kind: "builtin", id: "other" } } as BrowserSceneDocument;
    await fixture.applyDocument!(document);
    expect(fixture.order.slice(-2)).toEqual(["apply-document", "refresh-binding"]);
    expect(fixture.refreshBinding).toHaveBeenCalledOnce();
    fixture.sceneChanged!(document);
    expect(fixture.order.slice(-2)).toEqual(["publish-scene", "refresh-binding"]);
    expect(fixture.refreshBinding).toHaveBeenCalledTimes(2);
  });

  it("waits for scene bootstrap before starting chat and reuses it after bridge reconnect", async () => {
    const source = { kind: "shared-file", id: "fresh-demo", name: "scan.ply" } as const;
    await start(source, true);

    // Health can report a prepared project file before the Hub has a scene
    // session. The browser hello must be acknowledged and applied first.
    expect(fixture.openScene).toHaveBeenCalledExactlyOnceWith("upload:fresh-demo");
    expect(fixture.helloSource).toEqual(source);
    expect(fixture.order).toEqual(["open-scene", "bridge", "hello"]);
    expect(fixture.eventScene).toBeUndefined();
    expect(fixture.openChat).not.toHaveBeenCalled();

    await fixture.applyDocument!({ source } as BrowserSceneDocument);
    expect(fixture.order).not.toContain("chat");
    fixture.ready!();
    expect(fixture.order.slice(-2)).toEqual(["apply-document", "chat"]);
    expect(fixture.eventScene).toBe("upload:fresh-demo");
    expect(fixture.refreshBinding).not.toHaveBeenCalled();

    fixture.ready!();
    expect(fixture.order.filter((event) => event === "chat")).toHaveLength(1);
    expect(fixture.openChat).toHaveBeenCalledExactlyOnceWith(false);
    expect(fixture.refreshBinding).toHaveBeenCalledOnce();
  });

  it("keeps managed rendering ready without creating a chat event channel", async () => {
    window.location.href = "https://cadground.example/?workspace=default&scene=demo";
    window.__CADGROUND_MANAGED_RENDERER__ = { token: "managed-fixture", sceneId: "demo" };
    vi.stubGlobal("document", {
      querySelector: () => ({ querySelector: () => ({ addEventListener: vi.fn(), setAttribute: vi.fn() }) }),
      documentElement: { dataset: {} },
    });
    await start({ kind: "builtin", id: "demo" }, true);

    fixture.ready!();
    fixture.ready!();
    expect(document.documentElement.dataset.managedRendererReady).toBe("true");
    expect(fixture.order).not.toContain("chat");
    expect(fixture.eventScene).toBeUndefined();
    expect(fixture.openChat).not.toHaveBeenCalled();
    expect(fixture.refreshBinding).not.toHaveBeenCalled();
  });
});
