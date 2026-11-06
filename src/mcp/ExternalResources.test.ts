import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ExternalResources } from "./ExternalResources";
import type { ExternalMcpContext } from "../hub/ExternalMcpAccess";

const contextFor = (): ExternalMcpContext => ({ userId: randomUUID(), organizationId: randomUUID(), projectId: randomUUID(), vmId: randomUUID(), connectionId: randomUUID(), scopes: ["mcp:read"], expiresAt: Date.now() + 60000, resource: "https://test.invalid" });

describe("external MCP resources", () => {
  const directories: string[] = [];
  afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { force: true, recursive: true }); });
  async function setup() {
    const directory = await mkdtemp(resolve(tmpdir(), "cadground-external-resources-")); directories.push(directory);
    const root = resolve(directory, "output"); await mkdir(root);
    return { root, directory, resources: new ExternalResources([root]), context: contextFor() };
  }

  it("returns matching opaque text/structured links and lets a fresh request grant read them", async () => {
    const { root, resources, context } = await setup();
    const path = resolve(root, "view.png"); const image = Buffer.from("89504e470d0a1a0a", "hex"); await writeFile(path, image);
    const metadata = { path, uri: pathToFileURL(path).href };
    const result = await resources.normalize({ content: [{ type: "text", text: JSON.stringify(metadata) }, { type: "image", data: image.toString("base64"), mimeType: "image/png" }], structuredContent: metadata }, context);
    expect(result.structuredContent!.path).toMatch(/^cadground:\/\/projects\//);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(result.structuredContent);
    expect(JSON.stringify(result)).not.toContain(path);
    expect(result.content[1]).toHaveProperty("data", image.toString("base64"));
    const uri = result.structuredContent!.uri as string;
    const contents = await resources.read(uri, { ...context, expiresAt: Date.now() + 120000 });
    expect(contents.contents[0]!.blob).toBe(image.toString("base64"));
    await expect(resources.read(uri, { ...context, connectionId: randomUUID() })).rejects.toThrow(/does not belong/);
    await expect(resources.read(`${uri}/../../secret`, context)).rejects.toThrow(/does not belong/);
  });

  it("redacts escape paths and denies a replaced symlink or modified artifact", async () => {
    const { root, directory, resources, context } = await setup();
    const secret = resolve(directory, "secret.txt"); await writeFile(secret, "private");
    const link = resolve(root, "escape.txt"); await symlink(secret, link);
    const result = await resources.normalize({ content: [{ type: "text", text: `failed at ${secret}` }], structuredContent: { path: link } }, context);
    expect(result.structuredContent!.path).toBe("[private path]");
    expect(JSON.stringify(result)).not.toContain(directory);
    const file = resolve(root, "object.json"); await writeFile(file, "{}");
    const safe = await resources.normalize({ content: [], structuredContent: { path: file } }, context);
    await writeFile(file, "changed");
    await expect(resources.read(safe.structuredContent!.path as string, context)).rejects.toThrow(/changed/);
  });
  it("sanitizes JSON resource contents and never returns removed-file paths in errors", async () => {
    const { root, resources, context } = await setup();
    const file = resolve(root, "request.json");
    await writeFile(file, JSON.stringify({ request: { diagnosticPath: "/srv/cadground/instance/data/source.ply", sourceUri: "file:///etc/password" } }));
    const result = await resources.normalize({ content: [], structuredContent: { path: file } }, context);
    const uri = result.structuredContent!.path as string;
    const read = await resources.read(uri, context);
    const text = Buffer.from(read.contents[0]!.blob, "base64").toString("utf8");
    expect(text).not.toContain("/srv/"); expect(text).not.toContain("file://");
    await rm(file);
    let error: Error | undefined;
    try { await resources.read(uri, context); } catch (cause) { error = cause as Error; }
    expect(error!.message).toContain("unavailable"); expect(error!.message).not.toContain(root);
  });

  it("never treats user notes as an artifact registration or includes other workspace files", async () => {
    const { root, resources, context } = await setup();
    const file = resolve(root, "picture.png"); await writeFile(file, "image");
    const foreign = resolve(root, "workspaces", "foreign", "picture.png"); await mkdir(resolve(root, "workspaces", "foreign"), { recursive: true }); await writeFile(foreign, "foreign");
    const result = await resources.normalize({ content: [], structuredContent: { notes: file, name: file, path: foreign } }, context);
    expect(result.structuredContent).toEqual({ notes: "[private path]", name: "[private path]", path: "[private path]" });
    expect(resources.list(context)).toEqual([]);
  });

});
