import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workspaceFileBytes } from "./workspaceFiles";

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
