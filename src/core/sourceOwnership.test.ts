import { BufferGeometry, Float32BufferAttribute } from "three";
import { describe, expect, it } from "vitest";
import { CadgroundEngine } from "./CadgroundEngine";
import type {
  PointRegionMembership,
  SceneObjectState,
  SpatialVolume,
} from "./types";
import {
  encodePointRegionMask,
  pointIdsFromRegionMask,
} from "../geometry/pointRegionMask";
import {
  maskFromIds,
  regionMembershipCounts,
  sourceTopologyKey,
} from "../geometry/regionMembership";
import {
  objectSourceSelectionMasks,
  sourceRemovedPoints,
} from "../geometry/sourceGeometry";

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
const owner = (id: string, ...sourceRegionIds: string[]): SceneObjectState => ({
  id,
  name: id,
  class: "fixture",
  visibility: "clear",
  evidence: "observed",
  confidence: 1,
  representation: "source-topology",
  surfacePolicy: "not-applicable",
  validationRule: "Preserve source",
  relationships: [],
  status: "planned",
  componentIds: [],
  sourceRegionIds,
  color: "#123456",
  visible: true,
});
const fixture = () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new Float32BufferAttribute(
      [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 2, 0, 0, 2, 1, 0],
      3,
    ),
  );
  geometry.setIndex([0, 1, 2, 1, 3, 2, 1, 4, 5]);
  const engine = new CadgroundEngine(geometry);
  const points = (ids: number[]): PointRegionMembership => ({
    kind: "point-mask",
    sourceKey: "fixture",
    pointCloudPointCount: 6,
    encoding: "base64-bitset-lsb0-v1",
    data: encodePointRegionMask(maskFromIds(6, ids)),
  });
  const faces = (ids: number[]): PointRegionMembership => ({
    kind: "selection",
    items: [
      {
        kind: "face-mask",
        sourceKey: "fixture",
        faceCount: 3,
        topologyKey: sourceTopologyKey(geometry),
        encoding: "base64-bitset-lsb0-v1",
        data: encodePointRegionMask(maskFromIds(3, ids)),
      },
    ],
  });
  const region = (membership?: PointRegionMembership) => {
    const count = membership ? regionMembershipCounts(membership).points : 3;
    return engine.addRegion(
      volume,
      count,
      count,
      "inspect",
      undefined,
      undefined,
      membership,
    );
  };
  return { geometry, engine, points, faces, region };
};

