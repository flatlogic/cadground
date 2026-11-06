import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionHub } from "./SessionHub";
import * as projectSetup from "./projectSetup";
import { demoSceneById } from "../demoScenes";

// Exercise paired-file copying independently of which public demos are offered.
vi.mock("../demoScenes", async (importOriginal) => {
  const original = await importOriginal<typeof import("../demoScenes")>();
  return {
    ...original,
    DEMO_SCENES: [...original.DEMO_SCENES, original.demoSceneById("gabled-building")!, {
      id: "paired-demo-fixture", title: "Paired demo fixture", name: "Paired demo fixture",
      format: "GLB + PLY", description: "Test fixture", previewUrl: "/demo-previews/fixture.webp",
      url: "/scenes/test-pair/paired-demo-fixture/mesh.glb",
      previewSourceUrl: "/scenes/test-pair/paired-demo-fixture/cloud.ply",
      transform: { sourceUpAxis: "Z" as const },
    }],
  };
});

const ply = `ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n1 0 0\n0 1 0\n`;
describe("current-project initialization", () => {
  let root: string;
  let assets: string;
  let hub: SessionHub;
  const start = async (dataRoot = join(root, "data"), useRepositoryLibrary = false): Promise<void> => {
    hub = new SessionHub("127.0.0.1", 0, join(root, "artifacts/clouds"), undefined,
      join(root, "artifacts/conversions"), join(root, "artifacts/poisson"), join(root, "artifacts/geometry"),
      undefined, "default", dataRoot, undefined, join(root, "artifacts/builtin"), useRepositoryLibrary ? undefined : assets, join(root, "deployment-library"));
    await hub.start();
  };
  const setup = (demoId: unknown, origin?: string) => fetch(`${hub.origin}/project-setup`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ demoId }),
  });
  const status = async () => (await fetch(`${hub.origin}/project-setup`)).json();
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-project-setup-"));
    assets = join(root, "public");
    await mkdir(join(assets, "scenes/10_gabled_building"), { recursive: true });
    await writeFile(join(assets, "scenes/10_gabled_building/gabled-building.ply"), ply);
    await mkdir(join(assets, "scenes/test-pair/paired-demo-fixture"), { recursive: true });
    await writeFile(join(assets, "scenes/test-pair/paired-demo-fixture/cloud.ply"), ply);
    await writeFile(join(assets, "scenes/test-pair/paired-demo-fixture/mesh.glb"), "synthetic mesh bytes");
    await start();
  });
  afterEach(async () => {
    await hub.stop();
    await rm(root, { recursive: true, force: true });
  });

  it("keeps a new project uninitialized before any browser publishes", async () => {
    expect(await status()).toEqual({ ok: true, initialized: false });
    expect(await (await fetch(`${hub.origin}/health`)).json()).toMatchObject({ projectSetup: { initialized: false }, sceneCount: 0 });
  });
  it("copies the selected allowlisted demo and returns its durable shared-file identity", async () => {
    const response = await setup("gabled-building");
    expect(response.status, await response.text()).toBe(201);
    expect(await status()).toMatchObject({ initialized: true, scene: "upload:project-demo-gabled-building", source: { kind: "shared-file", id: "project-demo-gabled-building" } });
    expect(await readFile(join(root, "data/project/files/demo-gabled-building/gabled-building.ply"), "utf8")).toBe(ply);
    expect(await readdir(join(root, "data/project/files"))).toEqual(["demo-gabled-building"]);
    expect(await (await fetch(`${hub.origin}/health`)).json()).toMatchObject({ source: { id: "project-demo-gabled-building" }, projectSetup: { initialized: true } });
  });
  it.each(["gabled-building", "scaniverse-room"])("prepares %s from the repository library and preserves its license notice", async (demoId) => {
    await hub.stop();
    await start(join(root, "data"), true);
    const response = await setup(demoId);
    expect(response.status, await response.text()).toBe(201);
    const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
    expect(catalog.conversions[0].preview.pointCount).toBeGreaterThan(1000);
    if (demoId === "scaniverse-room") {
      const notice = await readFile(join(root, "data/project/files/demo-scaniverse-room/LICENSE.txt"), "utf8");
      expect(notice).toContain("Scaniverse");
      expect(notice).toContain("https://creativecommons.org/licenses/by-sa/4.0/");
      const source = await readFile(join(root, "data/project/files/demo-scaniverse-room/scaniverse-model 62.ply"));
      const original = await readFile(new URL("../../scenes/14_scaniverse_room/scaniverse-model 62.ply", import.meta.url));
      expect(source.equals(original)).toBe(true);
    }
  });
  it("makes repeated and concurrent setup requests idempotent and conflicts safe", async () => {
    const demos = ["gabled-building", "gabled-building", "paired-demo-fixture"];
    const responses = await Promise.all(demos.map((demo) => setup(demo)));
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    // Concurrent HTTP requests can reach the server in either order.
    const createdIndex = responses.findIndex((response) => response.status === 201);
    const selectedDemo = demos[createdIndex]!;
    for (const [index, response] of responses.entries()) {
      if (index === createdIndex) {
        continue;
      }
      if (demos[index] === selectedDemo) {
        expect(response.status).toBe(200);
      } else {
        expect(response.status).toBe(409);
      }
    }
    expect((await setup(selectedDemo)).status).toBe(200);
    const otherDemo = demos.find((demo) => demo !== selectedDemo)!;
    expect((await setup(otherDemo)).status).toBe(409);
    expect(await readdir(join(root, "data/project/files"))).toEqual([`demo-${selectedDemo}`]);
  });
  it("reserves initialization before copying so concurrent uploads cannot alter the new project", async () => {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const original = projectSetup.prepareProjectDemo;
    const spy = vi.spyOn(projectSetup, "prepareProjectDemo").mockImplementation(async (...args) => {
      entered();
      await waiting;
      return original(...args);
    });
    const creating = setup("gabled-building");
    try {
      await started;
      const upload = await fetch(`${hub.origin}/project-files`, {
        method: "POST", headers: { "X-CADground-Filename": "own.ply" }, body: ply,
      });
      expect(upload.status).toBe(409);
      const prepare = await fetch(`${hub.origin}/project-scene`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename: "own.ply" }),
      });
      expect(prepare.status).toBe(409);
    } finally {
      release();
      spy.mockRestore();
    }
    expect((await creating).status).toBe(201);
    expect(await readdir(join(root, "data/project/files"))).toEqual(["demo-gabled-building"]);
  });
  it("preserves the paired mesh bytes, cloud bytes and original mesh transform", async () => {
    expect((await setup("paired-demo-fixture")).status).toBe(201);
    const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
    const entry = catalog.conversions[0];
    expect(entry.projectDemo).toMatchObject({ demoId: "paired-demo-fixture", transform: { sourceUpAxis: "Z" } });
    expect(await (await fetch(`${hub.origin}${entry.projectDemo.meshUrl}`)).text()).toBe("synthetic mesh bytes");
    expect(await (await fetch(`${hub.origin}${entry.projectDemo.pointCloudUrl}`)).text()).toBe(ply);
  });
  it("restores after restart and after copying only the workspace data to a new root", async () => {
    await setup("paired-demo-fixture");
    await hub.stop();
    const pro = join(root, "pro-data");
    await cp(join(root, "data"), pro, { recursive: true });
    await rm(assets, { recursive: true });
    await start(pro);
    expect(await status()).toMatchObject({ initialized: true, demoId: "paired-demo-fixture" });
    const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
    expect(await (await fetch(`${hub.origin}${catalog.conversions[0].projectDemo.meshUrl}`)).text()).toBe("synthetic mesh bytes");
    expect(await (await fetch(`${hub.origin}${catalog.conversions[0].previewUrl}`)).text()).toBe(ply);
  });
  it.each(["drone-roof-inspection"])("prepares %s from its real mesh and preserves it independently of the demo library", async (demoId) => {
    await hub.stop();
    await start(join(root, "data"), true);
    const response = await setup(demoId);
    expect(response.status, await response.text()).toBe(201);
    const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
    expect(catalog.conversions[0].preview.pointCount).toBeGreaterThan(1000);
    const demo = demoSceneById(demoId)!;
    const filename = demo.url!.split("/").at(-1)!;
    const source = await readFile(join(root, `data/project/files/demo-${demoId}/${filename}`));
    const original = await readFile(new URL(`../..${demo.url}`, import.meta.url));
    expect(source.equals(original)).toBe(true);
    if (demo.licenseNoticeUrl) {
      const notice = await readFile(join(root, `data/project/files/demo-${demoId}/LICENSE.txt`), "utf8");
      expect(notice).toContain("https://creativecommons.org/licenses/by/4.0/");
      expect(notice).toContain(demo.credit!.split(" · ")[0]);
    }
    await hub.stop();
    await start();
    expect(await status()).toMatchObject({ scene: `upload:project-demo-${demoId}` });
  }, 60_000);
  it("rejects unlisted scenes, traversal, malformed input and external browser origins", async () => {
    for (const id of ["demo", "e1", "starter-ship", "starter-stool", "starter-chair", "starter-table", "starter-crate", "../../private", "/scenes/private", null, {}]) {
      expect((await setup(id)).status).toBe(400);
    }
    expect((await setup("gabled-building", "https://evil.example")).status).toBe(403);
    expect(await status()).toMatchObject({ initialized: false });
  });
  it("never overwrites partially uploaded project files", async () => {
    const upload = await fetch(`${hub.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": "notes.pdf" }, body: "synthetic PDF" });
    expect(upload.status).toBe(201);
    expect((await setup("gabled-building")).status).toBe(409);
    expect(await readFile(join(root, "data/project/files/notes.pdf"), "utf8")).toBe("synthetic PDF");
  });
  it("recovers from a partially copied demo without leaving visible files", async () => {
    const cloud = join(assets, "scenes/test-pair/paired-demo-fixture/cloud.ply");
    await rm(cloud);
    expect((await setup("paired-demo-fixture")).status).toBe(503);
    expect(await readdir(join(root, "data/project/files"))).toEqual([]);
    await writeFile(cloud, ply);
    expect((await setup("paired-demo-fixture")).status).toBe(201);
  });
  it("accepts the trusted deployment library mount while keeping copied sources local", async () => {
    const scenes = join(assets, "scenes");
    const library = join(root, "deployment-library");
    await cp(scenes, library, { recursive: true });
    await rm(scenes, { recursive: true });
    await symlink(library, scenes);
    expect((await setup("paired-demo-fixture")).status).toBe(201);
    expect(await readFile(join(root, "data/project/files/demo-paired-demo-fixture/cloud.ply"), "utf8")).toBe(ply);
  });
  it("accepts the exact allowlisted Pro folder alias and rejects arbitrary folder links", async () => {
    const original = join(assets, "scenes/test-pair");
    const approved = join(root, "deployment-library/test-pair");
    await mkdir(join(root, "deployment-library"));
    await cp(original, approved, { recursive: true });
    await rm(original, { recursive: true });
    await symlink(approved, original);
    expect((await setup("paired-demo-fixture")).status).toBe(201);
  });
  it("rejects a Pro folder alias that differs from the configured deployment library", async () => {
    const original = join(assets, "scenes/test-pair");
    const outside = join(root, "outside-library/test-pair");
    const approved = join(root, "deployment-library/test-pair");
    await cp(original, outside, { recursive: true });
    await cp(original, approved, { recursive: true });
    await rm(original, { recursive: true });
    await symlink(outside, original);
    expect((await setup("paired-demo-fixture")).status).toBe(403);
  });
  it("rejects linked demo sources and workspace directories", async () => {
    const asset = join(assets, "scenes/10_gabled_building/gabled-building.ply");
    await rm(asset);
    await writeFile(join(root, "outside.ply"), ply);
    await symlink(join(root, "outside.ply"), asset);
    expect((await setup("gabled-building")).status).toBe(403);
    await rm(asset);
    await writeFile(asset, ply);
    await rm(join(root, "data/project/files"), {recursive:true});
    await symlink(assets, join(root, "data/project/files"));
    expect((await setup("gabled-building")).status).toBe(403);
  });
  it("keeps health and files accessible after deleting original demo mesh and points", async () => {
    await setup("paired-demo-fixture");
    for (const name of ["cloud.ply", "mesh.glb"]) {
      const path = encodeURIComponent(`project/files/demo-paired-demo-fixture/${name}`);
      const response = await fetch(`${hub.origin}/workspace-files?path=${path}`, { method: "DELETE" });
      expect(response.status).toBe(200);
    }
    await hub.stop();
    await start();
    expect((await fetch(`${hub.origin}/health`)).status).toBe(200);
    expect((await fetch(`${hub.origin}/workspace-files`)).status).toBe(200);
    expect(await status()).toMatchObject({ initialized: true });
    const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
    expect(catalog.conversions[0].projectDemo.meshUrl).toBeUndefined();
    expect(catalog.conversions[0].warnings).toHaveLength(2);
    expect(await (await fetch(`${hub.origin}${catalog.conversions[0].projectDemo.pointCloudUrl}`)).text()).toBe(ply);
  });
  it("prepares the user's file even if its basename matches the copied demo cloud", async () => {
    await setup("paired-demo-fixture");
    const ownPly = ply.replace("1 0 0", "7 0 0");
    await fetch(`${hub.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": "cloud.ply" }, body: ownPly });
    const response = await fetch(`${hub.origin}/project-scene`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename: "cloud.ply" }) });
    const own = await response.json();
    expect(response.status).toBe(201);
    expect(own.id).not.toBe("project-demo-paired-demo-fixture");
    expect(await (await fetch(`${hub.origin}${own.previewUrl}`)).text()).toBe(ownPly);
  });
  it("prepares new geometry after deleting and reuploading the same filename", async () => {
    const prepare = async () => (await fetch(`${hub.origin}/project-scene`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename: "own.ply" }) })).json();
    await fetch(`${hub.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": "own.ply" }, body: ply });
    const first = await prepare();
    await fetch(`${hub.origin}/workspace-files?path=project/files/own.ply`, { method: "DELETE" });
    const secondPly = ply.replace("1 0 0", "9 0 0");
    await fetch(`${hub.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": "own.ply" }, body: secondPly });
    const second = await prepare();
    expect(second.id).not.toBe(first.id);
    expect(await (await fetch(`${hub.origin}${second.previewUrl}`)).text()).toBe(secondPly);
    expect(await (await fetch(`${hub.origin}${first.previewUrl}`)).text()).toBe(ply);
  });
  it("finds a prepared user upload before first browser publish and survives a restart", async () => {
    await fetch(`${hub.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": "own.ply" }, body: ply });
    const prepared = await fetch(`${hub.origin}/project-scene`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename: "own.ply" }) });
    expect(prepared.status).toBe(201);
    const result = await prepared.json();
    expect(await status()).toMatchObject({ initialized: true, scene: `upload:${result.id}` });
    const again = await fetch(`${hub.origin}/project-scene`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename: "own.ply" }) });
    const next = await again.json();
    expect(next.id).not.toBe(result.id);
    expect(next.status).toBe("ready");
    await hub.stop();
    await start();
    expect(await status()).toMatchObject({ initialized: true, scene: `upload:${next.id}` });
    expect((await setup("gabled-building")).status).toBe(409);
  });
  it("explains how to install the optional tower and leaves the project available for retry", async () => {
    const result = await setup("transmission-tower-22");
    expect(result.status).toBe(404);
    expect(await result.text()).toContain("cadground-transmission-tower-22-v1.zip");
    expect(await status()).toEqual({ ok: true, initialized: false });
    expect((await setup("gabled-building")).status).toBe(201);
  });

  it("opens a prepared survey on Free without running a conversion and preserves it after source deletion", async () => {
    await hub.stop();
    const demo = demoSceneById("transmission-tower-22")!;
    const inputName = "transmission-tower-22.copc.laz";
    const model = "prepared COPC test payload";
    const manifest = {
      schemaVersion: 1, status: "ready", warnings: [], losses: [],
      source: { name: inputName, format: "LAZ", byteLength: model.length,
        files: [{ path: `source/${inputName}`, role: "primary" }] },
      preview: { path: `source/${inputName}`, name: inputName, format: "COPC",
        sampled: false, pointCount: 52294655, byteLength: model.length },
    };
    for (const [url, content] of [
      [demo.url!, "test mesh"], [demo.previewSourceUrl!, model], [demo.conversionManifestUrl!, JSON.stringify(manifest)],
      [demo.licenseNoticeUrl!, "Optelos · used with permission"],
    ]) {
      const path = join(assets, url!);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, content!);
    }
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "fixture-free-org");
    try {
      await start();
      const response = await setup(demo.id);
      expect(response.status, await response.text()).toBe(201);
      const directory = join(root, "data/project/files/demo-transmission-tower-22");
      expect(await readFile(join(directory, inputName), "utf8")).toBe(model);
      expect(await readFile(join(directory, "NOTICE.txt"), "utf8")).toContain("Optelos");
      await rm(join(directory, inputName));
      await hub.stop();
      await start();
      const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
      expect(catalog.conversions[0].preview).toMatchObject({ format: "COPC", pointCount: 52294655, sampled: false });
      expect(await status()).toMatchObject({ initialized: true, demoId: demo.id });
    } finally {
      vi.unstubAllEnvs();
    }
  });

});
