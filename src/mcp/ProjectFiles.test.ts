import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_CHUNK_BYTES, ProjectFiles } from "./ProjectFiles";
import { MAX_PROJECT_FILE_BYTES } from "../uploadPolicy";

const check = async () => {};
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
describe("MCP project files", () => {
  let root: string, files: ProjectFiles;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-mcp-files-"));
    for (const path of ["files", "outputs", ".cadground"]) await mkdir(join(root, path));
    files = new ProjectFiles(root);
  });
  afterEach(async () => { vi.restoreAllMocks(); await files.close(); await rm(root, { recursive: true, force: true }); });

  it("saves binary reports and preserves text content exactly, including private-looking paths", async () => {
    const report = Buffer.from("%PDF-1.7\n\0\xff synthetic report", "binary");
    const result = await files.write("outputs/roof report.pdf", report.toString("base64"), "base64", undefined, check);
    expect(result.sha256).toBe(sha(report));
    expect(await readFile(join(root, result.path))).toEqual(report);
    expect(await files.read(result.path, "base64", 0, FILE_CHUNK_BYTES)).toMatchObject({ content: report.toString("base64"), next_offset: null });
    const text = "Roof 3900 m²\nSource: /home/user/notes.json\nfile:///tmp/user-data\n";
    await files.write("outputs/measurements.md", text, "utf8", undefined, check);
    expect(await files.read("outputs/measurements.md", "utf8", 0, FILE_CHUNK_BYTES)).toHaveProperty("content", text);
    expect((await files.list()).entries.map(entry => entry.path)).toEqual(["files", "outputs"]);
  });

  it("requires a current revision for replacement, edit, rename and deletion", async () => {
    const original = await files.write("outputs/area.txt", "Area: 3900", "utf8", undefined, check);
    await expect(files.write(original.path, "oops", "utf8", undefined, check)).rejects.toThrow(/already exists/);
    const edited = await files.edit(original.path, "3900", "3950", original.revision, false, check);
    expect(edited.replacements).toBe(1);
    await expect(files.remove(original.path, original.revision, check)).rejects.toThrow(/changed/);
    await expect(files.move(original.path, "outputs/new.txt", original.revision, check)).rejects.toThrow(/changed/);
    await files.write("outputs/existing.txt", "keep", "utf8", undefined, check);
    await expect(files.move(original.path, "outputs/existing.txt", edited.revision, check)).rejects.toThrow(/already exists/);
    const moved = await files.move(original.path, "outputs/new.txt", edited.revision, check);
    expect(await files.read(moved.path, "utf8", 0, FILE_CHUNK_BYTES)).toHaveProperty("content", "Area: 3950");
    await files.remove(moved.path, moved.revision, check);
    await expect(files.read(moved.path, "utf8", 0, FILE_CHUNK_BYTES)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, "outputs/existing.txt"), "utf8")).toBe("keep");
  });

  it("rejects ambiguous edits and excessive replacement expansion before writing", async () => {
    const file = await files.write("outputs/a.txt", "a a", "utf8", undefined, check);
    await expect(files.edit(file.path, "a", "b", file.revision, false, check)).rejects.toThrow(/more than once/);
    await expect(files.edit(file.path, "z", "b", file.revision, false, check)).rejects.toThrow(/not found/);
    await expect(files.edit(file.path, "a", "x".repeat(FILE_CHUNK_BYTES), file.revision, true, check)).rejects.toThrow(/exceeds/);
    expect(await files.edit(file.path, "a", "b", file.revision, true, check)).toHaveProperty("replacements", 2);
  });

  it.each(["../secret", "/etc/passwd", "files/../secret", "files/.env", "files/nested/../../secret", "files\\secret", "files/x\u0000.txt", "files/C:secret", ".cadground/state", "scenes/latest.json"])("rejects unsafe or managed path %s", async path => {
    await expect(files.write(path, "data", "utf8", undefined, check)).rejects.toThrow(/project-relative/);
    await expect(files.read(path, "utf8", 0, FILE_CHUNK_BYTES)).rejects.toThrow(/project-relative/);
  });

  it("rejects linked files and directories, including replacements during authorization", async () => {
    const secret = join(root, ".cadground/secret"); await writeFile(secret, "private");
    await symlink(secret, join(root, "files/link.txt"));
    await link(secret, join(root, "files/hard.txt"));
    await symlink(join(root, ".cadground"), join(root, "outputs/escape"));
    for (const path of ["files/link.txt", "files/hard.txt", "outputs/escape/secret"]) {
      await expect(files.read(path, "utf8", 0, FILE_CHUNK_BYTES)).rejects.toThrow(/links/);
      await expect(files.write(path, "overwrite", "utf8", undefined, check)).rejects.toThrow(/links/);
    }
    expect((await files.list("files")).entries).toEqual([]);
    await files.directory("outputs/reports", check);
    await expect(files.write("outputs/reports/secret", "bad", "utf8", undefined, async () => {
      await rm(join(root, "outputs/reports"), { recursive: true });
      await symlink(join(root, ".cadground"), join(root, "outputs/reports"));
    })).rejects.toThrow(/links/);
    expect(await readFile(secret, "utf8")).toBe("private");
  });

  it("uploads more than one chunk, hides incomplete data, accepts identical retries, and publishes once", async () => {
    const data = Buffer.alloc(FILE_CHUNK_BYTES + 27, 0xd5);
    const id = randomUUID();
    const begin = () => files.begin("connection-a", "outputs/archive.zip", data.length, sha(data), undefined, id);
    await begin();
    expect((await files.list("outputs")).entries).toEqual([]);
    const first = data.subarray(0, FILE_CHUNK_BYTES).toString("base64");
    await files.chunk("connection-a", id, 0, first, check);
    expect(await files.chunk("connection-a", id, 0, first, check)).toHaveProperty("next_offset", FILE_CHUNK_BYTES);
    expect(await begin()).toHaveProperty("next_offset", FILE_CHUNK_BYTES);
    await expect(files.finish("connection-a", id, check)).rejects.toThrow(/incomplete/);
    await expect(files.chunk("connection-a", id, 0, Buffer.from("different").toString("base64"), check)).rejects.toThrow(/differs/);
    await files.chunk("connection-a", id, FILE_CHUNK_BYTES, data.subarray(FILE_CHUNK_BYTES).toString("base64"), check);
    const done = await files.finish("connection-a", id, check);
    expect(await files.finish("connection-a", id, check)).toEqual(done);
    const archivePath = join(root, done.path);
    const published = await readFile(archivePath);
    expect(published.equals(data)).toBe(true);
    expect((await lstat(archivePath)).nlink).toBe(1);
    await files.cancel("connection-a", id);
    const afterCancel = await readFile(archivePath);
    expect(afterCancel.equals(data)).toBe(true);
  });

  it("rejects corrupt, foreign, out-of-order and over-limit uploads without publishing", async () => {
    const upload = await files.begin("a", "files/test.pdf", 3, sha("good"));
    await expect(files.chunk("b", upload.upload_id, 0, "YmFk", check)).rejects.toThrow(/not found/);
    await expect(files.cancel("b", upload.upload_id)).rejects.toThrow(/not found/);
    await expect(files.chunk("a", upload.upload_id, 1, "YmFk", check)).rejects.toThrow(/offset/);
    await expect(files.chunk("a", upload.upload_id, 0, "bad base64", check)).rejects.toThrow(/base64/);
    await files.chunk("a", upload.upload_id, 0, "YmFk", check);
    await expect(files.finish("a", upload.upload_id, check)).rejects.toThrow(/SHA-256/);
    expect((await files.list("files")).entries).toEqual([]);
    await expect(files.begin("a", "files/large.zip", MAX_PROJECT_FILE_BYTES + 1, sha(""))).rejects.toThrow(/8 GiB/);
    await files.cancel("a", upload.upload_id);
    expect(await readdir(join(root, ".cadground/mcp-uploads"))).toEqual([]);
  });

  it("never commits after access is revoked or the destination changes during an upload", async () => {
    const old = await files.write("files/model.obj", "old", "utf8", undefined, check);
    const upload = await files.begin("a", old.path, 3, sha("new"), old.revision);
    await files.chunk("a", upload.upload_id, 0, Buffer.from("new").toString("base64"), check);
    await expect(files.finish("a", upload.upload_id, async () => { throw new Error("revoked"); })).rejects.toThrow(/revoked/);
    expect(await readFile(join(root, old.path), "utf8")).toBe("old");
    await writeFile(join(root, old.path), "changed elsewhere");
    await expect(files.finish("a", upload.upload_id, check)).rejects.toThrow(/changed/);
    expect(await readFile(join(root, old.path), "utf8")).toBe("changed elsewhere");
  });

  it("reads bounded binary ranges and detects changed revisions", async () => {
    const data = Buffer.alloc(FILE_CHUNK_BYTES + 3, 1);
    await writeFile(join(root, "files/large.bin"), data);
    await expect(files.read("files/large.bin", "utf8", 0, FILE_CHUNK_BYTES)).rejects.toThrow(/base64/);
    const first = await files.read("files/large.bin", "base64", 0, FILE_CHUNK_BYTES);
    expect(first.next_offset).toBe(FILE_CHUNK_BYTES);
    const last = await files.read("files/large.bin", "base64", first.next_offset!, FILE_CHUNK_BYTES, first.revision);
    expect(last.next_offset).toBe(null);
    expect(Buffer.concat([Buffer.from(first.content, "base64"), Buffer.from(last.content, "base64")])).toEqual(data);
    await writeFile(join(root, "files/large.bin"), "new");
    await expect(files.read("files/large.bin", "base64", 0, 2, first.revision)).rejects.toThrow(/changed/);
  });

  it("supports an empty file and reclaims expired or cancelled uploads", async () => {
    const empty = await files.begin("a", "outputs/empty.txt", 0, sha(""));
    expect(await files.finish("a", empty.upload_id, check)).toHaveProperty("byteLength", 0);
    const upload = await files.begin("a", "outputs/incomplete.txt", 12, sha(""));
    const time = Date.now(); vi.spyOn(Date, "now").mockReturnValue(time + 3_600_001);
    await files.operation(() => files.list());
    await expect(files.finish("a", upload.upload_id, check)).rejects.toThrow(/not found/);
    expect(await readdir(join(root, ".cadground/mcp-uploads"))).toEqual([]);
    expect(await readFile(join(root, "outputs/empty.txt"), "utf8")).toBe("");
  });

  it("serializes mutations, prevents root removal and paginates listings", async () => {
    let finish!: () => void;
    const pending = files.operation(() => new Promise<void>(resolve => { finish = resolve; }));
    await expect(files.operation(() => files.list())).rejects.toThrow(/in progress/);
    await new Promise(resolve => setImmediate(resolve)); finish(); await pending;
    await files.directory("outputs/reports", check);
    for (const name of ["a", "b", "c"]) await files.write(`outputs/reports/${name}.txt`, name, "utf8", undefined, check);
    expect(await files.list("outputs/reports", 0, 2)).toMatchObject({ next_offset: 2, entries: [{ name: "a.txt" }, { name: "b.txt" }] });
    expect(await files.list("outputs/reports", 2, 2)).toMatchObject({ next_offset: null, entries: [{ name: "c.txt" }] });
    await expect(files.remove("files", "revision", check)).rejects.toThrow(/cannot be replaced or removed/);
  });
});
