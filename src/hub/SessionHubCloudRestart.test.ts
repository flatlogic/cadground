import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_PROTOCOL_VERSION, type BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { SessionHub } from "./SessionHub";
import { WorkspaceHub } from "./WorkspaceHub";

const bytes = "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n1 0 0\n0 1 0\n";
const pcdBytes = "VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 3\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS 3\nDATA ascii\n0 0 0\n1 0 0\n0 1 0\n";
let root: string;
let hub: WorkspaceHub | undefined;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadground-cloud-restart-"));
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await hub?.stop();
  hub = undefined;
  if (root) await rm(root, { recursive: true, force: true });
});

async function start(): Promise<void> {
  hub = new WorkspaceHub("127.0.0.1", 0, workspace => new SessionHub(
    "127.0.0.1", 0, join(root, workspace, "artifacts/session-clouds"), undefined,
    join(root, workspace, "conversions"), join(root, workspace, "poisson"),
    join(root, workspace, "geometry"), join(root, workspace, "reconstructions"),
    workspace, join(root, workspace, "state"),
  ));
  await hub.start();
}

async function restart(): Promise<void> {
  await hub!.stop();
  hub = undefined;
  await start();
}

function cloudUrl(id: string, name: string, workspace = "alpha"): string {
  return `${hub!.origin}/clouds/${id}/${encodeURIComponent(name)}?workspace=${workspace}`;
}

async function upload(name: string, body = bytes): Promise<{ id: string; name: string }> {
  const response = await fetch(`${hub!.origin}/clouds?workspace=alpha`, {
    method: "POST", headers: { "X-CADground-Filename": encodeURIComponent(name) }, body,
  });
  expect(response.status).toBe(201);
  const uploaded = await response.json() as { id: string; name: string };
  expect(uploaded.name).toBe(name);
  return uploaded;
}

async function select(source: BrowserSceneDocument["source"]): Promise<BrowserSceneDocument> {
  const socket = new WebSocket(`${hub!.origin.replace("http", "ws")}/ws?workspace=alpha`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const document: BrowserSceneDocument = {
    source,
    scene: { ...new CadgroundEngine().snapshot(),
      coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
      pointCloud: { name: source.kind === "shared-file" ? source.name : "placeholder", pointCount: 3, centroid: [0, 0, 0],
        volume: { kind: "obb", center: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [1, 1, 1] } },
    },
  };
  const restored = new Promise<BrowserSceneDocument>((resolve, reject) => {
    socket.once("error", reject);
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.kind === "session.bootstrap") resolve(message.session.document);
    });
  });
  socket.send(JSON.stringify({ kind: "hello", pageId: "cloud-restart", protocolVersion: BROWSER_PROTOCOL_VERSION, document }));
  const result = await restored;
  await new Promise<void>(resolve => { socket.once("close", resolve); socket.close(); });
  return result;
}

describe("raw shared cloud persistence", () => {
  it.each([false, true])("reopens a selected HTTP-uploaded source without a reconstruction archive (legacy: %s)", async legacy => {
    await start();
    const name = "selected облако.PLY";
    const uploaded = await upload(name);
    const source = { kind: "shared-file" as const, id: uploaded.id, name };
    expect((await select(source)).source).toEqual(source);
    if (legacy) await rm(join(root, "alpha/artifacts/session-clouds", uploaded.id + ".json"), { force: true });
    await expect(readdir(join(root, "alpha/reconstructions"))).rejects.toMatchObject({ code: "ENOENT" });
    await restart();
    await expect(readFile(join(root, "alpha/artifacts/session-clouds", uploaded.id + ".ply"), "utf8")).resolves.toBe(bytes);
    expect((await select({ kind: "builtin", id: "demo" })).source).toEqual(source);
    const downloaded = await fetch(cloudUrl(uploaded.id, name));
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(bytes);
  });

  it("preserves an unselected upload and its original filename without exposing it to another workspace", async () => {
    await start();
    const name = "unused облако.pcd";
    const uploaded = await upload(name, pcdBytes);
    await restart();
    expect((await fetch(cloudUrl(uploaded.id, name, "beta"))).status).toBe(404);
    const downloaded = await fetch(cloudUrl(uploaded.id, name));
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(pcdBytes);
    expect(JSON.parse(await readFile(join(root, "alpha/artifacts/session-clouds", uploaded.id + ".json"), "utf8"))).toEqual({ name });
  });

  it("does not restore cloud or metadata symlinks, or non-UUID filenames", async () => {
    const clouds = join(root, "alpha/artifacts/session-clouds");
    await mkdir(clouds, { recursive: true });
    const outside = join(root, "private.ply");
    const outsideMetadata = join(root, "private.json");
    await writeFile(outside, "private bytes");
    await writeFile(outsideMetadata, JSON.stringify({ name: "private.ply" }));
    const linkedCloud = randomUUID();
    const linkedMetadata = randomUUID();
    await symlink(outside, join(clouds, linkedCloud + ".ply"));
    await writeFile(join(clouds, linkedCloud + ".json"), JSON.stringify({ name: "private.ply" }));
    await writeFile(join(clouds, linkedMetadata + ".ply"), bytes);
    await symlink(outsideMetadata, join(clouds, linkedMetadata + ".json"));
    await writeFile(join(clouds, "private.ply"), bytes);
    await writeFile(join(clouds, "private.json"), JSON.stringify({ name: "private.ply" }));
    await start();
    for (const id of [linkedCloud, linkedMetadata, "private"]) {
      expect((await fetch(cloudUrl(id, "private.ply"))).status).toBe(404);
    }
    // A persisted legacy source must not turn a symlink into a readable cloud either.
    await select({ kind: "shared-file", id: linkedCloud, name: "private.ply" });
    await restart();
    expect((await fetch(cloudUrl(linkedCloud, "private.ply"))).status).toBe(404);
  });
});
