import { afterEach, describe, expect, it, vi } from "vitest";
import { BROWSER_PROTOCOL_VERSION } from "../bridge/protocol";
import { BrowserBridge } from "./BrowserBridge";

describe("BrowserBridge", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("keeps its server-owned task capability fixed for the lifetime of the MCP connection", async () => {
    vi.stubEnv("CADGROUND_TASK_COMMAND_TOKEN", "a".repeat(64));
    const fetchMock = vi.fn(async (url: URL | string) => new Response(JSON.stringify(url.toString().includes("/health")
      ? {ok:true,protocolVersion:BROWSER_PROTOCOL_VERSION,rendererMode:"managed"}
      : {ok:true,result:{}})));
    vi.stubGlobal("fetch", fetchMock);
    const bridge = new BrowserBridge();
    vi.stubEnv("CADGROUND_TASK_COMMAND_TOKEN", "b".repeat(64));
    await bridge.call({type:"scene.get"});
    expect(fetchMock).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({headers:expect.objectContaining({"X-CADground-Task-Command-Token":"a".repeat(64)})}));
  });

  it("rejects a stale hub before accepting MCP calls", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: true,
            browserConnected: false,
            browserCount: 0,
            revision: 0,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      ),
    );

    const bridge = new BrowserBridge();

    await expect(bridge.start()).rejects.toThrow(
      `protocol mismatch (MCP ${BROWSER_PROTOCOL_VERSION}, hub unknown)`,
    );
    expect(bridge.browserConnected).toBe(false);
  });

  it("connects to the hub lazily on the first MCP call", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            protocolVersion: BROWSER_PROTOCOL_VERSION,
            browserConnected: true,
            browserCount: 1,
            revision: 3,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { modelRevision: 3 } }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const bridge = new BrowserBridge();

    await expect(
      bridge.call({ type: "scene.get" }),
    ).resolves.toEqual({ modelRevision: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0].toString()).toContain(
      "/health?workspace=default",
    );
    expect(fetchMock.mock.calls[1]?.[0].toString()).toContain(
      "/command?workspace=default",
    );
  });

  it("retries after the hub becomes available", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            protocolVersion: BROWSER_PROTOCOL_VERSION,
            browserConnected: true,
            browserCount: 1,
            revision: 5,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { modelRevision: 5 } }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const bridge = new BrowserBridge();

    await expect(bridge.start()).rejects.toThrow(
      "CADground session hub is unavailable or stale",
    );
    await expect(
      bridge.call({ type: "scene.get" }),
    ).resolves.toEqual({ modelRevision: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("binds every MCP request to one workspace-scene pair", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            protocolVersion: BROWSER_PROTOCOL_VERSION,
            browserConnected: true,
            browserCount: 1,
            revision: 8,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { modelRevision: 8 } }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const bridge = new BrowserBridge(
      "127.0.0.1",
      5_174,
      "workspace-scenes",
      "upload:scan-1",
    );

    await bridge.call({ type: "scene.get" });
    expect(fetchMock.mock.calls[0]?.[0].toString()).toContain(
      "/health?workspace=workspace-scenes&scene=upload%3Ascan-1",
    );
    expect(fetchMock.mock.calls[1]?.[0].toString()).toContain(
      "/command?workspace=workspace-scenes&scene=upload%3Ascan-1",
    );
    await expect(
      bridge.selectWorkspace("another-workspace"),
    ).rejects.toThrow(
      "bound to workspace workspace-scenes, scene upload:scan-1",
    );
  });

  it.each(["user", "managed"])("only selects an idle %s runtime without a user page when it has a managed renderer", async (rendererMode) => {
    const health = { ok: true, protocolVersion: BROWSER_PROTOCOL_VERSION, browserConnected: false, browserCount: 0, rendererMode };
    const fetchMock = vi.fn().mockImplementation(async (url) => new Response(JSON.stringify(
      new URL(url).pathname === "/workspaces"
        ? { ok: true, workspaces: [{ id: "default", name: "Default", browserCount: 0, rendererMode }] }
        : health,
    ), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const bridge = new BrowserBridge();
    if (rendererMode === "managed") {
      await expect(bridge.selectWorkspace("default")).resolves.toMatchObject({ selected: true, browserConnected: false, rendererMode: "managed" });
    } else {
      await expect(bridge.selectWorkspace("default")).rejects.toThrow("no open CADground browser page");
    }
  });
});
