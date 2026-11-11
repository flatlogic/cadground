import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoSceneById } from "../demoScenes";
import { SessionHub } from "./SessionHub";
import { convertPointCloud } from "../conversion/convertPointCloud";

describe("Free upload restrictions", () => {
  let hub: SessionHub;
  let root: string;
  const start = async (free = true) => {
    if (free) vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "free-test-org");
    root = await mkdtemp(join(tmpdir(), "cadground-upload-policy-"));
    hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"), undefined, join(root, "conversions"));
    await hub.start();
  };
  afterEach(async () => {
    await hub?.stop();
    if (root) await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("publishes the server's Free formats despite a client-supplied Pro tier", async () => {
    await start();
    const response = await fetch(`${hub.origin}/upload-policy?plan=pro`, { headers: { "X-CADground-Plan": "pro" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, policy: {
      tier: "free", sceneExtensions: [".pcd", ".ply", ".glb", ".e57"], remoteConversion: false,
    } });
  });

  it.each(["hotel.laz", "HOTEL.LAS", "bundle.zip", "scan.rwp", "unrecognized.xyz"])("rejects %s before storing project bytes", async (name) => {
    await start();
    const response = await fetch(`${hub.origin}/project-files`, {
      method: "POST", headers: { "X-CADground-Filename": encodeURIComponent(name), "X-CADground-Plan": "pro" }, body: "not accepted",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("Pro") });
    expect(await readdir(join(root, "conversions", ".project", "files")).catch((error) => error.code)).toBe("ENOENT");
  });

  it.each(["/conversions", "/project-scene", "/conversions/old-upload/ensure-copc", "/builtin-scenes/hotel-alba/ensure-copc"])("blocks a Free conversion through %s", async (path) => {
    await start();
    const response = await fetch(`${hub.origin}${path}`, {
      method: "POST", headers: { "X-CADground-Filename": "hotel.laz", "Content-Type": "application/json" },
      body: path === "/project-scene" ? JSON.stringify({ filename: "hotel.laz" }) : "{}",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("Pro") });
  });

  it.runIf(demoSceneById("hotel-alba-tampa"))("streams a prepared survey on Free without requiring a server conversion", async () => {
    await start();
    const response = await fetch(`${hub.origin}/builtin-scenes/hotel-alba-tampa/ensure-copc`, { method: "POST" });
    expect(response.status).toBe(200);
    const { conversion } = await response.json();
    expect(conversion).toMatchObject({ status: "ready", preview: { format: "COPC", pointCount: 86_528_198 } });
    const range = await fetch(`${hub.origin}${conversion.previewUrl}`, { headers: { Range: "bytes=0-374" } });
    expect(range.status).toBe(206);
    const header = Buffer.from(await range.arrayBuffer());
    expect(header.length).toBe(375);
    expect(header.toString("ascii", 0, 4)).toBe("LASF");
    expect(header.readBigUInt64LE(247)).toBe(86_528_198n);
  });

  it.each(["report.doc", "report.docx", "brand.dotx", "report.odt", "brand.ott", "report.rtf"])("accepts the report template %s on Free", async (name) => {
    await start();
    const response = await fetch(`${hub.origin}/project-files`, {
      method: "POST", headers: { "X-CADground-Filename": name }, body: "report template fixture",
    });
    expect(response.status).toBe(201);
    const download = await fetch(`${hub.origin}/project-files/content?path=files/${name}`);
    expect(await download.text()).toBe("report template fixture");
  });

  it("keeps PDF attachments and native PLY scenes working on Free", async () => {
    await start();
    for (const [name, body] of [["brief.pdf", "%PDF-1.7"], ["test.ply", "ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n1 2 3\n"]]) {
      const uploaded = await fetch(`${hub.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": name! }, body });
      expect(uploaded.status).toBe(201);
    }
    const scene = await fetch(`${hub.origin}/project-scene`, { method: "POST", body: JSON.stringify({ filename: "test.ply" }) });
    expect(scene.status).toBe(201);
  });

  it("advertises LAS and LAZ as Pro-only without contacting a stale converter", async () => {
    vi.stubEnv("CADGROUND_CONVERTER_URL", "https://converter.invalid");
    await start();
    const response = await fetch(`${hub.origin}/conversions/capabilities`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ capabilities: { formats: {
      LAS: { preview: false, preservation: false, backend: "pro-required", reason: expect.stringContaining("Pro") },
      LAZ: { preview: false, preservation: false, backend: "pro-required" },
      PLY: { preview: true, preservation: true },
    } } });
  });

  it("does not restrict project attachment formats outside Free", async () => {
    await start(false);
    const response = await fetch(`${hub.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": "hotel.laz" }, body: "preserved source" });
    expect(response.status).toBe(201);
  });

  it("also blocks conversion helpers before creating output or accessing a source", async () => {
    await start();
    await expect(convertPointCloud({ inputPath: join(root, "hotel.laz"), outputDirectory: join(root, "converted") })).rejects.toThrow("Pro");
    expect(await readdir(join(root, "converted")).catch((error) => error.code)).toBe("ENOENT");
  });
});
