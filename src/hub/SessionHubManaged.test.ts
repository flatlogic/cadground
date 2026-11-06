import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { request as httpRequest } from "node:http";
import { BROWSER_PROTOCOL_VERSION, type BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { BackgroundTaskAccess } from "./BackgroundTaskAccess";
import type { UserViewpoint } from "../core/types";
import { SessionHub, type ManagedRenderer } from "./SessionHub";

const documentFor = (id = "demo"): BrowserSceneDocument => ({
  source: { kind: "builtin", id },
  scene: {
    ...new CadgroundEngine().snapshot(),
    coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
    pointCloud: {
      name: id, pointCount: 8, centroid: [0, 0, 0],
      volume: { kind: "obb", center: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [1, 1, 1] },
    },
  },
});

describe("managed renderer routing", () => {
  let hub: SessionHub;
  const sockets: WebSocket[] = [];
  const commands = new Map<WebSocket, string[]>();
  let manager: ManagedRenderer;

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await hub?.stop();
    commands.clear();
    vi.restoreAllMocks();
  });

  async function start(managed = true): Promise<void> {
    hub = new SessionHub("127.0.0.1", 0, undefined, () => { throw new Error("AI processes disabled in routing tests"); });
    manager = {
      ensure: vi.fn(async () => {}),
      authenticates: (token, scene) => token === "test-internal-token" && scene === "demo",
      stop: vi.fn(async () => {}),
    };
    if (managed) {
      hub.setManagedRenderer(manager);
      const id = "11111111-1111-4111-8111-111111111111";
      const expiresAt = Date.now() + 60_000;
      hub.setManagedTaskAccess("http://127.0.0.1:5101", async () => new Response(JSON.stringify({allowed:true,organizationId:id,projectId:id,userId:id,vmId:id,expiresAt})));
      // These routing tests isolate transport selection; HTTP task authorization is tested separately.
      const fixture = hub as unknown as { taskAccess: BackgroundTaskAccess; taskViewpoint: UserViewpoint; taskCommandToken: string };
      await fixture.taskAccess.begin("a".repeat(64));
      fixture.taskCommandToken = "b".repeat(64);
      fixture.taskViewpoint = { viewportMode:"overview", camera:{position:[1,2,3],orientation:[0,0,0,1],forward:[0,0,-1],right:[1,0,0],up:[0,1,0]},projection:{kind:"perspective",verticalFieldOfViewDegrees:60,aspectRatio:1.5},visibility:{pointCloud:true,cad:true,residualHeatmap:false},modelRevision:0,source:"task-start" };
    }
    await hub.start();
  }

  async function open(pageId: string, token?: string, sceneId = "demo"): Promise<WebSocket> {
    const socket = new WebSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(socket);
    commands.set(socket, []);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    const bootstrap = new Promise<void>((resolve, reject) => {
      socket.once("close", () => reject(new Error("Handshake rejected")));
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.kind === "session.bootstrap") resolve();
        if (message.kind === "request") {
          commands.get(socket)!.push(message.command.type);
          socket.send(JSON.stringify({ kind: "response", id: message.id, ok: true, result: { owner: pageId } }));
        }
      });
    });
    socket.send(JSON.stringify({ kind: "hello", pageId, protocolVersion: BROWSER_PROTOCOL_VERSION, sceneId,
      managedToken: token, document: documentFor(sceneId) }));
    await bootstrap;
    return socket;
  }

  it("keeps AI commands on the internal renderer when a newer user connects with the same page ID", async () => {
    await start();
    const internal = await open("same-page", "test-internal-token");
    const user = await open("same-page");
    await expect(hub.call({ type: "camera.reset" })).resolves.toEqual({ owner: "same-page" });
    expect(commands.get(internal)).toEqual(["camera.reset"]);
    expect(commands.get(user)).toEqual([]);
    expect(manager.ensure).toHaveBeenCalledWith("demo");
  });

  it("continues renderer commands after all user pages disconnect", async () => {
    await start();
    const internal = await open("internal", "test-internal-token");
    const user = await open("human");
    const closed = new Promise<void>((resolve) => user.once("close", resolve));
    user.close(); await closed;
    await expect(hub.call({ type: "camera.reset" })).resolves.toEqual({ owner: "internal" });
    expect(commands.get(internal)).toEqual(["camera.reset"]);
  });

  it("does not fall back to a user page when the internal renderer is absent", async () => {
    await start();
    const user = await open("human");
    await expect(hub.call({ type: "camera.reset" })).rejects.toThrow("not sent to a user browser");
    expect(commands.get(user)).toEqual([]);
  });

  it("fails visibly before executing anything when internal Chromium cannot start", async () => {
    await start();
    const user = await open("human");
    vi.mocked(manager.ensure).mockRejectedValue(new Error("WebGL renderer startup failed"));
    await expect(hub.call({ type: "camera.reset" })).rejects.toThrow("WebGL renderer startup failed");
    expect(commands.get(user)).toEqual([]);
    expect(hub.hasActiveWork).toBe(false);
  });

  it.each([[true, "wrong-token", "demo"], [true, "test-internal-token", "other"], [false, "test-internal-token", "demo"]] as const)(
    "rejects invalid, wrong-scene, or Free managed handshakes (%s, %s, %s)", async (enabled, token, scene) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      await start(enabled);
      await expect(open("forged", token, scene)).rejects.toThrow("Handshake rejected");
      expect(hub.browserCount).toBe(0);
      expect(errors).toHaveBeenCalled();
    },
  );

  it("revokes a managed connection that attempts to publish another scene", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await start();
    const internal = await open("internal", "test-internal-token");
    const closed = new Promise<void>((resolve) => internal.once("close", resolve));
    internal.send(JSON.stringify({ kind: "scene.publish", pageId: "internal", document: documentFor("other") }));
    await closed;
    expect(hub.browserCount).toBe(0);
    await expect(hub.call({ type: "scene.get" })).resolves.toMatchObject({ pointCloud: { name: "demo" } });
  });

  it("captures the managed viewpoint even with a live user and after that user leaves", async () => {
    await start();
    await open("internal", "test-internal-token");
    const user = await open("human");
    const command = { type: "viewport.getUserViewpoint" as const, args: { includePicture: false } };
    await expect(hub.call(command)).resolves.toEqual({ owner: "internal", renderer: "managed" });
    const closed = new Promise<void>((resolve) => user.once("close", resolve));user.close();await closed;
    await expect(hub.call(command)).resolves.toEqual({ owner: "internal", renderer: "managed" });
  });

  it("preserves the newest-user routing on Free without starting Chromium", async () => {
    await start(false);
    const first = await open("first");
    const second = await open("second");
    await expect(hub.call({ type: "camera.reset" })).resolves.toEqual({ owner: "second" });
    expect(commands.get(first)).toEqual([]);
    expect(manager.ensure).not.toHaveBeenCalled();
  });

  it.each([undefined, "a".repeat(64)])("rejects an MCP connection without the current task capability (%s)", async (token) => {
    await start();
    await open("human");
    const response = await fetch(`${hub.origin}/command`, { method: "POST", headers: {
      "Content-Type":"application/json", "X-CADground-Protocol-Version":String(BROWSER_PROTOCOL_VERSION),
      ...(token ? {"X-CADground-Task-Command-Token":token} : {}),
    }, body:JSON.stringify({type:"scene.get"}) });
    expect(response.status).toBe(403);
    expect(manager.ensure).not.toHaveBeenCalled();
  });

  it("denies managed execution if its SaaS task policy was never configured", async () => {
    await start(false);
    await open("human");
    hub.setManagedRenderer(manager);
    await expect(hub.call({type:"scene.get"})).rejects.toThrow("authorization is unavailable");
    expect(manager.ensure).not.toHaveBeenCalled();
  });

  it("requires a gateway grant to start a managed chat turn", async () => {
    await start();
    await open("human");
    const viewpoint = (hub as unknown as {taskViewpoint:UserViewpoint}).taskViewpoint;
    const response = await fetch(`${hub.origin}/codex/threads`, {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({message:"Inspect",taskViewpoint:{sceneKey:"builtin:demo",viewpoint}})});
    expect(response.status).toBe(503);
    expect((await response.json()).error).toContain("through CADground Cloud");
    expect(manager.ensure).not.toHaveBeenCalled();
  });

  it.each(["/codex/threads", "/command"])("rejects a scene switch while a %s request body is arriving", async (path) => {
    await start();
    const user = await open("human");
    let finishRequest!: () => void;
    const response = new Promise<{ status: number; error: string }>((resolve, reject) => {
      const request = httpRequest(`${hub.origin}${path}?scene=demo`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-CADground-Protocol-Version": String(BROWSER_PROTOCOL_VERSION), "X-CADground-Task-Command-Token":"b".repeat(64) },
      }, (incoming) => {
        let body = "";incoming.on("data", chunk => { body += chunk; });
        incoming.on("end", () => resolve({ status: incoming.statusCode!, error: JSON.parse(body).error }));
      });
      request.on("error", reject);
      request.write(path === "/command" ? '{"type":' : '{"message":');
      finishRequest = () => request.end(path === "/command" ? '"scene.get"}' : '"Inspect this scene"}');
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    user.send(JSON.stringify({ kind: "scene.publish", pageId: "human", document: documentFor("other") }));
    await vi.waitFor(() => expect(hub.managedState.source?.id).toBe("other"));
    finishRequest();
    await expect(response).resolves.toMatchObject({ status: 503, error: expect.stringContaining("scene changed") });
    expect(manager.ensure).not.toHaveBeenCalled();
  });

  it("closes renderer connections and preserves cleanup errors when the manager cannot stop", async () => {
    await start();
    const internal = await open("internal", "test-internal-token");
    const closed = new Promise<void>((resolve) => internal.once("close", resolve));
    vi.mocked(manager.stop).mockRejectedValueOnce(new Error("Chromium cleanup failed"));
    await expect(hub.stopManaged()).rejects.toThrow("service shutdown failures");
    await closed;
    expect(hub.browserCount).toBe(0);
  });

  it("never relaunches or executes a waiting command after permanent hub shutdown", async () => {
    await start();
    await open("human");
    let finishStartup!: () => void;
    vi.mocked(manager.ensure).mockImplementation(() => new Promise<void>((resolve) => { finishStartup = resolve; }));
    const command = hub.call({ type: "camera.reset" });
    const rejected = expect(command).rejects.toThrow("stopped while its renderer was starting");
    await vi.waitFor(() => expect(manager.ensure).toHaveBeenCalledOnce());
    await hub.stopManaged();
    finishStartup();
    await rejected;
    await expect(hub.call({ type: "camera.reset" })).rejects.toThrow("hub is stopping");
    expect(manager.ensure).toHaveBeenCalledOnce();
  });
});
