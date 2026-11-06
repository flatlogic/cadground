import { mkdtemp, readdir, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Exercise the real boundary code with bounded transfers, not an 8 GiB fixture.
vi.mock("../uploadPolicy", async importOriginal => ({
  ...await importOriginal<typeof import("../uploadPolicy")>(), MAX_PROJECT_FILE_BYTES: 1024,
}));
import { SessionHub } from "./SessionHub";

let hub: SessionHub;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadground-upload-limits-"));
  hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"), undefined,
    join(root, "conversions"), join(root, "poisson"), join(root, "geometry"), undefined, "limits", root);
  await hub.start();
});
afterEach(async () => { await hub.stop(); await rm(root, { recursive: true, force: true }); });

it.each([1023, 1024, 1025])("enforces the file limit with Content-Length: %i", async size => {
  const response = await fetch(`${hub.origin}/project-files`, {
    method: "POST", headers: { "X-CADground-Filename": "limit.txt" }, body: Buffer.alloc(size, "a"),
  });
  expect(response.status).toBe(size > 1024 ? 413 : 201);
  const downloaded = await fetch(`${hub.origin}/project-files/content?path=files/limit.txt`);
  expect(downloaded.status).toBe(size > 1024 ? 404 : 200);
  if (size <= 1024) {
    expect((await downloaded.arrayBuffer()).byteLength).toBe(size);
  }
});

it("returns a readable rejection and publishes no file when a chunked body exceeds the limit", async () => {
  const response = await fetch(`${hub.origin}/project-files`, {
    method: "POST", headers: { "X-CADground-Filename": "chunked.txt" },
    body: Readable.toWeb(Readable.from([Buffer.alloc(512), Buffer.alloc(513)])), duplex: "half",
  } as RequestInit);
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("exceed") });
  expect((await fetch(`${hub.origin}/project-files/content?path=files/chunked.txt`)).status).toBe(404);
  expect(await readdir(join(root, "project/.cadground/uploads"))).toEqual([]);
});
