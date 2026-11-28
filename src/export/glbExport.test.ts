import { describe, expect, it } from "vitest";
import { Matrix4 } from "three";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { BrowserSceneDocument } from "../bridge/protocol";
import type { PointRegionMembership, SceneObjectState } from "../core/types";
import { maskFromIds } from "../geometry/regionMembership";
import { encodePointRegionMask } from "../geometry/pointRegionMask";
import { sourceTopologyKey } from "../geometry/sourceGeometry";
import { exportCadScene } from "./cadExport";
import {
  exportGlbScene,
  loadGlbExportSource,
  packGlb,
  parseGlbContainer,
} from "./glbExport";

const volume = {
  kind: "obb" as const,
  center: [0, 0, 0] as [number, number, number],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ],
  halfExtents: [10, 10, 10] as [number, number, number],
};
const owner = (id: string, region: string): SceneObjectState => ({
  id,
  name: id,
  class: "fixture",
  visibility: "clear",
  evidence: "observed",
  confidence: 1,
  representation: "source-topology",
  surfacePolicy: "not-applicable",
  validationRule: "Keep geometry",
  relationships: [],
  status: "planned",
  componentIds: [],
  sourceRegionIds: [region],
  color: "#123456",
  visible: true,
});

export const texturedFixture = () => {
  const positions = new Float32Array([0, 0, 0, 2, 0, 0, 0, 1, 0, 2, 1, 0]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const indices = new Uint32Array([0, 1, 2, 1, 3, 2]);
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    ),
    (c) => c.charCodeAt(0),
  );
  const binary = new Uint8Array(
    positions.byteLength + uv.byteLength + indices.byteLength + png.byteLength,
  );
  binary.set(new Uint8Array(positions.buffer));
  binary.set(new Uint8Array(uv.buffer), 48);
  binary.set(new Uint8Array(indices.buffer), 80);
  binary.set(png, 104);
  const json = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: binary.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 32 },
      { buffer: 0, byteOffset: 80, byteLength: 24 },
      { buffer: 0, byteOffset: 104, byteLength: png.length },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: "VEC3",
        min: [0, 0, 0],
        max: [2, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC2" },
      { bufferView: 2, componentType: 5125, count: 6, type: "SCALAR" },
    ],
    images: [{ bufferView: 3, mimeType: "image/png" }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [
      { magFilter: 9729, minFilter: 9729, wrapS: 10497, wrapT: 10497 },
    ],
    materials: [
      {
        name: "Original texture",
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicFactor: 0,
          roughnessFactor: 1,
        },
        doubleSided: true,
      },
    ],
    meshes: [
      {
        name: "Shared fixture",
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    nodes: [
      { mesh: 0, name: "Front" },
      { mesh: 0, name: "Rear", translation: [0, 0, 3] },
    ],
    scenes: [{ nodes: [0, 1] }],
    scene: 0,
  };
  return { bytes: packGlb(json, binary), name: "fixture.glb" };
};

const fixture = async () => {
  const source = texturedFixture();
  const loaded = await loadGlbExportSource(source);
  const engine = new CadgroundEngine();
  engine.setVisibility({ sourceMesh: true, pointCloud: false, cad: true });
  const membership: PointRegionMembership = {
    kind: "selection",
    items: [
      {
        kind: "face-mask",
        sourceKey: "shared-file:fixture",
        faceCount: 4,
        topologyKey: sourceTopologyKey(loaded.geometry),
        encoding: "base64-bitset-lsb0-v1",
        data: encodePointRegionMask(maskFromIds(4, [0])),
      },
    ],
  };
  const region = engine.addRegion(
    volume,
    0,
    0,
    "inspect",
    undefined,
    "Furniture face",
    membership,
  );
  engine.createObject(owner("Sofa", region.id));
  const document = (): BrowserSceneDocument => ({
    source: { kind: "shared-file", id: "fixture", name: source.name },
    scene: {
      ...engine.snapshot(),
      coordinates: { units: "meters", upAxis: "Z", handedness: "right" },
      pointCloud: {
        name: source.name,
        pointCount: 8,
        volume,
        centroid: [0, 0, 0],
        topology: {
          kind: "triangle-mesh",
          faceCount: 4,
          topologyKey: sourceTopologyKey(loaded.geometry),
        },
      },
    },
  });
  return { source, engine, region, document };
};

