import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BROWSER_PROTOCOL_VERSION } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { SessionHub } from "./SessionHub";
import { workspaceFileBytes } from "./workspaceFiles";
import * as projectSetup from "./projectSetup";
import { createMinimalGlb } from "../testing/createMinimalGlb";
import { demoSceneById } from "../demoScenes";

vi.mock("node:fs/promises", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, writeFile: vi.fn(original.writeFile), rename: vi.fn(original.rename) };
});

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
    }, {
      id: "downloaded-demo-fixture", title: "Downloaded demo", name: "Downloaded demo",
      format: "GLB + PLY", description: "Test fixture", previewUrl: "/demo-previews/fixture.webp",
      url: "/scenes/test-pair/paired-demo-fixture/mesh.glb",
      previewSourceUrl: "/scenes/test-pair/paired-demo-fixture/cloud.ply",
      downloadArchive: "paired-demo-fixture.zip",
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
    vi.mocked(writeFile).mockReset();
    vi.mocked(rename).mockReset();
    vi.unstubAllEnvs();
  });

  it("loads an optional packaged demo from the persistent dataset folder", async () => {
    vi.stubEnv("CADGROUND_DATA_DIR", root);
    const downloaded = join(root, "deployment-library/scenes/test-pair/paired-demo-fixture");
    await mkdir(downloaded, { recursive: true });
    await writeFile(join(downloaded, "cloud.ply"), ply);
    await writeFile(join(downloaded, "mesh.glb"), "downloaded mesh bytes");
    await rm(join(assets, "scenes/test-pair"), { recursive: true });
    const response = await setup("downloaded-demo-fixture");
    expect(response.status, await response.text()).toBe(201);
    expect(await readFile(join(root, "data/project/files/demo-downloaded-demo-fixture/mesh.glb"), "utf8")).toBe("downloaded mesh bytes");
  });

  const upload = async (filename: string, body: BodyInit) => {
    const response = await fetch(`${hub.origin}/project-files`, {
      method: "POST", headers: { "X-CADground-Filename": encodeURIComponent(filename) }, body,
    });
    expect(response.status, await response.text()).toBe(201);
  };
  const openFile = (filename: string, mode = "auto") => fetch(`${hub.origin}/project-scene`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename, mode }),
  });
  it("starts with a Revit IFC exchange file and restores its elements and placement after restart", async () => {
    const file = await readFile(new URL("../../tests/fixtures/wall-mm.ifc", import.meta.url), "utf8");
    await upload("floor plan.ifc", file);
    for (const response of await Promise.all([openFile("floor plan.ifc"), openFile("floor plan.ifc")])) {
      expect(await response.json()).toMatchObject({ ok: true, scene: "model:floor plan.ifc" });
    }
    await hub.stop();
    await start();
    expect(await status()).toMatchObject({ initialized: true, scene: "model:floor plan.ifc" });
    const saved = await (await fetch(`${hub.origin}/project-scene?scene=model%3Afloor%20plan.ifc`)).json();
    expect(saved.document.scene.pointCloud).toMatchObject({ pointCount: 0, centroid: [5, 2, 2.5] });
    expect(saved.document.scene.objects).toHaveLength(1);
    expect(saved.document.scene.meshes[0].ifc).toMatchObject({
      type: "IfcWall", expressId: 15, globalId: "1abcdefghijklmnopqrstu",
      properties: { Pset_WallCommon: { FireRating: "2h", Reference: "Wall-200" }, Qto_WallBaseQuantities: { Length: 4000 } },
    });
    expect(await readFile(join(root, "data/project/files/floor plan.ifc"), "utf8")).toBe(file);
    expect((await (await fetch(`${hub.origin}/conversions`)).json()).savedScenes[0].value).toBe("model:floor plan.ifc");
  });
  it("distinguishes point PLY, mesh PLY and the two GLB modes", async () => {
    const faceted = ply.replace("end_header", "element face 1\nproperty list uchar int vertex_indices\nend_header") + "3 0 1 2\n";
    await upload("survey.ply", ply);
    await upload("panel.PLY", faceted);
    await upload("panel.glb", createMinimalGlb().slice().buffer);
    expect(await (await openFile("survey.ply")).json()).toMatchObject({ ok: true, previewAvailable: true });
    expect((await openFile("survey.ply", "model")).status).toBe(422);
    expect(await (await openFile("panel.PLY")).json()).toMatchObject({ scene: "model:panel.PLY" });
    expect(await (await openFile("panel.glb")).json()).toMatchObject({ ok: true, previewAvailable: true });
    expect(await (await openFile("panel.glb", "model")).json()).toMatchObject({ scene: "model:panel.glb" });
  });
  it.each([
    ["part.obj", "o Part\nv 0 0 0\nv 1 0 0\nv 0 1 0\nv 2 0 0\nf 1 2 3\nf 1 2 4\n", 1],
    ["part.stl", "solid panel\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1000 0 0\nvertex 0 1000 0\nendloop\nendfacet\nendsolid panel", 0],
  ] as const)("opens %s with its format units and retains usable faces", async (filename, data, omitted) => {
    await upload(filename, data);
    expect((await openFile(filename)).status).toBe(201);
    const { document } = await (await fetch(`${hub.origin}/project-scene?scene=model:${filename}`)).json();
    expect(document.scene.meshes[0].faces).toHaveLength(1);
    expect(document.scene.pointCloud.volume.halfExtents[0]).toBeCloseTo(0.5);
    if (omitted) {
      expect(document.scene.objects[0].importedModel.importWarnings).toEqual([expect.stringContaining("Omitted 1")]);
    }
  });

  it("publishes a Free OBJ only after a successful disk save and restores it after retry", async () => {
    await hub.stop();
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "test-free");
    await start();
    const obj = "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3\nf 1 3 4\n";
    await upload("part.obj", obj);
    vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error("Unknown system error -122, write"), {
      errno: -122, code: "Unknown system error -122",
    }));
    const failed = await openFile("part.obj");
    expect(failed.status).toBe(413);
    expect((await failed.json()).error).toContain("100 MB");
    expect(await status()).toMatchObject({ initialized: false });
    expect((await (await fetch(`${hub.origin}/conversions`)).json()).savedScenes).toEqual([]);
    const model = () => fetch(`${hub.origin}/project-scene?scene=model:part.obj`);
    expect((await model()).status).toBe(404);
    expect(await readFile(join(root, "data/project/files/part.obj"), "utf8")).toBe(obj);
    await hub.stop();
    await start();
    expect(await status()).toMatchObject({ initialized: false });
    expect((await openFile("part.obj")).status).toBe(201);
    const dir = join(root, "data/scenes/model--part%2Eobj/scene");
    const saved = await stat(join(dir, "latest.json.gz"));
    expect((await stat(join(dir, "model-checkpoints/latest.json.gz"))).ino).toBe(saved.ino);
    await hub.stop();
    vi.unstubAllEnvs();
    await start();
    const mesh = (await (await model()).json()).document.scene.meshes[0];
    expect(mesh.vertices).toHaveLength(4);
    expect(mesh.faces).toEqual([[0, 1, 2], [0, 2, 3]]);
  });

  it("stores an uploaded Free scan once across project setup and later conversions", async () => {
    await hub.stop();
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "test-free");
    await start();
    const filename = "scan.pcd";
    const header = "VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 30000\nHEIGHT 1\nPOINTS 30000\nDATA ascii\n";
    const source = header + "0 0 0\n".repeat(29_999) + "1 0 0\n";
    await upload(filename, source);
    const first = await (await openFile(filename)).json();
    const convert = async (body: string) => {
      const result = await fetch(`${hub.origin}/conversions`, {
        method: "POST", headers: { "X-CADground-Filename": filename }, body,
      });
      expect(result.status).toBe(201);
      return result.json();
    };
    const again = await convert(source);
    const project = join(root, "data/project");
    const original = await stat(join(project, "files", filename));
    const preserved = (id: string) => join(project, ".cadground/conversions", id, "source", filename);
    for (const { id } of [first, again]) {
      expect((await stat(preserved(id))).ino).toBe(original.ino);
    }
    expect(await workspaceFileBytes(project)).toBeLessThan(2 * original.size);

    const other = source.replace("1 0 0", "2 0 0");
    const changed = await convert(other);
    expect(await readFile(preserved(changed.id), "utf8")).toBe(other);
    expect(await readFile(preserved(first.id), "utf8")).toBe(source);
    expect((await fetch(`${hub.origin}/workspace-files?path=project/files/scan.pcd`, { method: "DELETE" })).status).toBe(200);
    await upload(filename, other);
    await hub.stop();
    await start();
    for (const { previewUrl } of [first, again]) {
      expect(await (await fetch(hub.origin + previewUrl)).text()).toBe(source);
    }
    expect(await (await fetch(hub.origin + changed.previewUrl)).text()).toBe(other);
  });

  it("explains a failed Free geometry write and keeps the previous capture", async () => {
    await hub.stop();
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "test-free");
    await start();
    await upload("scan.ply", ply);
    const { id } = await (await openFile("scan.ply", "scan")).json();
    const browser = new WebSocket(hub.origin.replace("http", "ws") + "/ws");
    await once(browser, "open");
    browser.send(JSON.stringify({
      kind: "hello", protocolVersion: BROWSER_PROTOCOL_VERSION, pageId: "capture", sceneId: "upload:" + id,
      document: {
        source: { kind: "shared-file", id, name: "scan.ply" },
        scene: { ...new CadgroundEngine().snapshot(), pointCloud: { name: "scan.ply", pointCount: 3 } },
      },
    }));
    await once(browser, "message");
    await (hub as unknown as { sessionSavePromise: Promise<void> }).sessionSavePromise;
    browser.close();
    const capture = (body: string) => fetch(hub.origin + "/geometry/pictures/capture", {
      method: "PUT", headers: { "X-CADground-Point-Count": "3" }, body,
    });
    const first = await capture(ply);
    expect(first.status).toBe(200);
    const { asset } = await first.json();
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("Unknown system error -122"), { errno: -122 }));
    const failed = await capture("replacement");
    expect(failed.status).toBe(413);
    expect((await failed.json()).error).toContain("100 MB");
    expect(await readFile(asset.path, "utf8")).toBe(ply);
  });

  it("reclaims old Free scan copies only when both files match the conversion", async () => {
    const source = "VERSION .7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 1\nHEIGHT 1\nPOINTS 1\nDATA ascii\n0 0 0\n";
    const other = source.replace("0 0 0", "1 0 0");
    const project = join(root, "data/project");
    const copies = [];
    // The local tier still makes the same separate copies as older Free versions.
    for (const name of ["same.pcd", "replaced.pcd", "changed.pcd", "deleted.pcd"]) {
      await upload(name, source);
      const { id } = await (await openFile(name)).json();
      const original = join(project, "files", name);
      const copy = join(project, ".cadground/conversions", id, "source", name);
      expect((await stat(original)).ino).not.toBe((await stat(copy)).ino);
      copies.push({ name, original, copy });
    }
    await hub.stop();
    await writeFile(copies[1]!.original, other);
    await writeFile(copies[2]!.copy, other);
    await rm(copies[3]!.original);
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "test-free");
    await start();
    expect((await stat(copies[0]!.original)).ino).toBe((await stat(copies[0]!.copy)).ino);
    expect(await readFile(copies[1]!.copy, "utf8")).toBe(source);
    expect(await readFile(copies[2]!.copy, "utf8")).toBe(other);
    expect(await readFile(copies[3]!.copy, "utf8")).toBe(source);
  });

  it("keeps malformed models out of project setup and preserves the original file", async () => {
    await upload("bad.stl", "missing triangle coordinates");
    expect((await openFile("bad.stl")).status).toBe(422);
    expect(await status()).toMatchObject({ initialized: false });
    expect(await readFile(join(root, "data/project/files/bad.stl"), "utf8")).toBe("missing triangle coordinates");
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
  it.each(["gabled-building", "terrace", "scaniverse-room"].filter(id => demoSceneById(id)))("prepares %s from the repository library and preserves its license notice", async (demoId) => {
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
  it.each(["lok-10-1", "skydio-telecom-tower", "drone-roof-inspection", "beach-house", "courtyard-paris"].filter(id => demoSceneById(id)))("prepares %s from its real mesh and preserves it independently of the demo library", async (demoId) => {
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
  it.runIf(demoSceneById("transmission-tower-22")?.downloadArchive)("explains how to install the optional tower and leaves the project available for retry", async () => {
    const result = await setup("transmission-tower-22");
    expect(result.status).toBe(404);
    expect(await result.text()).toContain("cadground-transmission-tower-22-v1.zip");
    expect(await status()).toEqual({ ok: true, initialized: false });
    expect((await setup("gabled-building")).status).toBe(201);
  });

  it.each(["transmission-tower-22", "hotel-alba-tampa"].filter(id => demoSceneById(id)))("opens prepared %s on Free and preserves it after source deletion", async (id) => {
    await hub.stop();
    const demo = demoSceneById(id)!;
    const inputName = `${id}.copc.laz`;
    const pointCount = demo.progressivePointCloud!.sourcePointCount;
    const model = "prepared COPC test payload";
    const manifest = {
      schemaVersion: 1, status: "ready", warnings: [], losses: [],
      source: { name: inputName, format: "LAZ", byteLength: model.length,
        files: [{ path: `source/${inputName}`, role: "primary" }] },
      preview: { path: `source/${inputName}`, name: inputName, format: "COPC",
        sampled: false, pointCount, byteLength: model.length },
    };
    for (const [url, content] of [
      ...(demo.previewSourceUrl ? [[demo.url!, "test mesh"]] : []),
      [demo.previewSourceUrl ?? demo.url!, model], [demo.conversionManifestUrl!, JSON.stringify(manifest)],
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
      const directory = join(root, `data/project/files/demo-${id}`);
      expect(await readFile(join(directory, inputName), "utf8")).toBe(model);
      expect(await readFile(join(directory, "NOTICE.txt"), "utf8")).toContain("Optelos");
      await rm(join(directory, inputName));
      await hub.stop();
      await start();
      const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
      expect(catalog.conversions[0].preview).toMatchObject({ format: "COPC", pointCount, sampled: false });
      expect(await status()).toMatchObject({ initialized: true, demoId: demo.id });
    } finally {
      vi.unstubAllEnvs();
    }
  });

});
