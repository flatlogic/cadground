import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostedStorageStatus, workspaceFileBytes } from "./workspaceFiles";

vi.mock("node:fs/promises", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, readdir: vi.fn(original.readdir) };
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cadground-storage-race-"));
});
afterEach(async () => {
  vi.mocked(readdir).mockClear();
  await rm(root, { recursive: true, force: true });
});

it("counts a staging directory removed between stat and listing as empty", async () => {
  vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error("Directory removed"), { code: "ENOENT" }));
  await expect(workspaceFileBytes(root)).resolves.toBe(0);
});

it("reports real filesystem failures while counting storage", async () => {
  const error = Object.assign(new Error("Permission denied"), { code: "EACCES" });
  vi.mocked(readdir).mockRejectedValueOnce(error);
  await expect(workspaceFileBytes(root)).rejects.toBe(error);
});

it.each(["free", "pro"] as const)("reads %s allowance from the trusted storage socket", async tier => {
  const path = join(root, "storage.sock");
  const storageLimit = tier === "free" ? 100_000_000 : 50_000_000_000;
  const server = createServer(socket => socket.once("data", request => {
    expect(JSON.parse(request.toString())).toEqual({ action: "status" });
    socket.end(JSON.stringify({ ok: true, tier, storageUsed: 4096, storageLimit, availableBytes: storageLimit - 4096 }));
  }));
  await new Promise<void>(resolve => server.listen(path, resolve));
  try {
    expect(await hostedStorageStatus(path)).toMatchObject({ tier, storageUsed: 4096, storageLimit });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("fails visibly when the hosted allowance is unavailable or invalid", async () => {
  const path = join(root, "storage.sock");
  await expect(hostedStorageStatus(path)).rejects.toThrow("unavailable");
  const server = createServer(socket => socket.once("data", () => {
    socket.end(JSON.stringify({ ok: true, tier: "pro", storageUsed: 0, storageLimit: 100_000_000, availableBytes: 100_000_000 }));
  }));
  await new Promise<void>(resolve => server.listen(path, resolve));
  try {
    await expect(hostedStorageStatus(path)).rejects.toThrow("invalid allowance");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
