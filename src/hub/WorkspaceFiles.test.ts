import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_FILE_PREVIEW_BYTES, type WorkspaceFileListing } from "../workspaceFiles";
import { SessionHub } from "./SessionHub";
import { WorkspaceHub } from "./WorkspaceHub";

describe("workspace file browser", () => {
  let root: string;
  let hub: WorkspaceHub;
  const url = (endpoint: string, path = "", workspace = "default"): string =>
    `${hub.origin}${endpoint}?workspace=${workspace}&path=${encodeURIComponent(path)}`;
  const upload = (name: string, contents: string, workspace = "default") => fetch(url("/project-files", "", workspace), {
    method: "POST",
    headers: { "X-CADground-Filename": encodeURIComponent(name) },
    body: contents,
  });
  const listing = async (path = "", workspace = "default"): Promise<WorkspaceFileListing> => {
    const response = await fetch(url("/workspace-files", path, workspace));
    expect(response.status).toBe(200);
    return response.json() as Promise<WorkspaceFileListing>;
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-files-"));
    hub = new WorkspaceHub("127.0.0.1", 0, (id) => new SessionHub(
      "127.0.0.1", 0, join(root, id, "clouds"), undefined,
      join(root, id, "conversions"), join(root, id, "poisson"),
      join(root, id, "geometry"), undefined, id, join(root, id),
    ), root);
    await hub.start();
  });

  afterEach(async () => {
    await hub.stop();
    await rm(root, { recursive: true, force: true });
  });

  it("lists uploads, nested agent outputs, and saved scene files with metadata", async () => {
    expect((await upload("survey notes – <1>.txt", "survey")).status).toBe(201);
    const outputRoot = join(root, "default/project/outputs/reports");
    await mkdir(outputRoot);
    await writeFile(join(outputRoot, "report.md"), "# Report");
    const sceneRoot = join(root, "default/scenes/builtin--demo/scene");
    await mkdir(sceneRoot, { recursive: true });
    await writeFile(join(sceneRoot, "latest.json"), "{}");

    expect(await listing()).toMatchObject({
      path: "", uploadsPath: "project/files", outputsPath: "project/outputs",
      entries: expect.arrayContaining([
        expect.objectContaining({ name: "project", kind: "directory", canDelete: false }),
        expect.objectContaining({ name: "scenes", kind: "directory", canDelete: false }),
      ]),
    });
    expect((await listing("project/files")).entries).toEqual([
      expect.objectContaining({ name: "survey notes – <1>.txt", byteLength: 6, canDelete: true, modifiedAt: expect.any(String) }),
    ]);
    expect((await listing("project/outputs/reports")).entries[0]).toMatchObject({
      path: "project/outputs/reports/report.md", canDelete: true,
    });
    expect((await listing("scenes/builtin--demo/scene")).entries[0]).toMatchObject({
      name: "latest.json", canDelete: false,
    });
    const scene = await fetch(url("/workspace-files/content", "scenes/builtin--demo/scene/latest.json"));
    expect(scene.status).toBe(200);
    expect(await scene.text()).toBe("{}");
  });

  it("reads, downloads, and deletes files without overwriting duplicate uploads", async () => {
    expect((await upload("report.txt", "original")).status).toBe(201);
    expect((await upload("report.txt", "replacement")).status).toBe(409);
    const fileUrl = url("/workspace-files/content", "project/files/report.txt");
    expect(await (await fetch(fileUrl)).text()).toBe("original");
    const download = await fetch(`${fileUrl}&download=1`);
    expect(download.headers.get("content-disposition")).toContain("attachment;");
    expect(await download.text()).toBe("original");
    expect((await fetch(url("/workspace-files", "project/files/report.txt"), { method: "DELETE" })).status).toBe(200);
    expect((await listing("project/files")).entries).toEqual([]);
    expect((await fetch(fileUrl)).status).toBe(404);
    expect((await upload("empty.txt", "")).status).toBe(201);
    expect((await listing("project/files")).entries[0]?.byteLength).toBe(0);
  });

  it("keeps files and deletions isolated between workspaces", async () => {
    await upload("same.txt", "A", "workspace-a");
    await upload("same.txt", "B", "workspace-b");
    await fetch(url("/workspace-files", "project/files/same.txt", "workspace-a"), { method: "DELETE" });
    expect((await listing("project/files", "workspace-a")).entries).toEqual([]);
    expect(await (await fetch(url("/workspace-files/content", "project/files/same.txt", "workspace-b"))).text()).toBe("B");
    expect((await fetch(url("/workspace-files/content", "../workspace-b/project/files/same.txt", "workspace-a"))).status).toBe(403);
  });

  it("streams chat PDF downloads as attachments without weakening project file boundaries", async () => {
    const name = "Спецификация проекта.pdf";
    const bytes = Buffer.from("%PDF-1.4\nfixture\n%%EOF");
    await writeFile(join(root, "default/project/outputs", name), bytes);
    const fileUrl = url("/project-files/content", `outputs/${name}`);
    const inline = await fetch(fileUrl);
    expect(inline.headers.get("content-disposition")).toMatch(/^inline;/);
    await inline.arrayBuffer();
    const download = await fetch(`${fileUrl}&download=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/pdf");
    expect(download.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(download.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`);
    expect(download.headers.get("content-security-policy")).toBe("sandbox");
    expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
    const outside = join(root, "private.pdf");
    await writeFile(outside, "private");
    await symlink(outside, join(root, "default/project/outputs/linked.pdf"));
    for (const path of [outside, "../private.pdf", "outputs/linked.pdf"]) {
      expect((await fetch(`${url("/project-files/content", path)}&download=1`)).status).toBe(403);
    }
  });

  it("rejects traversal, absolute paths, and linked files or folders", async () => {
    const outside = join(root, "outside.txt");
    await writeFile(outside, "private");
    await symlink(outside, join(root, "default/project/files/linked.txt"));
    await symlink(root, join(root, "default/project/linked-folder"));
    expect((await listing("project/files")).entries[0]).toMatchObject({ kind: "symlink", canDelete: false });
    for (const path of ["../outside.txt", outside, "project/files/linked.txt", "project/linked-folder/outside.txt", "project\\files\\linked.txt", "bad\0path"]) {
      expect((await fetch(url("/workspace-files/content", path))).status).toBe(403);
      expect((await fetch(url("/workspace-files", path), { method: "DELETE" })).status).toBe(403);
    }
    expect((await fetch(url("/workspace-files", "project/linked-folder"))).status).toBe(403);
    expect(await readFile(outside, "utf8")).toBe("private");
  });

  it("protects managed files, conversion data, directories, and disallowed origins", async () => {
    await writeFile(join(root, "default/project/.cadground/state.json"), "{}");
    await upload("notes.txt", "notes");
    for (const path of ["workspace.json", "project/.cadground/state.json"]) {
      expect((await fetch(url("/workspace-files", path), { method: "DELETE" })).status).toBe(403);
    }
    expect((await fetch(url("/workspace-files", "project/files"), { method: "DELETE" })).status).toBe(400);
    expect((await fetch(url("/workspace-files", "project/files/notes.txt"), {
      method: "DELETE", headers: { Origin: "https://unrelated.example" },
    })).status).toBe(403);
    expect(await (await fetch(url("/workspace-files/content", "project/files/notes.txt"))).text()).toBe("notes");
    const preflight = await fetch(url("/workspace-files"), { method: "OPTIONS" });
    expect(preflight.headers.get("access-control-allow-methods")).toContain("DELETE");
  });

  it("bounds text previews and serves uploaded markup without executing it", async () => {
    await writeFile(join(root, "default/project/outputs/large.json"), "x".repeat(MAX_FILE_PREVIEW_BYTES + 1));
    const fileUrl = url("/workspace-files/content", "project/outputs/large.json");
    expect((await fetch(`${fileUrl}&preview=text`)).status).toBe(413);
    const download = await fetch(`${fileUrl}&download=1`);
    expect(download.status).toBe(200);
    expect((await download.text()).length).toBe(MAX_FILE_PREVIEW_BYTES + 1);
    await upload("untrusted.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svg = await fetch(url("/workspace-files/content", "project/files/untrusted.svg"));
    expect(svg.headers.get("content-security-policy")).toBe("sandbox");
    expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
    await svg.text();
  });

  it("reports missing paths and rejects listing a file", async () => {
    expect((await fetch(url("/workspace-files", "missing"))).status).toBe(404);
    await upload("notes.txt", "notes");
    expect((await fetch(url("/workspace-files", "project/files/notes.txt"))).status).toBe(400);
    expect((await fetch(url("/workspace-files/content", "project/files"))).status).toBe(400);
  });
});
