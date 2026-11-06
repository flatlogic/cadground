import { afterEach, expect, it, vi } from "vitest";
import { createMinimalGlb } from "../testing/createMinimalGlb";
import { loadPointCloudUrl, loadSceneAssetData } from "./loadPointCloud";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("loads a PLY from a workspace-scoped URL", async () => {
  const fixture = `ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
end_header
0 0 0
1 0 0
0 1 0
`;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(fixture, { status: 200 })),
  );

  const cloud = await loadPointCloudUrl(
    "http://127.0.0.1:5174/clouds/example/cloud.ply?workspace=example",
  );

  expect(cloud.geometry.getAttribute("position").count).toBe(3);
});

it("loads a GLB mesh, preserves its visual scene, and exposes indexed vertices", async () => {
  const bytes = createMinimalGlb();
  const asset = await loadSceneAssetData(
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
    "scaniverse-room.glb",
  );

  const positions = asset.geometry.getAttribute("position");
  expect(asset.sourceMesh).toBeDefined();
  expect(positions.count).toBe(3);
  expect(asset.geometry.getIndex()?.count).toBe(3);
  expect(positions.getX(2)).toBeCloseTo(0);
  expect(positions.getY(2)).toBeCloseTo(0);
  expect(positions.getZ(2)).toBeCloseTo(1);
  expect(asset.sourceMesh?.rotation.x).toBeCloseTo(Math.PI / 2);
  expect(asset.sourceMeshStatistics).toEqual({
    vertexCount: 3,
    faceCount: 1,
  });
});

it("loads a copied project GLB using its path parameter rather than the content endpoint", async () => {
  const bytes = createMinimalGlb();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(
    new Uint8Array(bytes).buffer, { status: 200 },
  )));
  const asset = await loadPointCloudUrl(
    "http://127.0.0.1:5174/project-files/content?path=files%2Fdemo-chair%2Fmesh.glb&workspace=default",
    "Copied chair",
    { sourceUpAxis: "Z" },
  );
  expect(asset.name).toBe("Copied chair");
  expect(asset.sourceMesh).toBeDefined();
  expect(asset.sourceMesh?.rotation.x).toBe(0);
  expect(asset.geometry.getAttribute("position").count).toBe(3);
});
