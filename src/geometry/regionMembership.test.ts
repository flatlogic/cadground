import { describe, expect, it } from "vitest";
import { BufferGeometry, Float32BufferAttribute } from "three";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type {
  PointRegionMembership,
  SceneObjectState,
  SpatialVolume,
} from "../core/types";
import {
  encodePointRegionMask,
  pointIdsFromRegionMask,
} from "./pointRegionMask";
import {
  maskFromIds,
  regionMembershipCounts,
  objectEffectiveVisibility,
  meshTopologyKey,
} from "./regionMembership";
import {
  sourceSelectionMasks,
  sourceRemovedPoints,
  sourceTopologyKey,
} from "./sourceGeometry";
import { extractIndexedMesh } from "../reconstruction/extractIndexedMesh";

const volume: SpatialVolume = {
  kind: "obb",
  center: [0, 0, 0],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  halfExtents: [10, 10, 10],
};
const pointSelection = (ids: number[]): PointRegionMembership => ({
  kind: "point-mask",
  sourceKey: "fixture",
  pointCloudPointCount: 6,
  encoding: "base64-bitset-lsb0-v1",
  data: encodePointRegionMask(maskFromIds(6, ids)),
});
const object = (id: string, region: string): SceneObjectState => ({
  id,
  name: id,
  class: "fixture",
  visibility: "clear",
  evidence: "observed",
  confidence: 1,
  representation: "source-topology",
  surfacePolicy: "not-applicable",
  validationRule: "Preserve source geometry",
  relationships: [],
  status: "planned",
  componentIds: [],
  sourceRegionIds: [region],
  color: "#123456",
  visible: true,
});

