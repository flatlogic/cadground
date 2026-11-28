import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BROWSER_PROTOCOL_VERSION, type BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { loadSceneAssetData } from "../clouds/loadPointCloud";
import * as glbExport from "../export/glbExport";
import { encodePointRegionMask } from "../geometry/pointRegionMask";
import { maskFromIds, sourceTopologyKey } from "../geometry/regionMembership";
import type { ObjectSurfaceExtractionInput, ObjectSurfaceExtractionOutput } from "../extraction/objectSurfaceExtraction";
import { parseSceneExport } from "../persistence/sceneExchange";
import { SessionHub } from "./SessionHub";

const result: ObjectSurfaceExtractionOutput = {
  pictures: [{ pictureId: "picture", maskImagePath: "/fixture/mask.png", coloredImagePath: "/fixture/colored.png", pointIds: [101] }], pointIds: [101],
  volume: { kind: "obb", center: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [1, 1, 1] },
};
let hub: SessionHub | undefined;
let directory: string;
const sockets: WebSocket[] = [];
const pages = new WeakMap<WebSocket, string>();
const finishes: Array<(value: ObjectSurfaceExtractionOutput) => void> = [];
const failures: Array<(error: Error) => void> = [];
const inputs: ObjectSurfaceExtractionInput[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const finish of finishes.splice(0)) finish(result);
  for (const socket of sockets.splice(0)) socket.terminate();
  await hub?.stop();
  hub = undefined;
  inputs.length = 0;
  failures.length = 0;
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

async function setup(): Promise<void> {
  directory = await mkdtemp(join(tmpdir(), "cadground-surface-disconnect-"));
  hub = new SessionHub("127.0.0.1", 0, join(directory, "clouds"), undefined,
    undefined, undefined, undefined, undefined, "surface-test", join(directory, "workspace"),
    async input => {
      inputs.push(input);
      return new Promise((resolve, reject) => { finishes.push(resolve); failures.push(reject); });
    });
  await hub.start();
}

async function connect(sceneId = "demo"): Promise<WebSocket> {
  const document: BrowserSceneDocument = {
    source: { kind: "builtin", id: sceneId },
    scene: { ...new CadgroundEngine().snapshot(),
      coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
      pointCloud: { name: sceneId, pointCount: 1, centroid: [0, 0, 0], volume: result.volume },
      objects: [{ id: "object", name: "Object", class: "structure", visibility: "clear", evidence: "observed",
        objectDescription: "Object", discoveryPictureIds: ["picture"],
        confidence: 1, representation: "analytic", surfacePolicy: "watertight", validationRule: "Preserve source",
        relationships: [], status: "planned", componentIds: [], color: "#ff8c32", visible: true,
        surfaceExtraction: { status: "queued", pictures: [], pointIds: [] } }],
    },
  };
  const socket = new WebSocket(hub!.origin.replace("http", "ws") + "/ws");
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const pageId = `page-${sockets.length}`;
  pages.set(socket, pageId);
  let revision = 0;
  const ready = new Promise<void>(resolve => {
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.session) revision = message.session.revision;
      if (message.kind === "scene.saved" || message.kind === "session.patch") revision = message.revision;
      if (message.kind === "session.bootstrap") resolve();
      if (message.kind === "request") {
        Object.assign(document.scene.objects[0]!, message.command.args.patch);
        socket.send(JSON.stringify({ kind: "scene.publish", pageId, baseRevision: revision, document }));
        socket.send(JSON.stringify({ kind: "response", id: message.id, ok: true, result: {} }));
      }
    });
  });
  socket.send(JSON.stringify({ kind: "hello", pageId, protocolVersion: BROWSER_PROTOCOL_VERSION, sceneId, document }));
  await ready;
  return socket;
}

async function startExtraction(): Promise<void> {
  const owner = hub as unknown as { queueObjectSurfaceExtraction(input: ObjectSurfaceExtractionInput): void };
  owner.queueObjectSurfaceExtraction({ objectId: "object", objectDescription: "Object", pictures: [], outputDirectory: directory });
  await vi.waitFor(() => expect(inputs).toHaveLength(1));
}

