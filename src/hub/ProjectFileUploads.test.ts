import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionHub } from "./SessionHub";

describe("project upload integrity", () => {
  let root: string;
  let hub: SessionHub;
  const upload = (name: string, body: string) => fetch(`${hub.origin}/project-files`, {
    method: "POST", headers: { "X-CADground-Filename": encodeURIComponent(name) }, body,
  });
  const content = (name: string) => fetch(`${hub.origin}/project-files/content?path=${encodeURIComponent(`files/${name}`)}`);
  const startStream = (name: string) => {
    let request!: ReturnType<typeof httpRequest>;
    const finished = new Promise<number>((resolve, reject) => {
      request = httpRequest(`${hub.origin}/project-files`, {
        method: "POST", headers: { "X-CADground-Filename": encodeURIComponent(name) },
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode!));
      });
      request.on("error", reject);
      request.write("first part");
    });
    return { request, finished };
  };
  const waitForStoredChunk = async () => {
    await vi.waitFor(async () => {
      const names = await readdir(join(root, "project"), { recursive: true });
      const sizes = await Promise.all(names.map(async name => {
        const info = await stat(join(root, "project", name));
        return info.isFile() ? info.size : 0;
      }));
      expect(sizes.some(size => size === "first part".length)).toBe(true);
    });
  };
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-upload-integrity-"));
    hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"), undefined,
      join(root, "conversions"), join(root, "poisson"), join(root, "geometry"),
      undefined, "upload-test", root);
    await hub.start();
  });
  afterEach(async () => {
    await hub.stop();
    await rm(root, { recursive: true, force: true });
  });

  it("does not expose an unfinished transfer as an uploaded file", async () => {
    const { request, finished } = startStream("pending.txt");
    try {
      await waitForStoredChunk();
      expect((await content("pending.txt")).status).toBe(404);
      const response = await fetch(`${hub.origin}/workspace-files?path=project/files`);
      expect((await response.json() as { entries: unknown[] }).entries).toEqual([]);
    } finally {
      request.end(" last part");
      expect(await finished).toBe(201);
    }
    expect(await (await content("pending.txt")).text()).toBe("first part last part");
  });

  it("removes an interrupted upload and allows a complete retry with the same name", async () => {
    const { request, finished } = startStream("retry.txt");
    await waitForStoredChunk();
    const rejected = expect(finished).rejects.toThrow("Controlled disconnect");
    request.destroy(new Error("Controlled disconnect"));
    await rejected;
    await vi.waitFor(() => expect((hub as unknown as { projectWrites: number }).projectWrites).toBe(0));
    expect((await content("retry.txt")).status).toBe(404);
    expect(await readdir(join(root, "project/.cadground/uploads"))).toEqual([]);
    expect((await upload("retry.txt", "complete retry")).status).toBe(201);
    expect(await (await content("retry.txt")).text()).toBe("complete retry");
  });

  it("publishes exactly one complete file when two uploads use the same name", async () => {
    const responses = await Promise.all([upload("same.txt", "first version"), upload("same.txt", "second version")]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    const winner = responses[0]!.status === 201 ? "first version" : "second version";
    expect(await (await content("same.txt")).text()).toBe(winner);
  });

  it.each(["survey notes – Łódź 日本語.txt", " trailing space.txt ", "empty.txt"])("preserves the name and exact bytes of %s", async name => {
    const bytes = name === "empty.txt" ? "" : "Known original — 0.90 m\n";
    expect((await upload(name, bytes)).status).toBe(201);
    const downloaded = await content(name);
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(bytes);
    expect(await readFile(join(root, "project/files", name), "utf8")).toBe(bytes);
  });

  it("rejects an advertised file above the production 8 GiB limit before receiving its body", async () => {
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(`${hub.origin}/project-files`, {
        method: "POST", headers: { "X-CADground-Filename": "too-large.txt", "Content-Length": 8 * 1024 ** 3 + 1 },
      }, response => {
        try {
          expect(response.statusCode).toBe(413);
          response.resume();
          response.on("end", () => { request.destroy(); resolve(); });
        } catch (error) { request.destroy(); reject(error); }
      });
      request.on("error", reject);
      request.flushHeaders();
    });
    expect((await content("too-large.txt")).status).toBe(404);
  });
  it.each([["broken.ply", ""], ["broken.ply", "not a point cloud"], ["broken.glb", "not a model"]])("rejects corrupt %s as a scene while preserving its stored bytes", async (name, bytes) => {
    expect((await upload(name!, bytes!)).status).toBe(201);
    const scene = await fetch(`${hub.origin}/project-scene`, {
      method: "POST", body: JSON.stringify({ filename: name }),
    });
    expect(scene.status).toBe(422);
    expect(await scene.json()).toMatchObject({ ok: false, status: "failed", error: expect.any(String) });
    expect(await (await content(name!)).text()).toBe(bytes);
    const valid = "ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n1 2 3\n";
    expect((await upload("valid.ply", valid)).status).toBe(201);
    const next = await fetch(`${hub.origin}/project-scene`, { method: "POST", body: JSON.stringify({ filename: "valid.ply" }) });
    expect(next.status).toBe(201);
    expect(await next.json()).toMatchObject({ ok: true, previewAvailable: true });
  });

  it.each(["source.zip", "source.rwp"])("preserves %s without reporting a successful scene preview", async name => {
    const bytes = "Preserved source fixture";
    expect((await upload(name, bytes)).status).toBe(201);
    const scene = await fetch(`${hub.origin}/project-scene`, { method: "POST", body: JSON.stringify({ filename: name }) });
    expect(scene.status).toBe(202);
    expect(await scene.json()).toMatchObject({ ok: true, status: "preserved-only", previewAvailable: false });
    expect(await (await content(name)).text()).toBe(bytes);
  });

  it("rejects a duplicate before waiting for its advertised body", async () => {
    expect((await upload("existing.txt", "original")).status).toBe(201);
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(`${hub.origin}/project-files`, { method: "POST",
        headers: { "X-CADground-Filename": "existing.txt", "Content-Length": 1024 ** 3 } }, response => {
        try {
          expect(response.statusCode).toBe(409);
          response.resume();
          response.on("end", () => { request.destroy(); resolve(); });
        } catch (error) { request.destroy(); reject(error); }
      });
      request.on("error", reject);
      request.flushHeaders();
    });
    expect(await (await content("existing.txt")).text()).toBe("original");
  });

});
