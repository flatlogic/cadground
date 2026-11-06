import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, link, rm, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { MAX_PROJECT_FILE_BYTES } from "../uploadPolicy";
import { resolveWorkspacePath, WorkspaceFileError } from "../hub/workspaceFiles";

export const FILE_CHUNK_BYTES = 512 * 1024;
const UPLOAD_TTL = 60 * 60_000;
type CheckAccess = () => Promise<void>;
type Revision = { path: string; byteLength: number; revision: string; modifiedAt: string };
interface Upload {
  owner: string;
  path: string;
  size: number;
  sha256: string;
  expected?: string;
  received: number;
  expires: number;
  file: string;
  handle?: FileHandle;
  result?: Revision & { sha256: string };
}

function fail(status: number, message: string): never { throw new WorkspaceFileError(status, message); }
function digest(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }

/** Only user files and outputs are exposed. Scene state, credentials and runtime files stay private. */
export class ProjectFiles {
  private readonly uploads = new Map<string, Upload>();
  private busy = false;

  constructor(private readonly root: string) {}

  private path(value: string, allowRoot = false): string {
    if (allowRoot && value === "") return value;
    const parts = value.split("/");
    if (value.length > 1024 || parts.length > 16 || !["files", "outputs"].includes(parts[0]!) ||
        parts.some(part => !part || part.startsWith(".") || part.trim() !== part ||
          Buffer.byteLength(part) > 255 || /[\\:\u0000-\u001f\u007f]/.test(part))) {
      fail(403, "Use a project-relative path under files/ or outputs/, without hidden folders, links or traversal.");
    }
    return value;
  }