describe("textured scoped GLB export", () => {
  it("round trips exact face hiding, shared vertices, instance transforms, embedded texture and CAD scale", async () => {
    const { source, engine, document } = await fixture();
    engine.updateObject("Sofa", { visible: false });
    engine.addShape("box", {
      position: [5, 0, 1],
      parameters: { size: [1, 2, 2] },
    });
    const result = await exportGlbScene(document(), "visible", source);
    expect(result.counts).toMatchObject({ sourceFaces: 3, cadTriangles: 12 });
    const loaded = await loadGlbExportSource({
      bytes: result.bytes,
      name: "result.glb",
    });
    expect(loaded.geometry.index!.count / 3).toBe(15);
    // The first primitive is compacted; the unreferenced hidden corner cannot reappear as a point.
    expect(loaded.instances[0]!.geometry.getAttribute("position").count).toBe(
      3,
    );
    expect(
      Array.from(loaded.instances[0]!.geometry.getAttribute("uv").array),
    ).toEqual([1, 0, 1, 1, 0, 1]);
    expect(loaded.instances[1]!.matrix.elements[13]).toBeCloseTo(-3);
    const box = loaded.instances.at(-1)!;
    const point = box.geometry.getAttribute("position");
    expect(
      Math.max(...Array.from({ length: point.count }, (_, i) => point.getX(i))),
    ).toBe(5.5);
    box.matrix.elements.forEach((value, index) =>
      expect(value).toBeCloseTo(new Matrix4().elements[index]!, 10),
    );
    const { json, binary } = parseGlbContainer(result.bytes);
    expect(json.images![0]!.uri).toBeUndefined();
    const view = json.bufferViews![json.images![0]!.bufferView!]!;
    expect(
      Array.from(binary.subarray(view.byteOffset!, view.byteOffset! + 8)),
    ).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(JSON.stringify(json.materials)).toContain("baseColorTexture");
    expect(JSON.stringify(json.nodes)).toContain("Sofa");
    expect(source.bytes).toEqual(texturedFixture().bytes);
  });

  it("all includes hidden source, while both scopes omit explicit exclusions", async () => {
    const { source, engine, region, document } = await fixture();
    engine.updateObject("Sofa", { visible: false });
    expect(
      (await exportGlbScene(document(), "all", source)).counts.sourceFaces,
    ).toBe(4);
    engine.updateRegion(region.id, {
      mode: "exclude",
      reason: "Furniture omitted",
    });
    expect(
      (await exportGlbScene(document(), "all", source)).counts.sourceFaces,
    ).toBe(3);
    expect(
      (await exportGlbScene(document(), "visible", source)).counts.sourceFaces,
    ).toBe(3);
    engine.updateRegion(region.id, { mode: "inspect" });
    engine.updateObject("Sofa", { visible: true });
    expect(
      (await exportGlbScene(document(), "visible", source)).counts.sourceFaces,
    ).toBe(4);
  });

  it("honors the source mesh and point layer switches independently", async () => {
    const { source, engine, document } = await fixture();
    engine.setVisibility({ sourceMesh: false, pointCloud: true });
    expect(
      (await exportGlbScene(document(), "visible", source)).counts,
    ).toMatchObject({ sourceFaces: 0, sourcePoints: 8 });
    engine.updateObject("Sofa", { visible: false });
    expect(
      (await exportGlbScene(document(), "visible", source)).counts,
    ).toMatchObject({ sourceFaces: 0, sourcePoints: 7 });
    engine.setVisibility({ sourceMesh: true, pointCloud: false });
    expect(
      (await exportGlbScene(document(), "visible", source)).counts,
    ).toMatchObject({ sourceFaces: 3, sourcePoints: 0 });
  });

  it("keeps legacy unscoped STL behavior and applies new explicit scopes", async () => {
    const { engine, document } = await fixture();
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
    );
    engine.updateComponent(mesh.id, { visible: false });
    expect((await exportCadScene(document(), "stl")).bytes.length).toBe(134);
    await expect(
      exportCadScene(document(), "stl", undefined, "visible"),
    ).rejects.toThrow(/no reconstructed/);
    expect(
      (await exportCadScene(document(), "stl", undefined, "all")).bytes.length,
    ).toBe(134);
    const region = engine.addRegion(
      volume,
      0,
      0,
      "exclude",
      "CAD omitted",
      "cad",
      { kind: "selection", items: [{ kind: "components", ids: [mesh.id] }] },
    );
    await expect(
      exportCadScene(document(), "stl", undefined, "all"),
    ).rejects.toThrow(/no reconstructed/);
    engine.updateRegion(region.id, { mode: "inspect" });
    expect(
      (await exportCadScene(document(), "stl", undefined, "all")).bytes.length,
    ).toBe(134);
  });

  it("does not duplicate extracted source triangles or restore excluded ones when the source layer is off", async () => {
    const { source, engine, region, document } = await fixture();
    const loaded = await loadGlbExportSource(source);
    engine.addMesh(
      [
        [0, 0, 0],
        [2, 0, 0],
        [0, 0, 1],
        [2, 0, 1],
      ],
      [
        [0, 1, 2],
        [1, 3, 2],
      ],
      "Extracted scan",
      false,
      {
        method: "source-topology",
        scope: "local",
        sourceFaceIds: [0, 1],
        sourceKey: "shared-file:fixture",
        sourceTopologyKey: sourceTopologyKey(loaded.geometry),
      },
    );
    expect(
      (await exportGlbScene(document(), "all", source)).counts,
    ).toMatchObject({ sourceFaces: 4, cadTriangles: 0 });
    engine.updateRegion(region.id, {
      mode: "exclude",
      reason: "Omit furniture",
    });
    engine.setVisibility({ sourceMesh: false, pointCloud: false, cad: true });
    expect((await exportGlbScene(document(), "visible")).counts).toMatchObject({
      sourceFaces: 0,
      cadTriangles: 1,
    });
    expect(
      (await exportCadScene(document(), "stl", undefined, "all")).bytes.length,
    ).toBe(134);
  });

  it("round trips point-only sources with colors and exact hidden-point membership", async () => {
    const engine = new CadgroundEngine();
    const membership: PointRegionMembership = {
      kind: "point-mask",
      sourceKey: "shared-file:points",
      pointCloudPointCount: 3,
      encoding: "base64-bitset-lsb0-v1",
      data: encodePointRegionMask(maskFromIds(3, [1])),
    };
    const region = engine.addRegion(
      volume,
      1,
      1,
      "inspect",
      undefined,
      "Hidden point",
      membership,
    );
    engine.createObject({ ...owner("point-owner", region.id), visible: false });
    const source = {
      name: "points.ply",
      bytes: new TextEncoder().encode(
        "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n0 1 2 255 0 0\n3 4 5 0 255 0\n6 7 8 0 0 255\n",
      ),
    };
    const document: BrowserSceneDocument = {
      source: { kind: "shared-file", id: "points", name: source.name },
      scene: {
        ...engine.snapshot(),
        coordinates: { units: "meters", upAxis: "Z", handedness: "right" },
        pointCloud: {
          name: source.name,
          pointCount: 3,
          volume,
          centroid: [3, 4, 5],
        },
      },
    };
    const result = await exportGlbScene(document, "visible", source);
    expect(result.counts).toMatchObject({ sourcePoints: 2, sourceFaces: 0 });
    const loaded = await loadGlbExportSource({
      bytes: result.bytes,
      name: "points.glb",
    });
    expect(loaded.geometry.index).toBeNull();
    expect(Array.from(loaded.geometry.getAttribute("position").array)).toEqual([
      0, 1, 2, 6, 7, 8,
    ]);
    expect(Array.from(loaded.geometry.getAttribute("color").array)).toEqual([
      1, 0, 0, 0, 0, 1,
    ]);
  });

  it("applies exact point exclusions to extracted CAD without removing an adjacent shared face", async () => {
    const { engine, document } = await fixture();
    engine.addMesh(
      [
        [0, 0, 0],
        [2, 0, 0],
        [0, 0, 1],
        [2, 0, 1],
      ],
      [
        [0, 1, 2],
        [1, 3, 2],
      ],
      "Extracted scan",
      false,
      {
        method: "source-topology",
        scope: "local",
        sourceFaceIds: [0, 1],
        sourcePointIds: [0, 1, 2, 3],
        sourceKey: "shared-file:fixture",
        sourceTopologyKey: document().scene.pointCloud.topology!.topologyKey,
      },
    );
    engine.addRegion(
      volume,
      3,
      0,
      "exclude",
      "Omit first triangle",
      "Exact points",
      {
        kind: "point-mask",
        sourceKey: "shared-file:fixture",
        pointCloudPointCount: 8,
        encoding: "base64-bitset-lsb0-v1",
        data: encodePointRegionMask(maskFromIds(8, [0, 1, 2])),
      },
    );
    engine.setVisibility({ sourceMesh: false, pointCloud: false, cad: true });
    expect(
      (await exportCadScene(document(), "stl", undefined, "all")).bytes.length,
    ).toBe(134);
    expect(
      (await exportGlbScene(document(), "visible")).counts.cadTriangles,
    ).toBe(1);
  });
});
