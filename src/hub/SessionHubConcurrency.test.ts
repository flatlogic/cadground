import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { BROWSER_PROTOCOL_VERSION, type BrowserSceneDocument } from "../bridge/protocol";
import { SessionHub } from "./SessionHub";

let hub: SessionHub;
let root: string;
const sockets: WebSocket[] = [];
const documentFor = (id = "demo"): BrowserSceneDocument => ({
  source: { kind: "builtin", id },
  scene: { ...new CadgroundEngine().snapshot(),
    coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
    pointCloud: { name: id, pointCount: 1, centroid: [0, 0, 0],
      volume: { kind: "obb", center: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [1, 1, 1] } },
  },
});
async function connect(pageId: string, document = documentFor()) {
  const socket = new WebSocket(hub.origin.replace("http", "ws") + "/ws");
  sockets.push(socket);
  const messages: any[] = [];
  socket.on("message", raw => messages.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.send(JSON.stringify({ kind: "hello", pageId, protocolVersion: BROWSER_PROTOCOL_VERSION, sceneId: document.source.id, document }));
  await vi.waitFor(() => expect(messages.some(m => m.kind === "session.bootstrap")).toBe(true));
  return { socket, messages, send: (document: BrowserSceneDocument, baseRevision: number, kind = "scene.publish") => {
    socket.send(JSON.stringify({ kind, pageId, baseRevision, document }));
  } };
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadground-concurrency-"));
  hub = new SessionHub("127.0.0.1", 0, undefined, undefined, undefined, undefined, undefined, undefined, "concurrency", root);
  await hub.start();
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await hub.stop();
  await rm(root, { recursive: true, force: true });
});

it.each(["scene.publish", "scene.patch"])("rejects a simultaneous stale %s and keeps the accepted edit", async kind => {
  const first = await connect("first");
  const second = await connect("second");
  const a = documentFor(); a.scene.camera.position = [10, 20, 30];
  const b = documentFor(); b.scene.camera.position = [-10, -20, -30];
  first.send(a, 1, kind);
  second.send(b, 1, kind);
  await vi.waitFor(() => {
    const messages = [...first.messages, ...second.messages];
    expect(messages.filter(m => m.kind === "scene.saved")).toHaveLength(1);
    expect(messages.filter(m => m.kind === "scene.conflict")).toHaveLength(1);
  });
  const conflict = [...first.messages, ...second.messages].find(m => m.kind === "scene.conflict");
  expect(conflict.error).toContain("not saved");
  const accepted = first.messages.some(m => m.kind === "scene.saved") ? a : b;
  expect(conflict.session.document).toEqual(accepted);
  expect(conflict.session.revision).toBe(2);
  const reopen = await connect("reopened");
  expect(reopen.messages.find(m => m.kind === "session.bootstrap").session.document).toEqual(accepted);
});

it("restores saved work after disconnect and rejects replay of an old revision", async () => {
  const first = await connect("first");
  const old = await connect("old");
  old.socket.close();
  const a = documentFor(); a.scene.camera.position = [4, 5, 6];
  first.send(a, 1);
  await vi.waitFor(() => expect(first.messages.some(m => m.kind === "scene.saved")).toBe(true));
  const reconnect = await connect("old", documentFor());
  expect(reconnect.messages.find(m => m.kind === "session.bootstrap").session.document).toEqual(a);
  reconnect.send(documentFor(), 1);
  await vi.waitFor(() => expect(reconnect.messages.some(m => m.kind === "scene.conflict")).toBe(true));
  expect(reconnect.messages.find(m => m.kind === "scene.conflict").session.document).toEqual(a);
});

it("accepts subsequent edits at the acknowledged revision and keeps scenes separate", async () => {
  const first = await connect("first");
  const other = await connect("other", documentFor("gabled-building"));
  const a = documentFor(); a.scene.camera.position = [1, 2, 3];
  first.send(a, 1);
  await vi.waitFor(() => expect(first.messages.some(m => m.kind === "scene.saved")).toBe(true));
  a.scene.camera.position = [4, 5, 6];
  first.send(a, 2);
  await vi.waitFor(() => expect(first.messages.filter(m => m.kind === "scene.saved")).toHaveLength(2));
  expect(first.messages.some(m => m.kind === "scene.conflict")).toBe(false);
  expect(other.messages.some(m => m.kind === "session.apply")).toBe(false);
});