describe("source point/face ownership", () => {
  it.each(["points", "faces"])(
    "rejects the second assignment atomically when %s are assigned first",
    (first) => {
      const { engine, points, faces, region } = fixture();
      const ids = {
        points: region(points([0, 1, 2])).id,
        faces: region(faces([0])).id,
      };
      const second = first === "points" ? "faces" : "points";
      engine.createObject(owner(first, ids[first as keyof typeof ids]));
      const before = engine.snapshot();
      expect(() => engine.createObject(owner(second, ids[second]))).toThrow(
        /1 source elements are already owned.*Unassign/,
      );
      expect(engine.snapshot()).toEqual(before);
    },
  );

  it("rejects rebinding and bound point edits without changing previous memberships", () => {
    const { engine, points, faces, region } = fixture();
    const face = region(faces([0]));
    const partial = region(points([4, 5]));
    const overlap = region(points([0, 1, 2]));
    engine.createObject(owner("face-owner", face.id));
    engine.createObject(owner("point-owner", partial.id));
    const before = engine.snapshot();
    expect(() =>
      engine.updateObject("point-owner", { sourceRegionIds: [overlap.id] }),
    ).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
    expect(() =>
      engine.updateRegion(partial.id, {
        membership: points([0, 1, 2]),
        sourcePointCount: 3,
        eligiblePointCount: 3,
      }),
    ).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
    expect(() =>
      engine.updateRegion(partial.id, {
        membership: faces([0]),
        sourcePointCount: 0,
        eligiblePointCount: 0,
      }),
    ).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
  });

  it("rejects editing a bound face region into a point owner's triangle", () => {
    const { engine, points, faces, region } = fixture();
    const point = region(points([0, 1, 2]));
    const face = region(faces([1]));
    engine.createObject(owner("point-owner", point.id));
    engine.createObject(owner("face-owner", face.id));
    const before = engine.snapshot();
    expect(() =>
      engine.updateRegion(face.id, { membership: faces([0]) }),
    ).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
  });

  it("commits region conversion only when object creation or rebinding succeeds", () => {
    const { engine, points, faces, region } = fixture();
    const face = region(faces([0]));
    const volumeRegion = region();
    engine.createObject(owner("face-owner", face.id));
    engine.createObject(owner("empty-owner"));
    const conversions = new Map([[volumeRegion.id, points([0, 1, 2])]]);
    const before = engine.snapshot();
    expect(() =>
      engine.createObject(owner("new-owner", volumeRegion.id), conversions),
    ).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
    expect(() =>
      engine.updateObject(
        "empty-owner",
        { sourceRegionIds: [volumeRegion.id] },
        conversions,
      ),
    ).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
    engine.updateObject("face-owner", { sourceRegionIds: [] });
    engine.updateObject(
      "empty-owner",
      { sourceRegionIds: [volumeRegion.id] },
      conversions,
    );
    expect(
      engine.snapshot().regions.find((region) => region.id === volumeRegion.id)!
        .membership,
    ).toEqual(points([0, 1, 2]));
  });

  it("resolves the union of an owner's regions before checking faces", () => {
    const { engine, points, faces, region } = fixture();
    const a = region(points([0]));
    const b = region(points([1, 2]));
    const face = region(faces([0]));
    engine.createObject(owner("point-owner", a.id));
    engine.createObject(owner("face-owner", face.id));
    const before = engine.snapshot();
    expect(() =>
      engine.updateObject("point-owner", { sourceRegionIds: [a.id, b.id] }),
    ).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
    engine.updateObject("face-owner", { sourceRegionIds: [] });
    engine.updateObject("point-owner", {
      sourceRegionIds: [a.id, b.id, face.id],
    });
    expect(() =>
      engine.updateObject("face-owner", { sourceRegionIds: [face.id] }),
    ).toThrow(/already owned/);
  });

  it("keeps adjacent faces visible after valid reassignment and reload", () => {
    const { engine, geometry, points, faces, region } = fixture();
    const oldFace = region(faces([0]));
    const adjacent = region(faces([1]));
    const point = region(points([0, 1, 2]));
    engine.createObject(owner("old-owner", oldFace.id));
    engine.createObject(owner("adjacent", adjacent.id));
    engine.updateObject("old-owner", { sourceRegionIds: [] });
    engine.createObject(owner("point-owner", point.id));
    engine.updateObject("point-owner", { visible: false });
    const restored = new CadgroundEngine();
    restored.restore(JSON.parse(JSON.stringify(engine.snapshot())), geometry);
    const hidden = () =>
      objectSourceSelectionMasks(
        restored.snapshot().objects.filter((object) => !object.visible),
        restored.snapshot().regions,
        geometry,
      );
    expect(pointIdsFromRegionMask(hidden().faces, 3)).toEqual([0]);
    expect(
      pointIdsFromRegionMask(sourceRemovedPoints(geometry, hidden()), 6),
    ).toEqual([0, 1, 2]);
    restored.updateObject("point-owner", { visible: true });
    expect(pointIdsFromRegionMask(hidden().faces, 3)).toEqual([]);
    expect(pointIdsFromRegionMask(hidden().points, 6)).toEqual([]);
  });

  it("does not combine separate owners' partial point selections into another owner's face", () => {
    const { engine, geometry, points, faces, region } = fixture();
    engine.createObject(owner("face-owner", region(faces([0])).id));
    engine.createObject({
      ...owner("first-point-owner", region(points([0])).id),
      visible: false,
    });
    engine.createObject({
      ...owner("second-point-owner", region(points([1, 2])).id),
      visible: false,
    });
    const snapshot = engine.snapshot();
    const hidden = objectSourceSelectionMasks(
      snapshot.objects.filter((object) => !object.visible),
      snapshot.regions,
      geometry,
    );
    expect(pointIdsFromRegionMask(hidden.faces, 3)).toEqual([]);
    expect(
      pointIdsFromRegionMask(sourceRemovedPoints(geometry, hidden), 6),
    ).toEqual([0, 1, 2]);
  });

  it("rejects conflicting saved ownership before replacing the current scene", () => {
    const { engine, geometry, points, faces, region } = fixture();
    const face = region(faces([0]));
    const point = region(points([0, 1, 2]));
    engine.createObject(owner("face-owner", face.id));
    const before = engine.snapshot();
    const invalid = structuredClone(before);
    invalid.objects.push(owner("point-owner", point.id));
    expect(() => engine.restore(invalid, geometry)).toThrow(/already owned/);
    expect(engine.snapshot()).toEqual(before);
  });

  it("requires topology for mixed ownership while preserving point-only headless scenes", () => {
    const { points, faces } = fixture();
    const engine = new CadgroundEngine();
    const a = engine.addRegion(
      volume,
      1,
      1,
      "inspect",
      undefined,
      undefined,
      points([0]),
    );
    const b = engine.addRegion(
      volume,
      1,
      1,
      "inspect",
      undefined,
      undefined,
      points([1]),
    );
    engine.createObject(owner("a", a.id));
    engine.createObject(owner("b", b.id));
    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().objects).toHaveLength(2);
    const face = engine.addRegion(
      volume,
      0,
      0,
      "inspect",
      undefined,
      undefined,
      faces([0]),
    );
    const before = engine.snapshot();
    expect(() => engine.createObject(owner("face-owner", face.id))).toThrow(
      /without the source topology/,
    );
    expect(engine.snapshot()).toEqual(before);
  });
});