describe("exact region membership", () => {
  it("updates active focus bounds when exact membership is replaced", () => {
    const engine = new CadgroundEngine();
    const region = engine.addRegion(
      volume,
      1,
      1,
      "inspect",
      undefined,
      "Moving selection",
      pointSelection([0]),
    );
    engine.setDroneFocus(undefined, { regionId: region.id });
    const nextVolume = {
      ...volume,
      center: [20, 0, 0] as [number, number, number],
    };
    engine.updateRegion(region.id, {
      volume: nextVolume,
      membership: pointSelection([5]),
    });
    expect(engine.getDrone().focus?.volume).toEqual(nextVolume);
    engine.updateRegion(region.id, { mode: "exclude", reason: "Omitted" });
    expect(engine.getDrone().focus).toBeUndefined();
  });
  it("rejects conflicting ownership atomically, including edits to bound regions", () => {
    const engine = new CadgroundEngine();
    const a = engine.addRegion(
      volume,
      2,
      2,
      "inspect",
      undefined,
      "a",
      pointSelection([0, 2]),
    );
    const b = engine.addRegion(
      volume,
      2,
      2,
      "inspect",
      undefined,
      "b",
      pointSelection([1, 3]),
    );
    engine.createObject(object("a", a.id));
    engine.createObject(object("b", b.id));
    expect(() =>
      engine.updateRegion(b.id, { membership: pointSelection([0, 1]) }),
    ).toThrow(/1 source elements/);
    expect(
      engine.snapshot().regions.find((region) => region.id === b.id)
        ?.membership,
    ).toEqual(pointSelection([1, 3]));
    engine.updateObject("a", { sourceRegionIds: [] });
    engine.updateRegion(b.id, { membership: pointSelection([0, 1]) });
    expect(() => engine.deleteRegion(b.id)).toThrow(/assigned/);
    engine.deleteObject("b");
    expect(engine.snapshot().regions).toHaveLength(2);
    expect(() => engine.deleteRegion(b.id)).not.toThrow();
  });

  it("keeps exact exclusions reversible and persists them with source bindings", () => {
    const engine = new CadgroundEngine();
    const region = engine.addRegion(
      volume,
      2,
      2,
      "inspect",
      undefined,
      "curved selection",
      pointSelection([0, 5]),
    );
    engine.createObject(object("furniture", region.id));
    const revision = engine.snapshot().modelRevision;
    engine.updateRegion(region.id, {
      mode: "exclude",
      reason: "Furniture omitted",
    });
    expect(engine.snapshot().modelRevision).toBeGreaterThan(revision);
    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().regions[0]?.membership).toEqual(
      pointSelection([0, 5]),
    );
    expect(restored.snapshot().objects[0]?.sourceRegionIds).toEqual([
      region.id,
    ]);
    restored.updateRegion(region.id, { mode: "inspect" });
    expect(restored.snapshot().regions[0]?.mode).toBe("inspect");
  });

  it("does not remove adjacent faces or shared vertices when one face is hidden", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], 3),
    );
    geometry.setIndex([0, 1, 2, 1, 3, 2]);
    const item = {
      kind: "face-mask" as const,
      encoding: "base64-bitset-lsb0-v1" as const,
      sourceKey: "fixture",
      topologyKey: sourceTopologyKey(geometry),
      faceCount: 2,
      data: encodePointRegionMask(maskFromIds(2, [0])),
    };
    const masks = sourceSelectionMasks([item], geometry, "fixture");
    expect(
      pointIdsFromRegionMask(sourceRemovedPoints(geometry, masks), 4),
    ).toEqual([0]);
    const extracted = extractIndexedMesh(geometry, {
      volume,
      excludedFaceMask: masks.faces,
    });
    expect(extracted?.faces).toHaveLength(1);
    expect(extracted?.vertices).toEqual([
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
    ]);
    expect(() =>
      sourceSelectionMasks([{ ...item, topologyKey: "changed" }], geometry),
    ).toThrow(/topology/);
  });

  it("converts selected points conservatively and extracts only exact faces", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(
        [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 2, 0, 0, 2, 1, 0],
        3,
      ),
    );
    geometry.setIndex([0, 1, 2, 1, 3, 2, 1, 4, 5]);
    const membership = pointSelection([0, 1, 2]);
    const masks = sourceSelectionMasks(
      membership.kind === "point-mask" ? [membership] : [],
      geometry,
    );
    expect(pointIdsFromRegionMask(masks.faces, 3)).toEqual([0]);
    const extracted = extractIndexedMesh(geometry, {
      volume,
      faceMask: masks.faces,
    });
    expect(extracted?.faces).toHaveLength(1);
  });

  it("supports zero-point CAD selections and inherited object visibility", () => {
    const engine = new CadgroundEngine();
    const shape = engine.addShape("box");
    const membership: PointRegionMembership = {
      kind: "selection",
      items: [{ kind: "components", ids: [shape.id] }],
    };
    const region = engine.addRegion(
      volume,
      0,
      0,
      "inspect",
      undefined,
      "CAD",
      membership,
    );
    expect(regionMembershipCounts(region.membership)).toEqual({
      points: 0,
      faces: 0,
      components: 1,
    });
    const parent = { ...object("parent", region.id), visible: false };
    const child = { ...object("child", region.id), parentObjectId: "parent" };
    expect(objectEffectiveVisibility(child, [parent, child])).toBe(false);
  });

  it("keeps whole-component ownership synchronized and rolls back conflicting replacement", () => {
    const engine = new CadgroundEngine();
    const first = engine.addShape("box");
    const second = engine.addShape("box");
    const membership = (id: string): PointRegionMembership => ({
      kind: "selection",
      items: [{ kind: "components", ids: [id] }],
    });
    const region = engine.addRegion(
      volume,
      0,
      0,
      "inspect",
      undefined,
      "CAD",
      membership(first.id),
    );
    engine.createObject(object("first-owner", region.id));
    expect(engine.snapshot().objects[0]?.componentIds).toEqual([first.id]);
    engine.createObject({
      ...object("second-owner", region.id),
      sourceRegionIds: [],
      componentIds: [second.id],
    });
    expect(() =>
      engine.updateRegion(region.id, { membership: membership(second.id) }),
    ).toThrow(/both|owned/);
    expect(engine.snapshot().objects[0]?.componentIds).toEqual([first.id]);
    engine.updateObject("second-owner", { componentIds: [] });
    engine.deleteObject("second-owner");
    engine.updateRegion(region.id, { membership: membership(second.id) });
    expect(engine.snapshot().objects[0]?.componentIds).toEqual([second.id]);
    engine.updateObject("first-owner", { sourceRegionIds: [] });
    expect(engine.snapshot().objects[0]?.componentIds).toEqual([]);
  });

  it("rejects whole/partial ownership conflicts and topology changes while faces are marked", () => {
    const engine = new CadgroundEngine();
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
        [1, 1, 0],
      ],
      [
        [0, 1, 2],
        [1, 3, 2],
      ],
    );
    const membership: PointRegionMembership = {
      kind: "selection",
      items: [
        {
          kind: "mesh-face-mask",
          meshId: mesh.id,
          topologyKey: meshTopologyKey(mesh),
          faceCount: 2,
          encoding: "base64-bitset-lsb0-v1",
          data: encodePointRegionMask(maskFromIds(2, [0])),
        },
      ],
    };
    const region = engine.addRegion(
      volume,
      0,
      0,
      "inspect",
      undefined,
      "One face",
      membership,
    );
    engine.createObject(object("partial-owner", region.id));
    expect(() =>
      engine.createObject({
        ...object("whole-owner", region.id),
        sourceRegionIds: [],
        componentIds: [mesh.id],
      }),
    ).toThrow(/owned|ownership/);
    expect(() =>
      engine.updateMesh(mesh.id, {
        faces: [
          [0, 1, 3],
          [0, 3, 2],
        ],
      }),
    ).toThrow(/stale mesh topology/);
    expect(engine.snapshot().meshes[0]?.faces).toEqual(mesh.faces);
  });
});
