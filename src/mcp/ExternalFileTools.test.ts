import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionHub } from "../hub/SessionHub";
import type { ExternalMcpContext } from "../hub/ExternalMcpAccess";
import { FILE_CHUNK_BYTES } from "./ProjectFiles";

describe("project files through authenticated MCP HTTP", () => {
  let root: string, hub: SessionHub, revoked: boolean;
  const clients: Array<LegacyClient | ModernClient> = [];
  const grants = new Map<string, ExternalMcpContext>();
  const ensure = vi.fn(async () => { throw new Error("File tools must not start a renderer"); });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-mcp-file-http-")); revoked = false;
    hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"), () => { throw new Error("File tools must not start internal AI"); },
      join(root, "conversions"), join(root, "poisson"), join(root, "geometry"), undefined, "default", root);
    hub.setManagedRenderer({ ensure, authenticates: () => false, stop: async () => {} });
    hub.setExternalMcpAccess("http://127.0.0.1:5101", async (url, init) => {
      const token = String(url).split("/").pop()!;
      if (init?.method === "DELETE") { grants.delete(token); return new Response("{}"); }
      const context = grants.get(token);
      return new Response(JSON.stringify({ allowed: true, ...context }), { status: revoked || !context ? 403 : 200 });
    }, 30);
    await hub.start();
  });
  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map(client => client.close()));
    await hub.stop();
    await rm(root, { recursive: true, force: true });
    expect(ensure).not.toHaveBeenCalled(); ensure.mockClear(); grants.clear();
  });

  async function connect(modern = false, scopes = ["mcp:read", "mcp:write"]) {
    const projectId = randomUUID();
    const context: ExternalMcpContext = { projectId, userId: randomUUID(), organizationId: randomUUID(), vmId: randomUUID(), connectionId: randomUUID(), scopes,
      expiresAt: Date.now() + 120_000, resource: `https://cadground.test/api/mcp/projects/${projectId}` };
    const privateFetch: typeof fetch = async (input, init) => {
      const original = new Request(input, init); const token = randomBytes(32).toString("hex");
      grants.set(token, context);
      const headers = { ...Object.fromEntries(original.headers), "x-cadground-external-mcp-token": token,
        "x-cadground-mcp-context": Buffer.from(JSON.stringify(context)).toString("base64url") };
      const body = original.method === "GET" ? undefined : Buffer.from(await original.arrayBuffer());
      return new Promise((resolve, reject) => {
        const request = httpRequest(`${hub.origin}/external-mcp`, { method: original.method, headers, signal: original.signal }, response => {
          resolve(new Response(Readable.toWeb(response) as ReadableStream, { status: response.statusCode, headers: response.headers as Record<string, string> }));
        });
        request.on("error", reject); request.end(body);
      });
    };
    const client = modern ? new ModernClient({ name: "files-modern", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } }) : new LegacyClient({ name: "files-legacy", version: "1" });
    clients.push(client);
    const transport = modern ? new ModernTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch }) : new LegacyTransport(new URL(`${hub.origin}/external-mcp`), { fetch: privateFetch });
    await client.connect(transport as never);
    return client;
  }

  async function call(client: LegacyClient | ModernClient, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toEqual(JSON.parse((result.content as Array<{ text: string }>)[0]!.text));
    return result.structuredContent as Record<string, unknown>;
  }

  it.each([false, true])("lists, writes, edits, renames, downloads and deletes with a real client (modern=%s) on an unopened project", async modern => {
    const client = await connect(modern);
    const skill = await readFile(new URL("../../.agents/skills/cadground/SKILL.md", import.meta.url), "utf8");
    expect(client.getInstructions()).toContain(skill);
    expect((await client.callTool({ name: "get_cadground_skill", arguments: {} })).content).toEqual([{ type: "text", text: skill }]);
    const catalog = (await client.listTools()).tools;
    expect(catalog.find(tool => tool.name === "delete_file")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(catalog.find(tool => tool.name === "read_file")?.annotations).toHaveProperty("readOnlyHint", true);
    expect((await call(client, "list_files")).entries).toHaveLength(2);
    await call(client, "create_directory", { path: "outputs/roof" });
    const saved = await call(client, "write_file", { path: "outputs/roof/area.md", content: "3900 m²\n/home/user/source", encoding: "utf8" });
    const read = await call(client, "read_file", { path: saved.path });
    expect(read.content).toBe("3900 m²\n/home/user/source");
    const edited = await call(client, "edit_file", { path: saved.path, expected_revision: read.revision, old_text: "3900", new_text: "3950" });
    const stale = await client.callTool({ name: "delete_file", arguments: { path: saved.path, expected_revision: read.revision } });
    expect(stale.isError).toBe(true);
    const moved = await call(client, "rename_file", { path: saved.path, destination: "files/area.md", expected_revision: edited.revision });
    const downloaded = await call(client, "read_file", { path: moved.path, encoding: "base64", expected_revision: moved.revision });
    expect(Buffer.from(downloaded.content as string, "base64").toString()).toBe("3950 m²\n/home/user/source");
    await call(client, "delete_file", { path: moved.path, expected_revision: moved.revision });
    expect((await call(client, "list_files", { path: "files" })).entries).toEqual([]);
  }, 60_000);

  it("transfers a binary report over multiple authenticated requests and rejects another connection's upload", async () => {
    const client = await connect();
    const data = Buffer.alloc(FILE_CHUNK_BYTES + 123, 0xb3); data.write("%PDF-1.7\n");
    const path = "outputs/report.pdf";
    const upload = await call(client, "begin_file_upload", { path, byte_length: data.length, sha256: createHash("sha256").update(data).digest("hex"), upload_id: randomUUID() });
    const other = await connect();
    expect((await other.callTool({ name: "finish_file_upload", arguments: { upload_id: upload.upload_id } })).isError).toBe(true);
    const first = { upload_id: upload.upload_id, offset: 0, content: data.subarray(0, FILE_CHUNK_BYTES).toString("base64") };
    await call(client, "upload_file_chunk", first);
    await call(client, "upload_file_chunk", first);
    expect((await call(client, "list_files", { path: "outputs" })).entries).toEqual([]);
    await call(client, "upload_file_chunk", { upload_id: upload.upload_id, offset: FILE_CHUNK_BYTES, content: data.subarray(FILE_CHUNK_BYTES).toString("base64") });
    const completed = await call(client, "finish_file_upload", { upload_id: upload.upload_id });
    expect(completed.byteLength).toBe(data.length);
    expect(await readFile(join(root, "project", path))).toEqual(data);
    const part = await call(client, "read_file", { path, encoding: "base64", offset: FILE_CHUNK_BYTES, expected_revision: completed.revision });
    expect(Buffer.from(part.content as string, "base64")).toEqual(data.subarray(FILE_CHUNK_BYTES));
    await call(client, "cancel_file_upload", { upload_id: upload.upload_id });
    expect(await readFile(join(root, "project", path))).toEqual(data);
  }, 60_000);

  it("exposes only read tools to viewers and denies revoked requests before committing", async () => {
    const editor = await connect();
    const saved = await call(editor, "write_file", { path: "outputs/notes.txt", content: "retained" });
    const viewer = await connect(true, ["mcp:read"]);
    const names = (await viewer.listTools()).tools.map(tool => tool.name);
    expect(names).toContain("list_files"); expect(names).toContain("read_file");
    for (const name of ["write_file", "delete_file", "rename_file", "edit_file", "create_directory", "begin_file_upload", "upload_file_chunk", "finish_file_upload", "cancel_file_upload"]) {
      expect(names).not.toContain(name);
    }
    await expect(viewer.callTool({ name: "delete_file", arguments: { path: saved.path, expected_revision: saved.revision } })).rejects.toThrow(/not found/);
    expect((await call(viewer, "read_file", { path: saved.path })).content).toBe("retained");
    revoked = true;
    await expect(editor.callTool({ name: "write_file", arguments: { path: saved.path, content: "overwritten", expected_revision: saved.revision } })).rejects.toThrow(/access could not be confirmed/);
    expect(await readFile(join(root, "project/outputs/notes.txt"), "utf8")).toBe("retained");
  }, 60_000);
});
