import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ExternalMcpContext } from "../hub/ExternalMcpAccess";

interface Entry { uri: string; owner: string; path: string; mimeType: string; expiresAt: number; size: number; inode: number; modified: number }
const ownerFor = (context: ExternalMcpContext) => [context.connectionId, context.userId, context.organizationId, context.projectId, context.vmId].join(":");
const within = (root: string, path: string) => { const child = relative(root, path); return child !== ".." && !child.startsWith(`..${sep}`) && !child.startsWith(`workspaces${sep}`) && !isAbsolute(child); };
const ARTIFACT_FIELDS = new Set(["path", "uri", "requestPath", "resultPath"]);

/** Entries are opaque and bound to the persisted OAuth connection, never to a request grant. */
export class ExternalResources {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly roots: string[]) {}

  async normalize(result: CallToolResult, context: ExternalMcpContext): Promise<CallToolResult> {
    const structuredContent = result.structuredContent ? await this.clean(result.structuredContent, context) as Record<string, unknown> : undefined;
    const content: CallToolResult["content"] = [];
    for (const item of result.content) {
      if (item.type === "text") {
        let normalized: unknown;
        try { normalized = JSON.parse(item.text); }
        catch { normalized = item.text; }
        const text = await this.clean(normalized, context);
        content.push({ type: "text", text: typeof text === "string" ? text : JSON.stringify(text, null, 2) });
      } else if (item.type === "image") {
        if (Buffer.byteLength(item.data, "base64") > 12 * 1024 * 1024) throw new Error("External MCP image exceeds 12 MB.");
        content.push({ type: "image", data: item.data, mimeType: item.mimeType });
      } else if (item.type === "resource_link") {
        const uri = await this.clean(item.uri, context, "uri");
        if (typeof uri === "string" && uri.startsWith("cadground://")) content.push({ type: "resource_link", uri, name: "CADground artifact" });
      }
    }
    return { content, ...(structuredContent ? { structuredContent } : {}), ...(result.isError ? { isError: true } : {}) };
  }

  list(context: ExternalMcpContext) {
    this.expire();
    return [...this.entries.values()].filter((entry) => entry.owner === ownerFor(context)).map(({ uri, mimeType }) => ({ uri, mimeType, name: "CADground artifact" }));
  }

  async read(uri: string, context: ExternalMcpContext) {
    this.expire();
    const entry = this.entries.get(uri);
    if (!entry || entry.owner !== ownerFor(context)) throw new Error("This CADground resource does not belong to this connection.");
    try {
      const path = await this.allowedPath(entry.path);
      const info = await stat(path);
      if (info.ino !== entry.inode || info.size !== entry.size || info.mtimeMs !== entry.modified) throw new Error("Artifact changed.");
      let data = await readFile(path);
      if (entry.mimeType === "application/json") {
        const json = await this.clean(JSON.parse(data.toString("utf8")), context);
        data = Buffer.from(JSON.stringify(json));
      }
      return { contents: [{ uri, mimeType: entry.mimeType, blob: data.toString("base64") }] };
    } catch (error) {
      console.error("External MCP artifact is no longer available:", error);
      throw new Error("This CADground artifact changed or is unavailable. Request a new result.");
    }
  }

  private async clean(value: unknown, context: ExternalMcpContext, field?: string): Promise<unknown> {
    if (typeof value === "string") {
      const local = value.startsWith("file://") ? fileURLToPath(value) : value;
      if (isAbsolute(local)) return field && ARTIFACT_FIELDS.has(field) ? this.register(local, context) : "[private path]";
      return value.replace(/file:\/\/[^\s"<>]+/g, "[private file]")
        .replace(/\bhttps?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|10\.[^/]+|192\.168\.[^/]+)[^\s"<>]*/g, "[private runtime URL]")
        .replace(/\bhttps?:\/\/[^\s"<>]+\/(?:cadground|_cadground|hub)\/[^\s"<>]*/g, "[private runtime URL]")
        .replace(/\/(?:srv|opt|Users|home|tmp|var|private|workspace)\/[^\s"<>]+/g, "[private path]");
    }
    if (Array.isArray(value)) return Promise.all(value.map((item) => this.clean(item, context, field)));
    if (typeof value === "object" && value !== null) {
      const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await this.clean(item, context, key)]));
      return Object.fromEntries(entries);
    }
    return value;
  }

  private async allowedPath(path: string): Promise<string> {
    const normalized = await realpath(resolve(path));
    const roots = await Promise.all(this.roots.map(async (root) => {
      try { return await realpath(root); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    }));
    if (!roots.some((root) => root !== undefined && within(root, normalized))) throw new Error("Artifact is outside this project's allowed output roots.");
    return normalized;
  }

  private async register(path: string, context: ExternalMcpContext): Promise<string> {
    let normalized: string;
    try { normalized = await this.allowedPath(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error instanceof Error && error.message.startsWith("Artifact is outside"))) return "[private path]";
      console.error("External MCP artifact registration failed:", error);
      throw new Error("This CADground artifact is unavailable.");
    }
    let info;
    try { info = await stat(normalized); }
    catch (error) { console.error("External MCP artifact registration failed:", error); throw new Error("This CADground artifact is unavailable."); }
    if (!info.isFile() || info.size > 12 * 1024 * 1024) return "[artifact unavailable: file must be at most 12 MB]";
    this.expire();
    const owner = ownerFor(context);
    const existing = [...this.entries.values()].find((entry) => entry.owner === owner && entry.path === normalized && entry.modified === info.mtimeMs);
    if (existing) return existing.uri;
    if (this.entries.size >= 4096 || this.list(context).length >= 256) throw new Error("External MCP resource limit reached; disconnect and reconnect later.");
    const uri = `cadground://projects/${context.projectId}/artifacts/${randomUUID()}`;
    const extension = extname(normalized).toLowerCase();
    const mimeType = extension === ".png" ? "image/png" : extension === ".json" ? "application/json" : "application/octet-stream";
    this.entries.set(uri, { uri, owner, path: normalized, mimeType, expiresAt: Date.now() + 3_600_000, size: info.size, inode: info.ino, modified: info.mtimeMs });
    return uri;
  }

  private expire(): void { for (const [uri, entry] of this.entries) if (entry.expiresAt <= Date.now()) this.entries.delete(uri); }
}
