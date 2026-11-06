import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as z from "zod/v4";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { WebSocket } from "ws";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { BROWSER_PROTOCOL_VERSION, type BrowserSceneDocument } from "../bridge/protocol";
import { BackgroundTaskAccess } from "../hub/BackgroundTaskAccess";
import { SessionHub, type ManagedRenderer } from "../hub/SessionHub";
import type { ExternalMcpContext } from "../hub/ExternalMcpAccess";
import { ExternalWorker } from "./ExternalWorker";
import { CADGROUND_SKILL_RULE, CADGROUND_SKILL_TOOL, CADGROUND_SKILL_URI } from "./cadgroundSkill";

const documentFor = (): BrowserSceneDocument => ({
  source: { kind: "builtin", id: "demo" },
  scene: { ...new CadgroundEngine().snapshot(), coordinates: { units: "meters", handedness: "right", upAxis: "Z" }, pointCloud: { name: "demo", pointCount: 8, centroid: [0,0,0], volume: { kind: "obb", center: [0,0,0], axes: [[1,0,0],[0,1,0],[0,0,1]], halfExtents: [1,1,1] } } },
});

// A private gateway uses node:http, deliberately omitting browser Fetch headers.
const privateFetch = (hub: SessionHub, context: ExternalMcpContext, grant?: string, observe?: (request: Request, response: IncomingMessage) => void): typeof fetch => async (input, init) => {
  const original = new Request(input, init);
  const headers = Object.fromEntries(original.headers);
  const token = grant ?? randomBytes(32).toString("hex");
  headers["x-cadground-external-mcp-token"] = token;
  headers["x-cadground-mcp-context"] = Buffer.from(JSON.stringify(context)).toString("base64url");
  delete headers.authorization;
  const body = original.method === "GET" ? undefined : Buffer.from(await original.arrayBuffer());
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${hub.origin}/external-mcp`, { method: original.method, headers, signal: original.signal }, (response) => {
      observe?.(original, response);
      resolve(new Response(Readable.toWeb(response) as ReadableStream, { status: response.statusCode, headers: response.headers as Record<string,string> }));
    });
    request.on("error", reject);
    request.end(body);
  });
};

function contextFor(scopes = ["mcp:read", "mcp:write"]): ExternalMcpContext {
  const projectId = randomUUID();
  return { userId: randomUUID(), organizationId: randomUUID(), vmId: randomUUID(), projectId, connectionId: randomUUID(), scopes, expiresAt: Date.now() + 60000, resource: `https://cadground.test/api/mcp/projects/${projectId}` };
}

