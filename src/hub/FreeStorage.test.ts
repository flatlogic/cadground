import { mkdtemp, readdir, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../uploadPolicy", async importOriginal => ({
  ...await importOriginal<typeof import("../uploadPolicy")>(), FREE_PROJECT_STORAGE_BYTES: 4096,
}));
import { SessionHub } from "./SessionHub";
import { workspaceFileBytes } from "./workspaceFiles";

let hub: SessionHub;
let root: string;
beforeEach(async () => {
  vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "free-storage-test");
  root = await mkdtemp(join(tmpdir(), "cadground-free-storage-"));
  hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"), undefined,
    join(root, "conversions"), join(root, "poisson"), join(root, "geometry"), undefined, "storage", root);
  await hub.start();
});
afterEach(async () => {
  await hub.stop();
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const upload = (name: string, size: number) => fetch(`${hub.origin}/project-files`, {
  method: "POST", headers: { "X-CADground-Filename": name }, body: Buffer.alloc(size, "a"),
});
const remaining = async () => 4096 - await workspaceFileBytes(join(root, "project")) - await workspaceFileBytes(join(root, "clouds"));

it("counts accumulated project files, preserves existing files and frees space after deletion", async () => {
  const available = await remaining();
  expect((await upload("first.txt", available - 100)).status).toBe(201);
  const rejected = await upload("second.txt", 101);
  expect(rejected.status).toBe(413);
  expect((await rejected.json()).error).toContain("100 MB");
  expect((await fetch(`${hub.origin}/project-files/content?path=files/first.txt`)).status).toBe(200);
  expect(await readdir(join(root, "project/.cadground/uploads"))).toEqual([]);
  expect((await fetch(`${hub.origin}/workspace-files?path=project/files/first.txt`, { method: "DELETE" })).status).toBe(200);
  expect((await upload("second.txt", 101)).status).toBe(201);
});

it("reserves space for concurrent uploads so only the files that fit are published", async () => {
  const size = Math.ceil((await remaining()) * 0.6);
  const responses = await Promise.all([upload("one.txt", size), upload("two.txt", size)]);
  expect(responses.map(response => response.status).sort()).toEqual([201, 413]);
  expect(await remaining()).toBeGreaterThanOrEqual(0);
  expect(await readdir(join(root, "project/.cadground/uploads"))).toEqual([]);
});

it("rejects a chunked upload as it crosses available space and removes its partial file", async () => {
  const available = await remaining();
  const response = await fetch(`${hub.origin}/project-files`, {
    method: "POST", headers: { "X-CADground-Filename": "chunked.txt" },
    body: Readable.toWeb(Readable.from([Buffer.alloc(available), Buffer.alloc(1)])), duplex: "half",
  } as RequestInit);
  expect(response.status).toBe(413);
  expect((await response.json()).error).toContain("100 MB");
  expect((await fetch(`${hub.origin}/project-files/content?path=files/chunked.txt`)).status).toBe(404);
  expect(await remaining()).toBe(available);
  expect((await upload("retry.txt", available)).status).toBe(201);
});
