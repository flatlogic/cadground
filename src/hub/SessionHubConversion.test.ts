import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_POINT_CLOUD_UPLOAD_BYTES,
  type PointCloudConversionManifest,
} from "../conversion/types";
import { createMinimalGlb } from "../testing/createMinimalGlb";
import { SessionHub } from "./SessionHub";

const fixture = `ply
format ascii 1.0
element vertex 1
property float x
property float y
property float z
end_header
1 2 3
`;

const binaryFixture = (): Buffer => {
  const header = Buffer.from(`ply
format binary_little_endian 1.0
element vertex 2
property float x
property float y
property float z
property uchar red
property uchar green
property uchar blue
end_header
`, "ascii");
  const records = Buffer.alloc(2 * 15);
  records.writeFloatLE(1, 0);
  records.writeFloatLE(2, 4);
  records.writeFloatLE(3, 8);
  records.writeUInt8(255, 12);
  records.writeUInt8(128, 13);
  records.writeUInt8(0, 14);
  records.writeFloatLE(-4, 15);
  records.writeFloatLE(5, 19);
  records.writeFloatLE(6, 23);
  records.writeUInt8(23, 27);
  records.writeUInt8(101, 28);
  records.writeUInt8(132, 29);
  return Buffer.concat([header, records]);
};

const copcManifest = (
  name: string,
  byteLength: number,
  pointCount = 2,
): PointCloudConversionManifest => ({
  schemaVersion: 1,
  createdAt: "2026-09-17T00:00:00.000Z",
  status: "ready",
  source: {
    name: "source.laz",
    format: "LAZ",
    byteLength,
    sha256: "a".repeat(64),
    files: [
      {
        path: "source/source.laz",
        byteLength,
        sha256: "a".repeat(64),
        role: "primary",
      },
    ],
    authoritative: true,
  },
  backend: { name: "pdal", version: "test" },
  inspection: {
    pointCount,
    dimensions: [],
    metadata: {},
  },
  preview: {
    path: name,
    name,
    format: "COPC",
    byteLength,
    sha256: "b".repeat(64),
    pointCount,
    sourcePointCount: pointCount,
    sampled: false,
    sampleStep: 1,
    dimensions: [],
    coordinateTransform: {
      localized: true,
      sourceOrigin: [10, 20, 30],
      sourceFromPreview: {
        scale: [1, 1, 1],
        translation: [10, 20, 30],
      },
    },
  },
  extractedArtifacts: [],
  preservation: {
    sourceBytesCopiedVerbatim: true,
    sourceIsAuthoritative: true,
    previewIsDerived: true,
  },
  warnings: [],
  losses: [],
});