async function close(socket: WebSocket): Promise<void> {
  await new Promise<void>(resolve => { socket.once("close", resolve); socket.close(); });
  const state = hub as unknown as { browsers: Set<{ pageId?: string }> };
  while ([...state.browsers].some(browser => browser.pageId === pages.get(socket))) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

describe("Free hub-owned image work", () => {
  it("patches a live browser after extraction failure without replacing its newer geometry", async () => {
    await setup();
    const browser = await connect();
    await startExtraction();
    const messages: Array<{ kind: string; command?: { type: string; args: { patch: object } } }> = [];
    browser.on("message", raw => messages.push(JSON.parse(raw.toString())));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    failures[0]!(new Error("image fixture failed"));
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    expect(messages.some(message => message.kind === "session.apply")).toBe(false);
    expect(messages).toContainEqual(expect.objectContaining({ kind: "request", command: {
      type: "object.update", args: { id: "object", patch: { surfaceExtraction: { status: "failed", pictures: [], pointIds: [], error: "image fixture failed" } } },
    } }));
    expect(log).toHaveBeenCalled();
  });
  it("rejects a command if its scene changes while renderer readiness is pending", async () => {
    await setup();
    await connect();
    const owner = hub as unknown as { ensureManagedRenderer(sceneKey?: string): Promise<void> };
    let release!: () => void;
    vi.spyOn(owner, "ensureManagedRenderer").mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const command = hub!.call({ type: "scene.get" }).catch(error => error);
    await connect("other");
    release();
    expect(await command).toMatchObject({ message: expect.stringContaining("builtin:demo is no longer active") });
  });

  it("preserves planning validation for an inactive owning scene", async () => {
    await setup();
    await connect();
    await startExtraction();
    await connect("other");
    const state = hub as unknown as { sceneSessions: Map<string, { document: BrowserSceneDocument }> };
    const object = state.sceneSessions.get("builtin:demo")!.document.scene.objects[0]!;
    object.status = "unresolved";
    finishes[0]!(result);
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    const saved = state.sceneSessions.get("builtin:demo")!.document.scene.objects[0]!;
    expect(saved.planningVolume).toBeUndefined();
    expect(saved.surfaceExtraction).toMatchObject({ status: "failed", error: expect.stringContaining("back to planned") });
    expect(state.sceneSessions.get("builtin:other")!.document.scene.objects[0]!.surfaceExtraction!.status).toBe("queued");
  });

  it("keeps a delayed extraction start in its owning scene after another scene becomes active", async () => {
    await setup();
    await connect();
    await connect("other");
    const owner = hub as unknown as {
      queueObjectSurfaceExtraction(input: ObjectSurfaceExtractionInput, sceneKey: string, generation: number): void;
    };
    owner.queueObjectSurfaceExtraction({ objectId: "object", objectDescription: "Object", pictures: [], outputDirectory: directory }, "builtin:demo", 0);
    await vi.waitFor(() => expect(inputs).toHaveLength(1));
    const state = hub as unknown as { sceneSessions: Map<string, { document: BrowserSceneDocument }> };
    expect(state.sceneSessions.get("builtin:demo")!.document.scene.objects[0]!.surfaceExtraction!.status).toBe("running");
    expect(state.sceneSessions.get("builtin:other")!.document.scene.objects[0]!.surfaceExtraction!.status).toBe("queued");
    finishes[0]!(result);
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    expect(state.sceneSessions.get("builtin:demo")!.document.scene.objects[0]!.surfaceExtraction!.status).toBe("ready");
    expect(state.sceneSessions.get("builtin:other")!.document.scene.objects[0]!.surfaceExtraction!.status).toBe("queued");
  });

  it.each(["image process cleanup", "failed-state persistence", "asynchronous disk save"])("blocks new work if %s fails during cancellation", async failure => {
    await setup();
    const browser = await connect();
    await startExtraction();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const owner = hub as unknown as {
      persistExtractionPatch(): Promise<void>;
      persistSession(snapshot: { document: BrowserSceneDocument }): Promise<void>;
      freeBrowserPresence: { assertConnected(sceneKey: string): void };
    };
    if (failure === "failed-state persistence") {
      vi.spyOn(owner, "persistExtractionPatch").mockImplementation(() => { throw new Error("disk full fixture"); });
    }
    if (failure === "asynchronous disk save") {
      const original = owner.persistSession.bind(owner);
      vi.spyOn(owner, "persistSession").mockImplementation(async snapshot => {
        if (snapshot.document.scene.objects[0]!.surfaceExtraction!.status === "failed") throw new Error("asynchronous disk full fixture");
        await original(snapshot);
      });
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await close(browser);
    await vi.advanceTimersByTimeAsync(5000);
    if (failure === "image process cleanup") failures[0]!(new Error("process group EPERM fixture"));
    else finishes[0]!(result);
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    await connect();
    expect(() => owner.freeBrowserPresence.assertConnected("builtin:demo")).toThrow("could not confirm");
    expect(log.mock.calls.some(call => String(call[0]).includes("Could not stop disconnected scene"))).toBe(true);
    vi.restoreAllMocks();
  });

  it("applies a successful background extraction only to its owning scene", async () => {
    await setup();
    await connect();
    await startExtraction();
    await connect("other");
    finishes[0]!(result);
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    const state = hub as unknown as { sceneSessions: Map<string, { document: BrowserSceneDocument }> };
    expect(state.sceneSessions.get("builtin:demo")!.document.scene.objects[0]!.surfaceExtraction)
      .toMatchObject({ status: "ready", pointIds: [101] });
    expect(state.sceneSessions.get("builtin:other")!.document.scene.objects[0]!.surfaceExtraction!.status).toBe("queued");
  });

  it.each([["ply", false], ["glb", false], ["glb", true]] as const)("validates inactive %s ownership and preserves newer edits (%s) during background updates", async (format, concurrentEdit) => {
    await setup();
    await connect();
    await connect("other");
    const state = hub as unknown as {
      sceneSessions: Map<string, { revision: number; document: BrowserSceneDocument }>;
      sharedClouds: Map<string, { path: string; name: string }>;
      persistExtractionPatch(sceneKey: string, objectId: string, patch: object): Promise<void>;
    };
    let bytes = new TextEncoder().encode("ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\nelement face 2\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n3 0 1 2\n3 1 3 2\n");
    if (format === "glb") {
      const binary = new Uint8Array(72);
      binary.set(new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]).buffer));
      binary.set(new Uint8Array(new Uint32Array([0, 1, 2, 1, 3, 2]).buffer), 48);
      bytes = new Uint8Array(glbExport.packGlb({
        asset: { version: "2.0" }, buffers: [{ byteLength: 72 }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 24 }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
          { bufferView: 1, componentType: 5125, count: 6, type: "SCALAR" }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
        nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0,
      }, binary));
    }
    const name = `mixed.${format}`;
    const path = join(directory, name);
    await writeFile(path, bytes);
    const { geometry } = await loadSceneAssetData(bytes.buffer, name);
    const scene = state.sceneSessions.get("builtin:demo")!.document.scene;
    const engine = new CadgroundEngine(geometry);
    engine.restore(scene);
    const point = engine.addRegion(result.volume, 3, 3, "inspect", undefined, "Points", {
      kind: "point-mask", sourceKey: "builtin:demo", pointCloudPointCount: 4,
      encoding: "base64-bitset-lsb0-v1", data: encodePointRegionMask(maskFromIds(4, [0, 1, 2])),
    });
    const face = engine.addRegion(result.volume, 0, 0, "inspect", undefined, "Adjacent face", {
      kind: "selection", items: [{ kind: "face-mask", sourceKey: "builtin:demo", faceCount: 2,
        topologyKey: sourceTopologyKey(geometry), encoding: "base64-bitset-lsb0-v1", data: encodePointRegionMask(maskFromIds(2, [1])) }],
    });
    engine.updateObject("object", { sourceRegionIds: [point.id] });
    engine.createObject({ ...scene.objects[0]!, id: "face-owner", sourceRegionIds: [face.id] });
    Object.assign(scene, engine.snapshot());
    scene.pointCloud.pointCount = 4;
    state.sharedClouds.set("builtin--demo", { path, name });
    if (concurrentEdit) {
      const load = glbExport.loadGlbExportSource;
      vi.spyOn(glbExport, "loadGlbExportSource").mockImplementationOnce(async (...args) => {
        const loaded = await load(...args);
        const latest = structuredClone(state.sceneSessions.get("builtin:demo")!);
        const edited = new CadgroundEngine(geometry);
        edited.restore(latest.document.scene);
        edited.addShape("box");
        Object.assign(latest.document.scene, edited.snapshot());
        latest.revision += 1;
        state.sceneSessions.set("builtin:demo", latest);
        return loaded;
      });
    }
    await state.persistExtractionPatch("builtin:demo", "object", { notes: "Updated inactive scene" });
    expect(state.sceneSessions.get("builtin:demo")!.document.scene.objects[0]!.notes).toBe("Updated inactive scene");
    expect(state.sceneSessions.get("builtin:demo")!.document.scene.shapes).toHaveLength(concurrentEdit ? 1 : 0);
    expect(state.sceneSessions.get("builtin:other")!.document.scene.objects[0]!.notes).toBeUndefined();
    geometry.dispose();
  });

  it.each(["late success", "AbortError"])("cancels the awaited potential-surface image path with %s after the last tab closes", async completion => {
    await setup();
    const browser = await connect();
    const owner = hub as unknown as { surfaceExtractionInput(): ObjectSurfaceExtractionInput };
    vi.spyOn(owner, "surfaceExtractionInput").mockReturnValue({
      objectId: "potential", objectDescription: "Object", pictures: [], outputDirectory: directory,
    });
    const extraction = hub!.call({ type: "surface.extractPotential", args: { pictureId: "picture", objectDescription: "Object" } }).catch(error => error);
    await vi.waitFor(() => expect(inputs).toHaveLength(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await close(browser);
    await vi.advanceTimersByTimeAsync(5000);
    expect(inputs[0]!.signal!.aborted).toBe(true);
    if (completion === "AbortError") failures[0]!(new DOMException("The operation was aborted", "AbortError"));
    else finishes[0]!(result);
    expect(await extraction).toMatchObject({ message: expect.stringContaining("Free editor disconnected") });
    await connect();
    const state = hub as unknown as { freeBrowserPresence: { assertConnected(sceneKey: string): void } };
    expect(() => state.freeBrowserPresence.assertConnected("builtin:demo")).not.toThrow();
  });

  it("does not admit a delayed object command from before the expired grace period", async () => {
    await setup();
    const browser = await connect();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await close(browser);
    await vi.advanceTimersByTimeAsync(5000);
    const owner = hub as unknown as {
      queueObjectSurfaceExtraction(input: ObjectSurfaceExtractionInput, sceneKey: string, generation: number): void;
    };
    owner.queueObjectSurfaceExtraction({ objectId: "object", objectDescription: "Object", pictures: [], outputDirectory: directory }, "builtin:demo", 0);
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    expect(inputs).toHaveLength(0);
    await connect();
    await startExtraction();
    expect(inputs[0]!.signal!.aborted).toBe(false);
  });

  it("cancels after grace, persists failure in its own scene and rejects a late successful result", async () => {
    await setup();
    const browser = await connect();
    await startExtraction();
    const output = join(directory, "saved.step");
    await writeFile(output, "previously saved geometry");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await close(browser);
    await connect("other");
    await vi.advanceTimersByTimeAsync(4999);
    expect(inputs[0]!.signal?.aborted).not.toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const aborted = inputs[0]!.signal?.aborted;
    finishes[0]!(result);
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    expect(aborted).toBe(true);
    const state = hub as unknown as { sceneSessions: Map<string, { document: BrowserSceneDocument }> };
    expect(state.sceneSessions.get("builtin:demo")!.document.scene.objects[0]!.surfaceExtraction)
      .toMatchObject({ status: "failed", error: expect.stringContaining("Free editor disconnected"), pointIds: [] });
    expect(state.sceneSessions.get("builtin:other")!.document.scene.objects[0]!.surfaceExtraction!.status).toBe("queued");
    await vi.waitFor(async () => {
      const persisted = parseSceneExport(await readFile(join(directory, "workspace/scenes/builtin--demo/scene/latest.json"), "utf8"));
      expect(persisted.document.scene.objects[0]!.surfaceExtraction!.status).toBe("failed");
    });
    expect(await readFile(output, "utf8")).toBe("previously saved geometry");
  });

  it.each(["surviving tab", "short reconnect", "managed Pro"])("keeps extraction active with %s", async mode => {
    await setup();
    const browser = await connect();
    await startExtraction();
    if (mode === "surviving tab") await connect();
    const state = hub as unknown as { managedRenderer: unknown };
    if (mode === "managed Pro") state.managedRenderer = { stop: async () => {} };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await close(browser);
    await vi.advanceTimersByTimeAsync(4900);
    if (mode === "short reconnect") await connect();
    await vi.advanceTimersByTimeAsync(100);
    expect(inputs[0]!.signal?.aborted).not.toBe(true);
    state.managedRenderer = undefined;
    if (mode === "managed Pro") await connect();
    finishes[0]!(result);
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
  });
});