describe("external MCP HTTP boundary", () => {
  let hub: SessionHub;
  const sockets: WebSocket[] = [];
  const clients: Array<LegacyClient | ModernClient> = [];
  let manager: ManagedRenderer;
  let context: ExternalMcpContext;
  let revoked = false;
  let holdCommand = false;
  let commandSeen: (() => void) | undefined;
  const commands: string[] = [];

  async function openBrowser(): Promise<void> {
    const socket = new WebSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.kind === "request") {
        commands.push(message.command.type);
        commandSeen?.();
        if (!holdCommand) {
          const result = message.command.type === "camera.move" ? { camera: documentFor().scene.camera } : documentFor().scene;
          socket.send(JSON.stringify({ kind: "response", id: message.id, ok: true, result }));
        }
      }
    });
    const ready = new Promise<void>((resolve) => socket.on("message", (raw) => { if (JSON.parse(raw.toString()).kind === "session.bootstrap") resolve(); }));
    socket.send(JSON.stringify({ kind: "hello", pageId: "managed-page", protocolVersion: BROWSER_PROTOCOL_VERSION, sceneId: "demo", managedToken: "internal-renderer", document: documentFor() }));
    await ready;
  }

  async function start(scopes?: string[]): Promise<void> {
    commands.length = 0; holdCommand = false; revoked = false;
    context = contextFor(scopes);
    hub = new SessionHub("127.0.0.1", 0, undefined, () => { throw new Error("Codex must never start for external MCP"); });
    manager = { ensure: vi.fn(async () => {}), authenticates: (token, scene) => token === "internal-renderer" && scene === "demo", stop: vi.fn(async () => {}) };
    hub.setManagedRenderer(manager);
    hub.setManagedTaskAccess("http://127.0.0.1:5101", async () => { throw new Error("Internal task authority must not be used"); });
    hub.setExternalMcpAccess("http://127.0.0.1:5101", async (_url, init) => {
      if (init?.method === "DELETE") return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ allowed: true, ...context }), { status: revoked ? 403 : 200 });
    }, 30);
    await hub.start();
    await openBrowser();
  }

  afterEach(async () => {
    commandSeen = undefined;
    for (const socket of sockets.splice(0)) socket.close();
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await hub?.stop();
    vi.restoreAllMocks();
  });

  it.each([false, true])("supplies the complete mandatory skill to a fresh remote client before any scene operation (modern=%s)", async modern => {
    await start(["mcp:read"]);
    const client = modern ? new ModernClient({ name: "remote-skill-only", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } }) : new LegacyClient({ name: "remote-skill-only", version: "1" });
    clients.push(client);
    const options = { fetch: privateFetch(hub, context) };
    const transport = modern ? new ModernTransport(new URL(`${hub.origin}/external-mcp`), options) : new LegacyTransport(new URL(`${hub.origin}/external-mcp`), options);
    await client.connect(transport as never);
    const skill = await readFile(new URL("../../.agents/skills/cadground/SKILL.md", import.meta.url), "utf8");
    expect(client.getInstructions()?.startsWith(CADGROUND_SKILL_RULE)).toBe(true);
    expect(client.getInstructions()).toContain(skill);
    expect(client.getInstructions()?.slice(0, 512)).toContain(CADGROUND_SKILL_TOOL);
    const tools = await client.listTools();
    expect(tools.tools.filter(tool => tool.name === CADGROUND_SKILL_TOOL)).toHaveLength(1);
    expect(tools.tools.find(tool => tool.name === CADGROUND_SKILL_TOOL)?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect((await client.callTool({ name: CADGROUND_SKILL_TOOL, arguments: {} })).content).toEqual([{ type: "text", text: skill }]);
    expect((await client.listResources()).resources).toEqual(expect.arrayContaining([expect.objectContaining({ uri: CADGROUND_SKILL_URI })]));
    const resource = await client.readResource({ uri: CADGROUND_SKILL_URI });
    expect(resource.contents).toEqual([expect.objectContaining({ uri: CADGROUND_SKILL_URI, text: skill })]);
    await expect(client.readResource({ uri: "skill://cadground/../../AGENTS.md" })).rejects.toThrow();
    expect(commands).toEqual([]);
    expect(manager.ensure).not.toHaveBeenCalled();
  }, 30_000);

  it("publishes native skill metadata and a digest matching the exact file served", async () => {
    await start();
    const client = new ModernClient({ name: "native-skills-probe", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    clients.push(client);
    await client.connect(new ModernTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    expect(client.getServerCapabilities()?.extensions).toMatchObject({ "io.modelcontextprotocol/skills": expect.any(Object) });
    const skill = await readFile(new URL("../../.agents/skills/cadground/SKILL.md", import.meta.url), "utf8");
    const entry = z.object({ uri: z.string(), frontmatter: z.object({ name: z.string(), description: z.string() }), resources: z.array(z.object({ uri: z.string(), digest: z.string(), size: z.number() })) });
    const listed = await client.request({ method: "skills/list", params: {} }, z.object({ skills: z.array(entry) }));
    expect(listed.skills).toHaveLength(1);
    expect(listed.skills[0]).toMatchObject({
      uri: CADGROUND_SKILL_URI,
      frontmatter: { name: "cadground", description: expect.stringContaining("any CADground MCP interaction") },
      resources: [{ uri: CADGROUND_SKILL_URI, digest: `sha256:${createHash("sha256").update(skill).digest("hex")}`, size: Buffer.byteLength(skill) }],
    });
    const retrieved = await client.request({ method: "skills/get", params: { uri: CADGROUND_SKILL_URI } }, z.object({ skill: entry }));
    expect(retrieved.skill).toEqual(listed.skills[0]);
    expect(commands).toEqual([]);
    expect(manager.ensure).not.toHaveBeenCalled();
  }, 20_000);

  it("serves modern 2026 and legacy 2025 clients with the existing isolated stdio tools", async () => {
    await start();
    for (const modern of [false, true]) {
      const client = modern ? new ModernClient({ name: "modern-probe", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } }) : new LegacyClient({ name: "legacy-probe", version: "1" });
      clients.push(client);
      const options = { fetch: privateFetch(hub, context) };
      const transport = modern ? new ModernTransport(new URL(`${hub.origin}/external-mcp`), options) : new LegacyTransport(new URL(`${hub.origin}/external-mcp`), options);
      await client.connect(transport as never);
      const tools = await client.listTools();
      expect(tools.tools.map(({ name }) => name)).toContain("get_scene_state");
      expect(tools.tools.map(({ name }) => name)).not.toContain("create_object");
      expect(tools.tools.map(({ name }) => name)).not.toContain("extract_potential_surface");
      const result = await client.callTool({ name: "get_scene_state", arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toHaveProperty("pointCloud.name", "demo");
    }
    expect(manager.ensure).toHaveBeenCalled();
    expect(commands).not.toContain("trace.record");
  }, 30000);

  it("filters Viewer tools and refuses scope/funded calls before executing any command", async () => {
    await start(["mcp:read"]);
    const client = new LegacyClient({ name: "viewer", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    const names = (await client.listTools()).tools.map(({ name }) => name);
    expect(names).toContain("take_picture"); expect(names).not.toContain("move_camera");
    await expect(client.callTool({ name: "move_camera", arguments: { forward: 1 } })).rejects.toThrow(/not found/);
    await expect(client.callTool({ name: "create_object", arguments: {} })).rejects.toThrow(/not found/);
    expect(commands).toEqual([]);
  }, 20000);

  it("rejects other workspace selection without changing the scene", async () => {
    await start();
    const client = new LegacyClient({ name: "bound", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    const result = await client.callTool({ name: "select_workspace", arguments: { workspace_id: "foreign" } });
    expect(result.isError).toBe(true);
    expect(commands).toEqual([]);
    expect(hub.managedState.activeSceneKey).toBe("builtin:demo");
  }, 20000);

  it("stops only its own pending command when SaaS revokes the connection", async () => {
    await start(); holdCommand = true;
    const client = new LegacyClient({ name: "revoke", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    const seen = new Promise<void>((resolve) => { commandSeen = resolve; });
    const call = client.callTool({ name: "move_camera", arguments: { translation: [1,0,0] } });
    const observed = call.catch((error) => error);
    await seen;
    revoked = true;
    await observed;
    expect(manager.stop).toHaveBeenCalled();
    await vi.waitFor(() => expect(hub.hasActiveWork).toBe(false));
  }, 20000);
  it("returns busy rather than interrupting internal or another external task", async () => {
    await start();
    const client = new LegacyClient({ name: "busy", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    const fixture = hub as unknown as { backgroundJobs: number };
    fixture.backgroundJobs = 1;
    expect(JSON.stringify(await client.callTool({ name: "get_scene_state", arguments: {} }))).toContain("busy");
    expect(manager.stop).not.toHaveBeenCalled();
    fixture.backgroundJobs = 0;
    holdCommand = true;
    const seen = new Promise<void>((resolve) => { commandSeen = resolve; });
    const controller = new AbortController();
    const pending = client.callTool({ name: "move_camera", arguments: { translation: [1,0,0] } }, undefined, { signal: controller.signal });
    const observed = pending.catch((error) => error);
    await seen;
    expect(JSON.stringify(await client.callTool({ name: "get_scene_state", arguments: {} }))).toContain("busy");
    controller.abort();
    await observed;
    await vi.waitFor(() => expect(manager.stop).toHaveBeenCalled());
    await vi.waitFor(() => expect(hub.hasActiveWork).toBe(false));
  }, 20000);

  it("expires a pending write, releases its lease and recovers without replaying the write", async () => {
    await start();
    const client = new LegacyClient({ name: "deadline", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    context.expiresAt = Date.now() + 3000;
    holdCommand = true;
    const seen = new Promise<void>((resolve) => { commandSeen = resolve; });
    const pending = client.callTool({ name: "move_camera", arguments: { forward: 1 } });
    const observed = pending.catch((error) => error);
    await seen;
    const result = await observed;
    expect(result instanceof Error || result.isError === true).toBe(true);
    await vi.waitFor(() => expect(hub.hasActiveWork).toBe(false));
    expect(manager.stop).toHaveBeenCalled();
    context.expiresAt = Date.now() + 60000;
    holdCommand = false;
    expect((await client.callTool({ name: "get_scene_state", arguments: {} })).isError).not.toBe(true);
    expect(commands.filter(command => command === "camera.move")).toHaveLength(1);
  }, 20000);

  it("reports an isolated worker crash and accepts a fresh request without replaying the failed write", async () => {
    const workers: ExternalWorker[] = [];
    const originalStart = ExternalWorker.prototype.start;
    vi.spyOn(ExternalWorker.prototype, "start").mockImplementation(async function (this: ExternalWorker) {
      await originalStart.call(this);
      workers.push(this);
    });
    await start();
    const client = new LegacyClient({ name: "worker-crash", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    holdCommand = true;
    const seen = new Promise<void>((resolve) => { commandSeen = resolve; });
    const pending = client.callTool({ name: "move_camera", arguments: { forward: 1 } });
    const observed = pending.catch((error) => error);
    await seen;
    const worker = workers.at(-1)! as unknown as { process: import("node:child_process").ChildProcess };
    worker.process.kill("SIGKILL");
    const result = await observed;
    expect(result instanceof Error || result.isError === true).toBe(true);
    await vi.waitFor(() => expect(hub.hasActiveWork).toBe(false));
    holdCommand = false;
    expect((await client.callTool({ name: "get_scene_state", arguments: {} })).isError).not.toBe(true);
    expect(commands.filter(command => command === "camera.move")).toHaveLength(1);
  }, 20000);

  it("keeps external MCP off by default and rejects forged command grants before selecting a scene", async () => {
    await start();
    const encoded = Buffer.from(JSON.stringify(context)).toString("base64url");
    const response = await new Promise<Response>((resolve, reject) => {
      const request = httpRequest(`${hub.origin}/command?scene=foreign`, { method: "POST", headers: { "content-type": "application/json", "x-cadground-external-mcp-token": "b".repeat(64), "x-cadground-mcp-context": encoded } }, (res) => {
        res.resume(); res.on("end", () => resolve(new Response(null, { status: res.statusCode })));
      });
      request.on("error", reject); request.end(JSON.stringify({ type: "scene.get" }));
    });
    expect(response.status).toBe(403);
    expect(hub.managedState.activeSceneKey).toBe("builtin:demo");
    const plain = new SessionHub("127.0.0.1", 0); await plain.start();
    try { expect((await privateFetch(plain, context)(`${plain.origin}/external-mcp`, { method: "POST", body: "{}" })).status).toBe(404); }
    finally { await plain.stop(); }
  });

  it("releases idle internal authorization before external work and never revokes its renderer", async () => {
    await start();
    const fixture = hub as unknown as { taskAccess: BackgroundTaskAccess; taskCommandToken?: string; taskViewpoint?: unknown };
    let internalRevoked = false;
    fixture.taskAccess = new BackgroundTaskAccess({
      origin: "http://127.0.0.1:5101", checkMs: 1000, isBusy: () => (hub as unknown as { hasInternalWork: boolean }).hasInternalWork,
      fetchRequest: async (_url, init) => new Response(JSON.stringify({ allowed: true, ...context }), { status: init?.method === "DELETE" || !internalRevoked ? 200 : 403 }),
      onFinish: async () => { fixture.taskCommandToken = undefined; fixture.taskViewpoint = undefined; },
      onRevoke: async () => { await manager.stop(); },
    });
    holdCommand = true;
    const client = new LegacyClient({ name: "idle-internal-race", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    await fixture.taskAccess.begin("c".repeat(64));
    fixture.taskCommandToken = "d".repeat(64); fixture.taskViewpoint = {};
    const seen = new Promise<void>((resolve) => { commandSeen = resolve; });
    const call = client.callTool({ name: "move_camera", arguments: { forward: 1 } });
    const observed = call.catch((error) => error);
    await seen; internalRevoked = true;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(manager.stop).not.toHaveBeenCalled();
    expect(fixture.taskCommandToken).toBeUndefined();
    expect(() => fixture.taskAccess.assertActive()).toThrow(/missing/);
    const pending = hub as unknown as { pendingCalls: Map<string, { socket: WebSocket }> };
    const id = [...pending.pendingCalls.keys()][0]!;
    sockets[0]!.send(JSON.stringify({ kind: "response", id, ok: true, result: { camera: documentFor().scene.camera } }));
    const result = await observed;
    expect(result.isError).not.toBe(true);
    expect(manager.stop).not.toHaveBeenCalled();
  }, 20000);

  it("rejects oversized captures before dispatching to the managed GPU renderer", async () => {
    await start(["mcp:read"]);
    const client = new LegacyClient({ name: "capture-budget", version: "1" }); clients.push(client);
    await client.connect(new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    for (const args of [{ width: 16000, height: 16000 }, { width: 4096, height: 4096 }]) {
      const result = await client.callTool({ name: "take_picture", arguments: args });
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("4 million");
    }
    expect(commands).toEqual([]); expect(manager.ensure).not.toHaveBeenCalled();
  }, 20000);

  it("refuses modern header/body name disagreement before executing tools", async () => {
    await start();
    const upstream = privateFetch(hub, context);
    const fetchRequest: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.headers.get("mcp-method") === "tools/call") request.headers.set("mcp-name", "foreign-tool");
      return upstream(request);
    };
    const client = new ModernClient({ name: "modern-header-guard", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } }); clients.push(client);
    await client.connect(new ModernTransport(new URL(`${hub.origin}/external-mcp`), { fetch: fetchRequest }));
    await expect(client.callTool({ name: "get_scene_state", arguments: {} })).rejects.toThrow(/disagree|mismatch/);
    expect(commands).toEqual([]); expect(manager.ensure).not.toHaveBeenCalled();
  }, 20000);

  it("releases each tool lease before responding to immediate sequential calls", async () => {
    await start();
    const client = new ModernClient({ name: "sequential", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } }); clients.push(client);
    await client.connect(new ModernTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context) }));
    for (const name of ["get_scene_state", "move_camera", "get_scene_state", "move_camera"]) {
      const result = await client.callTool({ name, arguments: name === "move_camera" ? { forward: 1 } : {} });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).not.toContain("busy");
    }
  }, 20000);


  it("streams a 15-second SSE heartbeat while a tool is pending, before its result", async () => {
    await start(); holdCommand = true;
    let status = 0; let type = ""; let completed = false;
    let signalHeartbeat!: () => void;
    const heartbeat = new Promise<void>((resolve) => { signalHeartbeat = resolve; });
    const observe = (request: Request, response: IncomingMessage) => {
      if (request.headers.get("mcp-method") !== "tools/call") return;
      status = response.statusCode!; type = String(response.headers["content-type"]);
      response.on("data", (chunk: Buffer) => { if (chunk.toString("utf8").includes(": keepalive")) signalHeartbeat(); });
    };
    const client = new ModernClient({ name: "sse-keepalive", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    clients.push(client);
    await client.connect(new ModernTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch(hub, context, undefined, observe) }));
    const call = client.callTool({ name: "move_camera", arguments: { forward: 1 } }).then(() => { completed = true; });
    await heartbeat;
    expect(status).toBe(200); expect(type).toContain("text/event-stream"); expect(completed).toBe(false);
    const pending = hub as unknown as { pendingCalls: Map<string, unknown> };
    const id = [...pending.pendingCalls.keys()][0]!;
    sockets[0]!.send(JSON.stringify({ kind: "response", id, ok: true, result: { camera: documentFor().scene.camera } }));
    await call;
    expect(completed).toBe(true);
  }, 25000);
});