describe("SessionHub point-cloud conversion", () => {
  let hub: SessionHub | undefined;
  const temporaryRoots: string[] = [];

  afterEach(async () => {
    await hub?.stop();
    hub = undefined;
    await Promise.all(
      temporaryRoots.splice(0).map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });

  it("converts an interface upload and serves its preview and manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-hub-convert-"));
    temporaryRoots.push(root);
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(root, "clouds"),
      undefined,
      join(root, "conversions"),
    );
    await hub.start();

    const response = await fetch(`${hub.origin}/conversions`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("custom cloud.ply"),
      },
      body: fixture,
    });
    const body = (await response.json()) as {
      ok: boolean;
      id: string;
      previewAvailable: boolean;
      previewName: string;
      previewUrl: string;
      manifestUrl: string;
    };

    expect(response.status).toBe(201);
    expect(body.ok).toBe(true);
    expect(body.previewAvailable).toBe(true);
    expect(body.previewName).toBe("custom cloud.ply");

    const catalog = await fetch(`${hub.origin}/conversions`);
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({
      ok: true,
      conversions: [
        {
          id: body.id,
          status: "ready",
          source: { name: "custom cloud.ply", format: "PLY" },
          preview: { name: "custom cloud.ply", pointCount: 1 },
          previewUrl: body.previewUrl,
          manifestUrl: body.manifestUrl,
        },
      ],
    });

    const preview = await fetch(`${hub.origin}${body.previewUrl}`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("accept-ranges")).toBe("bytes");
    expect(await preview.text()).toBe(fixture);

    const range = await fetch(`${hub.origin}${body.previewUrl}`, {
      headers: { Range: "bytes=4-18" },
    });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe(
      `bytes 4-18/${Buffer.byteLength(fixture)}`,
    );
    expect(await range.text()).toBe(fixture.slice(4, 19));

    const headRange = await fetch(`${hub.origin}${body.previewUrl}`, {
      method: "HEAD",
      headers: { Range: "bytes=4-18" },
    });
    expect(headRange.status).toBe(206);
    expect(headRange.headers.get("accept-ranges")).toBe("bytes");
    expect(headRange.headers.get("content-length")).toBe("15");
    expect(headRange.headers.get("content-range")).toBe(
      `bytes 4-18/${Buffer.byteLength(fixture)}`,
    );
    expect(await headRange.text()).toBe("");

    const suffixRange = await fetch(`${hub.origin}${body.previewUrl}`, {
      headers: { Range: "bytes=-8" },
    });
    expect(suffixRange.status).toBe(206);
    expect(await suffixRange.text()).toBe(fixture.slice(-8));

    const invalidRange = await fetch(`${hub.origin}${body.previewUrl}`, {
      headers: { Range: "bytes=999999-1000000" },
    });
    expect(invalidRange.status).toBe(416);
    expect(invalidRange.headers.get("content-range")).toBe(
      `bytes */${Buffer.byteLength(fixture)}`,
    );

    const manifest = await fetch(`${hub.origin}${body.manifestUrl}`);
    expect(manifest.status).toBe(200);
    expect(await manifest.json()).toMatchObject({
      status: "ready",
      source: {
        name: "custom cloud.ply",
        format: "PLY",
        authoritative: true,
      },
      preview: {
        pointCount: 1,
        sampled: false,
      },
    });
  });

  it("restores uploaded conversions after a hub restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-hub-restore-"));
    temporaryRoots.push(root);
    const cloudRoot = join(root, "clouds");
    const conversionRoot = join(root, "conversions");
    hub = new SessionHub(
      "127.0.0.1",
      0,
      cloudRoot,
      undefined,
      conversionRoot,
    );
    await hub.start();
    const uploaded = await fetch(`${hub.origin}/conversions`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("restart.ply"),
      },
      body: fixture,
    });
    const upload = (await uploaded.json()) as {
      id: string;
      previewUrl: string;
    };
    expect(uploaded.status).toBe(201);

    await hub.stop();
    hub = new SessionHub(
      "127.0.0.1",
      0,
      cloudRoot,
      undefined,
      conversionRoot,
    );
    await hub.start();

    const catalog = await fetch(`${hub.origin}/conversions`);
    expect(await catalog.json()).toMatchObject({
      ok: true,
      conversions: [
        {
          id: upload.id,
          source: { name: "restart.ply" },
          previewUrl: upload.previewUrl,
        },
      ],
    });
    const preview = await fetch(`${hub.origin}${upload.previewUrl}`);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toBe(fixture);
  });

  it("reuses existing COPC conversions and exposes built-in COPC geometry without catalog duplication", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-hub-copc-scenes-"));
    temporaryRoots.push(root);
    const conversionRoot = join(root, "conversions");
    const bytes = Buffer.from("copc-fixture");
    const uploadedDirectory = join(conversionRoot, "legacy-copc");
    const builtinDirectory = join(
      conversionRoot,
      "builtin--tower-fixture",
    );
    await Promise.all([
      mkdir(uploadedDirectory, { recursive: true }),
      mkdir(builtinDirectory, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(uploadedDirectory, "legacy.copc.laz"), bytes),
      writeFile(
        join(uploadedDirectory, "manifest.json"),
        JSON.stringify(copcManifest("legacy.copc.laz", bytes.length)),
      ),
      writeFile(join(builtinDirectory, "tower.copc.laz"), bytes),
      writeFile(
        join(builtinDirectory, "manifest.json"),
        JSON.stringify(copcManifest("tower.copc.laz", bytes.length)),
      ),
    ]);
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(root, "clouds"),
      undefined,
      conversionRoot,
    );
    await hub.start();

    const catalog = (await (
      await fetch(`${hub.origin}/conversions`)
    ).json()) as { conversions: Array<{ id: string }> };
    expect(catalog.conversions.map(({ id }) => id)).toEqual([
      "legacy-copc",
    ]);

    const upgraded = await fetch(
      `${hub.origin}/conversions/legacy-copc/ensure-copc`,
      { method: "POST" },
    );
    expect(upgraded.status).toBe(200);
    expect(await upgraded.json()).toMatchObject({
      ok: true,
      conversion: {
        id: "legacy-copc",
        preview: { format: "COPC", pointCount: 2 },
      },
    });

    const prepared = await fetch(
      `${hub.origin}/geometry/scenes/builtin/tower-fixture`,
      {
        method: "POST",
        headers: { "X-CADground-Point-Count": "2" },
      },
    );
    expect(prepared.status).toBe(200);
    expect(await prepared.json()).toMatchObject({
      ok: true,
      prepared: true,
      asset: {
        format: "copc",
        pointCount: 2,
        sourceOrigin: [10, 20, 30],
      },
    });
  });

  it("prepares and reuses normalized uploaded PLY geometry on the server", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-hub-geometry-"));
    temporaryRoots.push(root);
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(root, "clouds"),
      undefined,
      join(root, "conversions"),
      join(root, "poisson"),
      join(root, "geometry"),
    );
    await hub.start();

    const fixtureBytes = binaryFixture();
    const uploaded = await fetch(`${hub.origin}/conversions`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("server-source.ply"),
      },
      body: fixtureBytes.buffer.slice(
        fixtureBytes.byteOffset,
        fixtureBytes.byteOffset + fixtureBytes.byteLength,
      ) as ArrayBuffer,
    });
    const upload = (await uploaded.json()) as { id: string };
    expect(uploaded.status).toBe(201);

    const prepare = (): Promise<Response> =>
      fetch(
        `${hub!.origin}/geometry/scenes/shared-file/${encodeURIComponent(upload.id)}`,
        {
          method: "POST",
          headers: { "X-CADground-Point-Count": "2" },
        },
      );
    const first = await prepare();
    const firstBody = (await first.json()) as {
      prepared: boolean;
      asset: {
        path: string;
        pointCount: number;
        bytes: number;
        scope: string;
      };
    };
    expect(first.status).toBe(200);
    expect(firstBody).toMatchObject({
      prepared: true,
      asset: {
        pointCount: 2,
        scope: "complete-active-scene",
      },
    });
    expect((await readFile(firstBody.asset.path)).length).toBe(
      firstBody.asset.bytes,
    );

    const second = await prepare();
    const secondBody = (await second.json()) as {
      asset: { path: string; bytes: number };
    };
    expect(second.status).toBe(200);
    expect(secondBody.asset).toEqual(firstBody.asset);
  });

  it("preserves and serves a self-contained GLB textured-mesh asset", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-hub-glb-"));
    temporaryRoots.push(root);
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(root, "clouds"),
      undefined,
      join(root, "conversions"),
    );
    await hub.start();
    const bytes = createMinimalGlb();
    const payload = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;

    const response = await fetch(`${hub.origin}/conversions`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("scaniverse room.glb"),
      },
      body: payload,
    });
    const body = (await response.json()) as {
      ok: boolean;
      previewName: string;
      previewUrl: string;
      manifestUrl: string;
    };

    expect(response.status).toBe(201);
    expect(body.ok).toBe(true);
    expect(body.previewName).toBe("scaniverse room.glb");

    const asset = await fetch(`${hub.origin}${body.previewUrl}`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("model/gltf-binary");
    expect(new Uint8Array(await asset.arrayBuffer())).toEqual(bytes);

    const manifest = await fetch(`${hub.origin}${body.manifestUrl}`);
    expect(await manifest.json()).toMatchObject({
      status: "ready",
      source: {
        name: "scaniverse room.glb",
        format: "GLB",
        authoritative: true,
      },
      inspection: {
        pointCount: 3,
        metadata: {
          faceCount: 1,
          meshCount: 1,
          materialCount: 1,
          externalResourceUris: [],
        },
      },
      preview: {
        name: "scaniverse room.glb",
        format: "GLB",
        pointCount: 3,
        sampled: false,
      },
    });
  });

  it("stores a complete user project, restores its scene, and serves only project files", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-user-project-"));
    temporaryRoots.push(root);
    const cloudRoot = join(root, "clouds");
    const conversionRoot = join(root, "legacy-conversions");
    const workspaceStateRoot = join(root, "workspace-state");
    const createHub = (): SessionHub =>
      new SessionHub(
        "127.0.0.1",
        0,
        cloudRoot,
        undefined,
        conversionRoot,
        join(root, "poisson"),
        join(root, "geometry"),
        undefined,
        "site-survey",
        workspaceStateRoot,
      );
    hub = createHub();
    await hub.start();

    const reportUpload = await fetch(`${hub.origin}/project-files`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("survey notes.pdf"),
      },
      body: "%PDF-1.7 companion",
    });
    expect(reportUpload.status).toBe(201);
    expect(await reportUpload.json()).toMatchObject({
      ok: true,
      file: {
        name: "survey notes.pdf",
        path: "files/survey notes.pdf",
      },
    });
    const duplicateUpload = await fetch(`${hub.origin}/project-files`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("survey notes.pdf"),
      },
      body: "replacement",
    });
    expect(duplicateUpload.status).toBe(409);
    expect(
      await readFile(
        join(
          workspaceStateRoot,
          "project",
          "files",
          "survey notes.pdf",
        ),
        "utf8",
      ),
    ).toBe("%PDF-1.7 companion");
    const sceneUpload = await fetch(`${hub.origin}/project-files`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("site.ply"),
      },
      body: fixture,
    });
    expect(sceneUpload.status).toBe(201);
    expect(
      await readFile(
        join(workspaceStateRoot, "project", "files", "site.ply"),
        "utf8",
      ),
    ).toBe(fixture);

    const activated = await fetch(`${hub.origin}/project-scene`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "site.ply" }),
    });
    const scene = (await activated.json()) as {
      id: string;
      previewUrl: string;
    };
    expect(activated.status).toBe(201);
    expect(scene.id).toBeTruthy();
    expect(await (await fetch(`${hub.origin}${scene.previewUrl}`)).text()).toBe(
      fixture,
    );

    await hub.stop();
    hub = createHub();
    await hub.start();
    expect(await (await fetch(`${hub.origin}${scene.previewUrl}`)).text()).toBe(
      fixture,
    );

    const outputPath = join(
      workspaceStateRoot,
      "project",
      "outputs",
      "comparison.pdf",
    );
    await writeFile(outputPath, "%PDF-1.7 generated", "utf8");
    const relativeFile = await fetch(
      `${hub.origin}/project-files/content?path=${encodeURIComponent("outputs/comparison.pdf")}`,
    );
    expect(relativeFile.status).toBe(200);
    expect(relativeFile.headers.get("content-type")).toBe("application/pdf");
    expect(await relativeFile.text()).toBe("%PDF-1.7 generated");
    const absoluteFile = await fetch(
      `${hub.origin}/project-files/content?path=${encodeURIComponent(outputPath)}`,
    );
    expect(absoluteFile.status).toBe(200);

    const outsidePath = join(root, "outside.txt");
    await writeFile(outsidePath, "private", "utf8");
    const outsideFile = await fetch(
      `${hub.origin}/project-files/content?path=${encodeURIComponent(outsidePath)}`,
    );
    expect(outsideFile.status).toBe(403);
  });

  it("rejects uploads larger than one GiB before reading their body", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-hub-limit-"));
    temporaryRoots.push(root);
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(root, "clouds"),
      undefined,
      join(root, "conversions"),
    );
    await hub.start();

    const response = await new Promise<{ status: number; body: string }>(
      (resolveResponse, rejectResponse) => {
        const request = httpRequest(
          `${hub!.origin}/conversions`,
          {
            method: "POST",
            headers: {
              "Content-Length": MAX_POINT_CLOUD_UPLOAD_BYTES + 1,
              "X-CADground-Filename": encodeURIComponent("too-large.ply"),
            },
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.on("end", () => {
              resolveResponse({
                status: incoming.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        request.on("error", rejectResponse);
        request.end();
      },
    );

    expect(response.status).toBe(413);
    expect(JSON.parse(response.body)).toEqual({
      ok: false,
      error: "Point-cloud uploads cannot exceed 1 GiB.",
    });
  });
});