  private async metadata(path: string, handle: FileHandle): Promise<Revision> {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.nlink !== 1n) fail(403, "Only regular project files without hard links are supported.");
    return { path, byteLength: Number(info.size), modifiedAt: new Date(Number(info.mtimeMs)).toISOString(),
      revision: digest([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")) };
  }

  private async openFile(path: string): Promise<FileHandle> {
    const file = await resolveWorkspacePath(this.root, this.path(path));
    // O_NONBLOCK prevents a malicious FIFO from hanging open; metadata rejects all non-files.
    return open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }

  private async info(path: string): Promise<Revision> {
    const handle = await this.openFile(path);
    try { return await this.metadata(path, handle); }
    finally { await handle.close(); }
  }

  private async destination(path: string, expected?: string): Promise<string> {
    this.path(path);
    if (!path.includes("/")) fail(403, "The files and outputs folders cannot be replaced or removed.");
    const parent = await resolveWorkspacePath(this.root, dirname(path));
    if (!(await lstat(parent)).isDirectory()) fail(400, "The parent path is not a directory.");
    let current: Revision;
    try { current = await this.info(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (expected !== undefined) fail(409, "The file was removed. Read the current project files before changing it.");
      return resolve(parent, basename(path));
    }
    if (expected === undefined) fail(409, "The file already exists. Read it and provide expected_revision to replace it.");
    if (current.revision !== expected) fail(409, "The file changed. Read it again before applying this change.");
    return resolve(parent, basename(path));
  }

  private async stagingRoot(): Promise<string> {
    // The Hub creates .cadground; check every parent before creating our private staging directory.
    await resolveWorkspacePath(this.root, ".cadground");
    const path = resolve(this.root, ".cadground", "mcp-uploads");
    await mkdir(path, { recursive: true, mode: 0o700 });
    return resolveWorkspacePath(this.root, ".cadground/mcp-uploads");
  }

  private decode(content: string, encoding: "utf8" | "base64"): Buffer {
    if (content.length > Math.ceil(FILE_CHUNK_BYTES / 3) * 4) fail(413, "A file tool call can contain at most 512 KiB. Use chunked upload for larger files.");
    const data = Buffer.from(content, encoding);
    if (data.length > FILE_CHUNK_BYTES) fail(413, "A file tool call can contain at most 512 KiB. Use chunked upload for larger files.");
    if (encoding === "base64" && data.toString("base64") !== content) fail(400, "File content must be canonical base64, without whitespace or a data-URL prefix.");
    return data;
  }

  private text(data: Buffer): string {
    if (data.includes(0)) fail(400, "This is a binary file. Read it with base64 encoding.");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(data); }
    catch { return fail(400, "This file is not UTF-8 text. Read it with base64 encoding."); }
  }

  private async writeAll(handle: FileHandle, data: Buffer, offset: number): Promise<void> {
    let written = 0;
    while (written < data.length) {
      const result = await handle.write(data, written, data.length - written, offset + written);
      if (result.bytesWritten === 0) throw new Error("Project file write made no progress.");
      written += result.bytesWritten;
    }
  }

  async operation<T>(run: () => Promise<T>): Promise<T> {
    if (this.busy) fail(409, "Another project file operation is in progress. Retry after it finishes.");
    this.busy = true;
    try {
      await this.expire();
      return await run();
    } finally { this.busy = false; }
  }

  async list(path = "", offset = 0, limit = 100) {
    this.path(path, true);
    const directory = await resolveWorkspacePath(this.root, path);
    const names = path === "" ? ["files", "outputs"] : (await readdir(directory)).filter(name => !name.startsWith(".")).sort();
    const entries = [];
    for (const name of names.slice(offset, offset + limit)) {
      const child = path ? `${path}/${name}` : name;
      const details = await lstat(resolve(directory, name));
      if (details.isSymbolicLink() || (!details.isDirectory() && (!details.isFile() || details.nlink !== 1))) continue;
      if (details.isDirectory()) entries.push({ path: child, name, kind: "directory" });
      else entries.push({ ...await this.info(child), name, kind: "file" });
    }
    return { path, entries, next_offset: offset + limit < names.length ? offset + limit : null, max_chunk_bytes: FILE_CHUNK_BYTES, max_file_bytes: MAX_PROJECT_FILE_BYTES };
  }

  async read(path: string, encoding: "utf8" | "base64", offset: number, length: number, expected?: string) {
    const handle = await this.openFile(path);
    try {
      const before = await this.metadata(path, handle);
      if (expected !== undefined && before.revision !== expected) fail(409, "The file changed. Restart the read using its current revision.");
      if (encoding === "utf8" && (offset !== 0 || before.byteLength > length)) fail(413, "Text reads return a complete file up to 512 KiB. Use base64 byte ranges for larger files.");
      if (offset > before.byteLength) fail(400, "The read offset is beyond the end of the file.");
      const buffer = Buffer.alloc(Math.min(length, before.byteLength - offset));
      let received = 0;
      while (received < buffer.length) {
        const { bytesRead } = await handle.read(buffer, received, buffer.length - received, offset + received);
        if (bytesRead === 0) fail(409, "The file changed during the read. Restart the read.");
        received += bytesRead;
      }
      if ((await this.metadata(path, handle)).revision !== before.revision) fail(409, "The file changed during the read. Restart the read.");
      return { ...before, encoding, content: encoding === "utf8" ? this.text(buffer) : buffer.toString("base64"),
        offset, bytes_read: received, next_offset: offset + received < before.byteLength ? offset + received : null };
    } finally { await handle.close(); }
  }

  private async publish(staged: string, path: string, expected: string | undefined, check: CheckAccess): Promise<Revision> {
    await check();
    const destination = await this.destination(path, expected);
    if (expected === undefined) await link(staged, destination);
    else await rename(staged, destination);
    await rm(staged, { force: true });
    return this.info(path);
  }

  async write(path: string, content: string, encoding: "utf8" | "base64", expected: string | undefined, check: CheckAccess) {
    const data = this.decode(content, encoding);
    await this.destination(path, expected);
    const staged = resolve(await this.stagingRoot(), randomUUID());
    const handle = await open(staged, "wx", 0o600);
    try {
      await this.writeAll(handle, data, 0);
      await handle.sync();
      return { ...await this.publish(staged, path, expected, check), sha256: digest(data) };
    } finally {
      await handle.close();
      await rm(staged, { force: true });
    }
  }

  async edit(path: string, oldText: string, newText: string, expected: string, replaceAll: boolean, check: CheckAccess) {
    const original = await this.read(path, "utf8", 0, FILE_CHUNK_BYTES, expected);
    const parts = original.content.split(oldText);
    if (parts.length === 1) fail(409, "The requested text was not found. Read the file again.");
    if (parts.length > 2 && !replaceAll) fail(409, "The requested text appears more than once. Provide a unique match or set replace_all.");
    const size = Buffer.byteLength(original.content) + (parts.length - 1) * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
    if (size > FILE_CHUNK_BYTES) fail(413, "The edited text exceeds 512 KiB. Use a chunked upload to replace larger files.");
    const updated = parts.join(newText);
    return { ...await this.write(path, updated, "utf8", expected, check), replacements: parts.length - 1 };
  }

  async move(path: string, destination: string, expected: string, check: CheckAccess) {
    if (path === destination) fail(400, "Choose a different destination path.");
    await check();
    const source = await this.destination(path, expected);
    const target = await this.destination(destination);
    // link is exclusive: an existing destination is never overwritten.
    await link(source, target);
    await unlink(source);
    return { ...await this.info(destination), previous_path: path };
  }

  async remove(path: string, expected: string, check: CheckAccess) {
    await check();
    await unlink(await this.destination(path, expected));
    return { deleted: path };
  }

  async directory(path: string, check: CheckAccess) {
    this.path(path);
    if (!path.includes("/")) fail(409, "The files and outputs folders already exist.");
    await check();
    const parent = await resolveWorkspacePath(this.root, dirname(path));
    await mkdir(resolve(parent, basename(path)), { mode: 0o700 });
    return { path, kind: "directory" };
  }

  private owned(id: string, owner: string): Upload {
    const upload = this.uploads.get(id);
    if (!upload || upload.owner !== owner) fail(404, "Upload not found for this MCP connection. Start a new upload if it expired or the project restarted.");
    return upload;
  }

  async begin(owner: string, path: string, size: number, sha256: string, expected: string | undefined = undefined, id: string = randomUUID()) {
    const existing = this.uploads.get(id);
    if (existing) {
      const previous = this.owned(id, owner);
      if (previous.path !== path || previous.size !== size || previous.sha256 !== sha256 || previous.expected !== expected) fail(409, "This upload ID was already used with different file details.");
      return { upload_id: id, next_offset: previous.received, completed: Boolean(previous.result), max_chunk_bytes: FILE_CHUNK_BYTES };
    }
    if (size > MAX_PROJECT_FILE_BYTES) fail(413, "Project files cannot exceed 8 GiB each.");
    if (this.uploads.size >= 4096) fail(429, "Too many recent uploads. Cancel a completed upload receipt or wait for it to expire.");
    const active = [...this.uploads.values()].filter(upload => !upload.result);
    if (active.length >= 8 || active.filter(upload => upload.owner === owner).length >= 4 || active.reduce((total, upload) => total + upload.size, size) > MAX_PROJECT_FILE_BYTES) {
      fail(429, "Too many incomplete uploads or more than 8 GiB reserved. Finish or cancel an existing upload first.");
    }
    await this.destination(path, expected);
    const staging = await this.stagingRoot();
    // In-memory sessions do not survive a restart. Reclaim abandoned staging files after their TTL.
    for (const name of await readdir(staging)) {
      const file = resolve(staging, name);
      if (/^[0-9a-f-]{36}$/.test(name) && ![...this.uploads.values()].some(upload => upload.file === file) &&
          (await lstat(file)).mtimeMs < Date.now() - UPLOAD_TTL) await rm(file, { force: true });
    }
    const file = resolve(staging, randomUUID());
    const handle = await open(file, "wx+", 0o600);
    this.uploads.set(id, { owner, path, size, sha256, expected, received: 0, expires: Date.now() + UPLOAD_TTL, file, handle });
    return { upload_id: id, next_offset: 0, completed: false, max_chunk_bytes: FILE_CHUNK_BYTES, expires_at: new Date(Date.now() + UPLOAD_TTL).toISOString() };
  }

  async chunk(owner: string, id: string, offset: number, content: string, check: CheckAccess) {
    const upload = this.owned(id, owner);
    if (upload.result) return { upload_id: id, next_offset: upload.received, completed: true };
    const data = this.decode(content, "base64");
    if (data.length === 0 || offset + data.length > upload.size || offset > upload.received) fail(400, "Chunk size or offset does not match the upload. Use next_offset and stay within the declared file size.");
    await check();
    if (offset < upload.received) {
      if (offset + data.length > upload.received) fail(409, "A retry must contain only bytes already acknowledged.");
      const previous = Buffer.alloc(data.length);
      const result = await upload.handle!.read(previous, 0, previous.length, offset);
      if (result.bytesRead !== data.length || !previous.equals(data)) fail(409, "The retried chunk differs from the bytes already uploaded.");
    } else {
      await this.writeAll(upload.handle!, data, offset);
      upload.received += data.length;
    }
    return { upload_id: id, next_offset: upload.received, completed: false };
  }

  async finish(owner: string, id: string, check: CheckAccess) {
    const upload = this.owned(id, owner);
    if (upload.result) return { ...upload.result, upload_id: id, completed: true };
    if (upload.received !== upload.size) fail(409, "The upload is incomplete. Send the remaining chunks before finishing.");
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(FILE_CHUNK_BYTES);
    for (let offset = 0; offset < upload.size;) {
      await check();
      const { bytesRead } = await upload.handle!.read(buffer, 0, Math.min(buffer.length, upload.size - offset), offset);
      if (!bytesRead) fail(409, "The staged file is incomplete. Cancel this upload and start again.");
      hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    if (hash.digest("hex") !== upload.sha256) fail(422, "The uploaded bytes do not match the declared SHA-256. Cancel this upload and start again.");
    await upload.handle!.sync();
    const result = await this.publish(upload.file, upload.path, upload.expected, check);
    await upload.handle!.close(); upload.handle = undefined;
    upload.result = { ...result, sha256: upload.sha256 };
    return { ...upload.result, upload_id: id, completed: true };
  }

  async cancel(owner: string, id: string) {
    const upload = this.owned(id, owner);
    await upload.handle?.close();
    await rm(upload.file, { force: true });
    this.uploads.delete(id);
    return { upload_id: id, cancelled: true, committed_file_preserved: Boolean(upload.result) };
  }

  private async expire() {
    for (const [id, upload] of this.uploads) {
      if (upload.expires <= Date.now()) await this.cancel(upload.owner, id);
    }
  }

  async close() {
    for (const [id, upload] of this.uploads) await this.cancel(upload.owner, id);
  }
}
