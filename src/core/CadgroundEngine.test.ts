import { describe, expect, it } from "vitest";
import type {
  MeshState,
  ObbVolume,
  SceneObjectState,
  Vec3,
} from "./types";
import { deriveObjectGeometryBounds } from "../geometry/bounds";
import { CadgroundEngine } from "./CadgroundEngine";
import {
  createPointRegionMask,
  encodePointRegionMask,
  POINT_REGION_MASK_ENCODING,
  setPointRegionMaskPoint,
} from "../geometry/pointRegionMask";

const identityObb = (
  min: readonly [number, number, number],
  max: readonly [number, number, number],
): ObbVolume => ({
  kind: "obb",
  center: [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  halfExtents: [
    (max[0] - min[0]) / 2,
    (max[1] - min[1]) / 2,
    (max[2] - min[2]) / 2,
  ],
});

const sceneObject = (
  id: string,
  patch: Partial<Omit<SceneObjectState, "id">> = {},
): SceneObjectState => ({
  id,
  name: id,
  class: "structure",
  planningVolume: identityObb([-2, -1, 0], [2, 1, 3]),
  visibility: "clear",
  evidence: "observed",
  confidence: 1,
  representation: "analytic",
  surfacePolicy: "continuous",
  validationRule: "Match every observed boundary.",
  relationships: [],
  status: "planned",
  componentIds: [],
  color: "#ff8c32",
  visible: true,
  ...patch,
});

describe("CadgroundEngine", () => {
  it("adds a multipart imported model atomically and moves it as one object", () => {
    const engine = new CadgroundEngine();
    const revisionBefore = engine.snapshot().modelRevision;
    const imported = engine.addImportedModel({
      name: "Cabinet",
      parts: [
        {
          name: "Body",
          vertices: [
            [0, 0, 0],
            [1, 0, 0],
            [0, 1, 0],
          ],
          faces: [[0, 1, 2]],
          color: "#775533",
        },
        {
          name: "Door",
          vertices: [
            [0, 0, 1],
            [1, 0, 1],
            [0, 1, 1],
          ],
          faces: [[0, 1, 2]],
          color: "#aa8844",
        },
      ],
      source: {
        format: "glb",
        originalName: "cabinet.glb",
        projectFilePath: "files/cabinet.glb",
        unit: "meters",
        scaleMultiplier: 1,
        scaleToMeters: 1,
        sourceUpAxis: "Y",
        anchor: "bottom-center",
        position: [0, 0, 0],
      },
    });

    let snapshot = engine.snapshot();
    expect(snapshot.modelRevision).toBe(revisionBefore + 1);
    expect(imported.object).toMatchObject({
      id: "imported-model-1",
      evidence: "external-design",
      representation: "source-topology",
      componentIds: ["mesh-1", "mesh-2"],
    });
    expect(snapshot.meshes).toHaveLength(2);
    expect(snapshot.selectedObjectId).toBe("imported-model-1");

    engine.moveObject(imported.object.id, [2, 3, 4]);
    snapshot = engine.snapshot();
    expect(snapshot.meshes[0]?.vertices[0]).toEqual([2, 3, 4]);
    expect(snapshot.meshes[1]?.vertices[0]).toEqual([2, 3, 5]);
    expect(snapshot.objects[0]?.importedModel?.position).toEqual([2, 3, 4]);
    expect(snapshot.objects[0]?.planningVolume?.center).toEqual([2.5, 3.5, 4.5]);
  });

  it("creates, updates, slices, and deletes a basic shape", () => {
    const engine = new CadgroundEngine();
    const sphere = engine.addShape("sphere");

    expect(sphere.kind).toBe("sphere");
    expect(engine.snapshot().shapes).toHaveLength(1);

    engine.updateShape(sphere.id, {
      position: [1, 2, 3],
      parameters: { radius: 2.5 },
    });
    engine.cutShape(sphere.id, { z: 3, keep: "above" });

    const updated = engine.snapshot().shapes[0];
    expect(updated?.position).toEqual([1, 2, 3]);
    expect(updated?.parameters).toEqual({ radius: 2.5 });
    expect(updated?.cut).toEqual({ z: 3, keep: "above" });

    engine.deleteShape(sphere.id);
    expect(engine.snapshot().shapes).toHaveLength(0);
  });

  it("rejects invalid dimensions", () => {
    const engine = new CadgroundEngine();
    const box = engine.addShape("box");

    expect(() =>
      engine.updateShape(box.id, {
        parameters: { size: [2, 0, 4] },
      }),
    ).toThrow("greater than zero");
  });

  it("stores, updates, and restores an oriented box with its picked-point evidence", () => {
    const engine = new CadgroundEngine();
    const construction = {
      method: "manual-point-fit" as const,
      pointIds: [7, 8, 9, 10],
      points: [
        [0, 0, 0],
        [2, 0, 0],
        [0, 1, 0],
        [0, 0, 4],
      ] as Vec3[],
      pictureIds: ["picture-a", "picture-b"],
    };
    const box = engine.addShape("box", {
      position: [1, 2, 3],
      rotation: [5, -10, 25],
      parameters: { size: [2, 1, 4] },
      construction,
    });

    expect(box).toMatchObject({
      kind: "box",
      position: [1, 2, 3],
      rotation: [5, -10, 25],
      construction,
    });

    expect(() =>
      engine.addShape("box", {
        construction: {
          ...construction,
          pictureIds: ["picture-a", "picture-a"],
        },
      }),
    ).toThrow("at least two unique");

    engine.updateShape(box.id, { rotation: [0, 0, 45] });
    expect(engine.snapshot().shapes[0]?.rotation).toEqual([0, 0, 45]);

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot()).toEqual(engine.snapshot());
    expect(() =>
      restored.addShape("sphere", {
        rotation: [0, 0, 10],
      }),
    ).toThrow("Only box rotation is currently supported");
  });

  it("adds a fully positioned primitive through the shared command interface", () => {
    const engine = new CadgroundEngine();
    const initialPosition = engine.snapshot().camera.position;

    const shape = engine.execute({
      type: "shape.add",
      args: {
        kind: "cylinder",
        position: [2, 3, 4],
        parameters: { radius: 0.75, height: 6 },
      },
    });
    engine.execute({
      type: "camera.move",
      args: { forward: 1 },
    });

    expect(shape).toMatchObject({
      kind: "cylinder",
      position: [2, 3, 4],
      parameters: { radius: 0.75, height: 6 },
    });
    expect(engine.snapshot().camera.position).not.toEqual(initialPosition);
  });

  it("keeps independent drone poses and aliases camera to the selected drone", () => {
    const engine = new CadgroundEngine();
    const first = engine.getDrone();
    engine.camera.move({ right: 1 });
    const firstPosition = engine.getDrone(first.id).camera.position;

    const second = engine.spawnDrone("Inspection drone");
    expect(second.camera.position).toEqual(firstPosition);
    engine.execute({
      type: "camera.move",
      args: { droneId: second.id, forward: 2 },
    });

    const snapshot = engine.snapshot();
    expect(snapshot.drones).toHaveLength(2);
    expect(snapshot.selectedDroneId).toBe(second.id);
    expect(snapshot.camera).toEqual(engine.getDrone(second.id).camera);
    expect(engine.getDrone(first.id).camera.position).toEqual(firstPosition);
    expect(engine.getDrone(second.id).camera.position).not.toEqual(firstPosition);
  });

  it("selects, deletes, restores, and switches POV for a drone fleet", () => {
    const engine = new CadgroundEngine();
    const first = engine.getDrone();
    const second = engine.spawnDrone();
    engine.setViewportMode("drone");
    engine.selectDrone(first.id);

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot()).toEqual(engine.snapshot());
    expect(restored.snapshot().viewportMode).toBe("drone");

    expect(restored.deleteDrone(second.id).id).toBe(first.id);
    expect(restored.snapshot().drones).toHaveLength(1);
    expect(() => restored.deleteDrone(first.id)).toThrow(
      "at least one drone",
    );
  });

  it("keeps non-destructive focus independently on each drone", () => {
    const engine = new CadgroundEngine();
    const first = engine.getDrone();
    const shape = engine.addShape("box");
    const region = engine.addRegion(
      identityObb([-2, -3, 0], [2, 3, 5]),
      120,
    );
    const revision = engine.snapshot().modelRevision;
    engine.setDroneFocus(first.id, {
      regionId: region.id,
      objectIds: [shape.id],
    });
    const second = engine.spawnDrone("Detail drone");
    engine.setDroneFocus(second.id, {
      volume: identityObb([10, 10, 0], [12, 12, 4]),
    });

    expect(engine.getDrone(first.id).focus).toEqual({
      regionId: region.id,
      volume: region.volume,
      objectIds: [shape.id],
    });
    expect(engine.getDrone(second.id).focus).toEqual({
      volume: {
        kind: "obb",
        center: [11, 11, 2],
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents: [1, 1, 2],
      },
      objectIds: undefined,
      regionId: undefined,
    });
    expect(engine.snapshot().modelRevision).toBe(revision);

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot()).toEqual(engine.snapshot());

    restored.deleteRegion(region.id);
    expect(restored.getDrone(first.id).focus).toBeUndefined();
    expect(restored.getDrone(second.id).focus).toBeDefined();
    restored.clearDroneFocus(second.id);
    expect(restored.getDrone(second.id).focus).toBeUndefined();
  });

  it("round-trips canonical OBB regions and focus without ambiguous counts", () => {
    const source = new CadgroundEngine();
    const volume: ObbVolume = {
      kind: "obb",
      center: [-2.52574, 1.15831, 31.36408],
      axes: [
        [-0.1800480196617701, 0.983657821915556, 4.680247877585742e-7],
        [-0.9819255665398555, -0.17973092065977964, -0.05932097381341442],
        [-0.05835145577668697, -0.010681083425017862, 0.9982389604025725],
      ],
      halfExtents: [0.2105, 0.11, 1.1905],
    };
    const region = source.addRegion(volume, 6_277, 6_101);
    source.setDroneFocus("drone-1", { regionId: region.id });

    const restored = new CadgroundEngine();
    const persisted = source.snapshot();
    (persisted.drones![0]!.focus as unknown as {
      bounds: { min: Vec3; max: Vec3 };
    }).bounds = {
      min: [-100, -100, -100],
      max: [100, 100, 100],
    };
    restored.restore(persisted);
    const snapshot = restored.snapshot();

    expect(snapshot.regions[0]).toEqual(region);
    expect(snapshot.drones?.[0]?.focus).toMatchObject({
      regionId: region.id,
      volume: region.volume,
    });
    expect(snapshot.drones?.[0]?.focus).not.toHaveProperty("bounds");
    expect(snapshot.regions[0]).not.toHaveProperty("pointCount");
    expect(snapshot.regions[0]).toMatchObject({
      sourcePointCount: 6_277,
      eligiblePointCount: 6_101,
    });
  });

  it("auto-frames focus bounds without changing the CAD revision", () => {
    const engine = new CadgroundEngine();
    const before = engine.getDrone();
    const revision = engine.snapshot().modelRevision;
    const bounds = { min: [12, 4, 1], max: [18, 10, 9] } as const;

    const focused = engine.setDroneFocus("drone-1", {
      volume: identityObb(bounds.min, bounds.max),
    });

    expect(focused.camera.position).not.toEqual(before.camera.position);
    expect(focused.camera.forward).toEqual(before.camera.forward);
    expect(engine.snapshot().modelRevision).toBe(revision);
    const center = bounds.min.map(
      (minimum, index) => (minimum + bounds.max[index]!) / 2,
    );
    const centerOffset = center.map(
      (coordinate, index) => coordinate - focused.camera.position[index]!,
    );
    const rightOffset = centerOffset.reduce(
      (sum, value, index) =>
        sum + value * focused.camera.right[index]!,
      0,
    );
    const upOffset = centerOffset.reduce(
      (sum, value, index) => sum + value * focused.camera.up[index]!,
      0,
    );
    expect(rightOffset).toBeCloseTo(0);
    expect(upOffset).toBeCloseTo(0);
  });

  it("resets the camera to the full scene instead of keeping stale focus", () => {
    const engine = new CadgroundEngine();
    const initialCamera = engine.snapshot().camera;
    engine.setDroneFocus("drone-1", {
      volume: identityObb([10, 10, 0], [12, 12, 4]),
    });
    engine.execute({
      type: "camera.rotate",
      args: { yaw: 30, pitch: -10 },
    });

    expect(engine.getDrone().focus).toBeDefined();
    expect(engine.snapshot().camera).not.toEqual(initialCamera);

    const resetCamera = engine.execute({ type: "camera.reset" });

    expect(resetCamera).toEqual(initialCamera);
    expect(engine.snapshot().camera).toEqual(initialCamera);
    expect(engine.getDrone().focus).toBeUndefined();
  });

  it("rejects invalid or excluded focus volumes", () => {
    const engine = new CadgroundEngine();
    const inspection = engine.addRegion(
      identityObb([-2, -2, -2], [2, 2, 2]),
      20,
    );
    const excluded = engine.addRegion(
      identityObb([-1, -1, -1], [1, 1, 1]),
      10,
      10,
      "exclude",
      "Scanner artifact",
    );

    expect(() =>
      engine.setDroneFocus("drone-1", {
        volume: {
          ...identityObb([0, 0, 0], [1, 1, 1]),
          halfExtents: [-1, 0.5, 0.5],
        },
      }),
    ).toThrow("half extents");
    expect(() =>
      engine.setDroneFocus("drone-1", {
        regionId: excluded.id,
      }),
    ).toThrow("Excluded noise regions");
    expect(() =>
      engine.setDroneFocus("drone-1", {
        volume: identityObb([0, 0, 0], [1, 1, 1]),
        objectIds: ["shape-999"],
      }),
    ).toThrow("Unknown focus object or CAD component");

    engine.setDroneFocus("drone-1", { regionId: inspection.id });
    engine.updateRegion(inspection.id, {
      mode: "exclude",
      reason: "Confirmed scanner artifact",
    });
    expect(engine.getDrone("drone-1").focus).toBeUndefined();
  });

  it("restores current scene objects and their component ownership", () => {
    const source = new CadgroundEngine();
    const wall = source.addShape("box");
    source.createObject(
      sceneObject("wall-01", {
        name: "North wall",
        componentIds: [wall.id],
        status: "modeled",
        assignedDroneId: "drone-1",
      }),
    );

    const restored = new CadgroundEngine();
    restored.restore(source.snapshot());

    expect(restored.snapshot()).toEqual(source.snapshot());
    expect(restored.snapshot().objects).toEqual([
      expect.objectContaining({
        id: "wall-01",
        componentIds: [wall.id],
        status: "modeled",
      }),
    ]);
  });

  it("clears CAD artifacts while preserving the point cloud camera", () => {
    const engine = new CadgroundEngine();
    const camera = engine.snapshot().camera;
    engine.addShape("box");
    engine.addSurface("plane");
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
    );
    engine.addRegion(identityObb([-1, -1, -1], [1, 1, 1]), 10);
    engine.selectObject(mesh.id);
    engine.setVisibility({ residualHeatmap: true });
    const previousRevision = engine.snapshot().modelRevision;

    expect(engine.clearCad()).toBe(4);

    const cleared = engine.snapshot();
    expect(cleared.camera).toEqual(camera);
    expect(cleared.shapes).toEqual([]);
    expect(cleared.surfaces).toEqual([]);
    expect(cleared.meshes).toEqual([]);
    expect(cleared.regions).toEqual([]);
    expect(cleared.selectedObjectId).toBeUndefined();
    expect(cleared.visibility.residualHeatmap).toBe(false);
    expect(cleared.modelRevision).toBe(previousRevision + 1);
    expect(engine.clearCad()).toBe(0);
    expect(engine.addShape("sphere").id).toBe("shape-1");
  });

  it("creates, updates, locks, and cascade-deletes scene objects", () => {
    const engine = new CadgroundEngine();
    const wall = engine.addShape("box");
    const created = engine.createObject(
      sceneObject("wall-01", {
        name: "North wall",
        assignedDroneId: "drone-1",
      }),
    );

    expect(created).toMatchObject({
      id: "wall-01",
      status: "planned",
      componentIds: [],
    });
    engine.updateObject("wall-01", {
      componentIds: [wall.id],
      status: "in-progress",
    });
    expect(() =>
      engine.updateObject("wall-01", {
        representation: "composed",
      }),
    ).toThrow("back to planned");

    expect(
      engine.updateObject("wall-01", {
        status: "planned",
        representation: "composed",
      }),
    ).toMatchObject({
      status: "planned",
      representation: "composed",
      componentIds: [wall.id],
    });

    expect(engine.deleteObject("wall-01").id).toBe("wall-01");
    expect(engine.snapshot()).toMatchObject({
      shapes: [],
      objects: [],
    });
  });

  it("rejects one CAD component owned by two scene objects", () => {
    const engine = new CadgroundEngine();
    const wall = engine.addShape("box");
    engine.createObject(
      sceneObject("wall-01", {
        componentIds: [wall.id],
        status: "in-progress",
      }),
    );

    expect(() =>
      engine.createObject(
        sceneObject("wall-02", {
          componentIds: [wall.id],
          status: "in-progress",
        }),
      ),
    ).toThrow("cannot belong to both wall-01 and wall-02");
    expect(engine.snapshot().objects.map(({ id }) => id)).toEqual([
      "wall-01",
    ]);
  });

  it("deletes any CAD component through one command and reopens its owner", () => {
    const engine = new CadgroundEngine();
    const wall = engine.addShape("box");
    engine.createObject(
      sceneObject("wall-01", {
        componentIds: [wall.id],
        status: "validated",
      }),
    );

    engine.execute({
      type: "component.delete",
      args: { id: wall.id },
    });

    expect(engine.snapshot().objects[0]).toMatchObject({
      status: "in-progress",
      componentIds: [],
    });
    expect(engine.snapshot().shapes).toEqual([]);
    expect(() =>
      new CadgroundEngine().restore(engine.snapshot()),
    ).not.toThrow();
  });

  it("allows a true opening to be represented as inspected negative space", () => {
    const engine = new CadgroundEngine();
    const opening = engine.addRegion(
      identityObb([-0.5, -0.2, 0], [0.5, 0.2, 2.1]),
      80,
    );

    expect(() =>
      engine.createObject(
        sceneObject("door-01", {
          name: "Door opening",
          class: "opening",
          planningVolume: opening.volume,
          confidence: 0.98,
          surfacePolicy: "not-applicable",
          validationRule:
            "Verify jamb boundaries and uninterrupted parent wall.",
          relationships: ["cut-through:wall-01"],
          status: "validated",
          assignedDroneId: "drone-1",
          regionId: opening.id,
        }),
      ),
    ).not.toThrow();
  });

  it("validates picked placement anchors and proxy evidence", () => {
    const engine = new CadgroundEngine();
    const proxy = engine.addShape("box");
    const item = sceneObject("toilet-01", {
      name: "Toilet",
      class: "fixture",
      planningVolume: identityObb([0, 0, 0], [1, 1, 1]),
      confidence: 0.98,
      representation: "composed",
      surfacePolicy: "watertight",
      validationRule:
        "Match position, dimensions, and principal axis before detail.",
      status: "in-progress",
      componentIds: [proxy.id],
      assignedDroneId: "drone-1",
      placement: {
        sourcePictureIds: ["cloud-a", "cloud-b"],
        anchors: [
          {
            label: "base" as const,
            point: [0.5, 0.5, 0] as Vec3,
            pictureId: "cloud-a",
          },
          {
            label: "top" as const,
            point: [0.5, 0.5, 1] as Vec3,
            pictureId: "cloud-b",
          },
          {
            label: "front" as const,
            point: [1, 0.5, 0.5] as Vec3,
            pictureId: "cloud-a",
          },
          {
            label: "back" as const,
            point: [0, 0.5, 0.5] as Vec3,
            pictureId: "cloud-b",
          },
        ],
        principalAxis: [1, 0, 0] as Vec3,
        proxyComponentId: proxy.id,
        proxyPictureIds: ["proxy-a", "proxy-b"],
        verified: true,
      },
    });

    expect(() =>
      engine.createObject(item),
    ).not.toThrow();

    engine.deleteShape(proxy.id);
    expect(() =>
      engine.updateObject(item.id, {
        notes: "Verified proxy removed before final geometry.",
      }),
    ).not.toThrow();

    const unverified = new CadgroundEngine();
    const unverifiedProxy = unverified.addShape("box");
    unverified.createObject({
      ...item,
      id: "toilet-unverified",
      componentIds: [unverifiedProxy.id],
      placement: {
        ...item.placement!,
        proxyComponentId: unverifiedProxy.id,
        verified: false,
      },
    });
    unverified.deleteShape(unverifiedProxy.id);
    expect(() =>
      unverified.updateObject("toilet-unverified", {
        notes: "Proxy removed too early.",
      }),
    ).toThrow("must remain linked until calibration is verified");

    const invalid = new CadgroundEngine();
    const invalidProxy = invalid.addShape("box");
    expect(() =>
      invalid.createObject({
        ...item,
        componentIds: [invalidProxy.id],
        placement: {
          ...item.placement!,
          proxyComponentId: invalidProxy.id,
          principalAxis: [0, 1, 0],
        },
      }),
    ).toThrow("within 20 degrees");
  });

  it("restores stable shape IDs and continues their sequence", () => {
    const source = new CadgroundEngine();
    const first = source.addShape("box", {
      position: [1, 2, 3],
      parameters: { size: [2, 4, 6] },
    });
    source.camera.move({ forward: 2, up: 1 });

    const restored = new CadgroundEngine();
    restored.restore(source.snapshot());

    expect(restored.snapshot()).toEqual(source.snapshot());
    expect(restored.addShape("sphere").id).toBe("shape-2");
    expect(first.id).toBe("shape-1");
  });

  it("creates, edits, trims, and restores analytic surface patches", () => {
    const engine = new CadgroundEngine();
    const surface = engine.addSurface("cylinder", {
      frame: {
        origin: [1, 2, 3],
        rotation: [0, 15, 30],
      },
      parameters: { radius: 2 },
    });

    engine.updateSurface(surface.id, {
      parameters: { radius: 2.5 },
    });
    engine.trimSurface(surface.id, {
      u: [0, Math.PI],
      v: [-2, 2],
    });

    expect(engine.snapshot().surfaces).toEqual([
      {
        id: "surface-1",
        name: "Cylinder patch 1",
        kind: "cylinder",
        frame: {
          origin: [1, 2, 3],
          rotation: [0, 15, 30],
        },
        parameters: { radius: 2.5 },
        color: "#1595ad",
        visible: true,
        domain: {
          u: [0, Math.PI],
          v: [-2, 2],
        },
      },
    ]);

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().surfaces).toEqual(engine.snapshot().surfaces);
    expect(restored.addSurface("plane").id).toBe("surface-2");
  });

  it("creates a named surface through the command path and preserves its name on restore", () => {
    const engine = new CadgroundEngine();
    engine.execute({
      type: "surface.add",
      args: { kind: "plane", name: "  Measured wall face  " },
    });
    expect(engine.snapshot().surfaces[0]?.name).toBe("Measured wall face");

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().surfaces[0]?.name).toBe("Measured wall face");
    expect(restored.addSurface("plane").name).toBe("Plane patch 2");
  });

  it("rejects an empty surface name without adding geometry or changing the model revision", () => {
    const engine = new CadgroundEngine();
    const revision = engine.snapshot().modelRevision;
    expect(() => engine.addSurface("plane", { name: "  " })).toThrow();
    expect(engine.snapshot().surfaces).toEqual([]);
    expect(engine.snapshot().modelRevision).toBe(revision);
  });

  it("rejects invalid analytic surface domains", () => {
    const engine = new CadgroundEngine();
    const sphere = engine.addSurface("sphere");

    expect(() =>
      engine.trimSurface(sphere.id, {
        u: [-Math.PI, Math.PI],
        v: [-2, Math.PI / 2],
      }),
    ).toThrow("Sphere V domain");
  });

  it("creates, restores, and replaces a planar boundary with a real hole", () => {
    const engine = new CadgroundEngine();
    const surface = engine.addSurface("plane", {
      boundary: {
        outer: [
          [-2, -1],
          [3, -1],
          [3, 2],
          [-2, 2],
        ],
        holes: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
          ],
        ],
      },
    });

    expect(surface.domain).toEqual({ u: [-2, 3], v: [-1, 2] });
    expect(surface.boundary?.holes).toHaveLength(1);

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().surfaces[0]).toEqual(surface);

    const rectangle = restored.trimSurface(surface.id, {
      u: [-4, 4],
      v: [-3, 3],
    });
    expect(rectangle.boundary).toBeUndefined();
    expect(rectangle.domain).toEqual({ u: [-4, 4], v: [-3, 3] });
  });

  it("rejects boundary loops on non-planar surfaces", () => {
    const engine = new CadgroundEngine();
    expect(() =>
      engine.addSurface("cylinder", {
        boundary: {
          outer: [
            [0, 0],
            [1, 0],
            [1, 1],
          ],
          holes: [],
        },
      }),
    ).toThrow("Only plane surfaces");
  });

  it("keeps stable point-region IDs and shared selection", () => {
    const engine = new CadgroundEngine();
    const region = engine.addRegion(
      identityObb([-1, -2, -3], [1, 2, 3]),
      12,
      12,
      "exclude",
      "Detached scanner artifact",
    );
    engine.selectObject(region.id);

    expect(engine.snapshot()).toMatchObject({
      regions: [
        {
          id: "region-1",
          sourcePointCount: 12,
          eligiblePointCount: 12,
          mode: "exclude",
          reason: "Detached scanner artifact",
        },
      ],
      selectedObjectId: "region-1",
    });

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().selectedObjectId).toBe("region-1");
    restored.updateRegion(region.id, { mode: "inspect" });
    expect(restored.snapshot().regions[0]).toMatchObject({
      id: "region-1",
      mode: "inspect",
      reason: undefined,
    });
    expect(
      restored.addRegion(identityObb([0, 0, 0], [1, 1, 1])).id,
    ).toBe("region-2");

    restored.deleteRegion(region.id);
    expect(restored.snapshot().selectedObjectId).toBeUndefined();
  });

  it("requires a reason before excluding cloud points", () => {
    const engine = new CadgroundEngine();

    expect(() =>
      engine.addRegion(
        identityObb([-1, -1, -1], [1, 1, 1]),
        20,
        20,
        "exclude",
      ),
    ).toThrow("require a reason");
  });

  it("persists named exact point-mask regions", () => {
    const engine = new CadgroundEngine();
    const mask = createPointRegionMask(12);
    for (const pointId of [1, 4, 7, 11]) {
      setPointRegionMaskPoint(mask, pointId, true);
    }
    const region = engine.addRegion(
      identityObb([-1, -1, -1], [1, 1, 1]),
      4,
      4,
      "inspect",
      undefined,
      "Bent upper antenna",
      {
        kind: "point-mask",
        encoding: POINT_REGION_MASK_ENCODING,
        sourceKey: "builtin:telecom-tower",
        pointCloudPointCount: 12,
        data: encodePointRegionMask(mask),
      },
    );

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().regions[0]).toEqual(region);

    restored.updateRegion(region.id, {
      mode: "inspect",
      name: "Upper antenna repair",
    });
    expect(restored.snapshot().regions[0]?.name).toBe(
      "Upper antenna repair",
    );
    expect(restored.updateRegion(region.id, {
      mode: "exclude",
      reason: "Noise",
    })).toMatchObject({ mode: "exclude", membership: region.membership });
  });

  it("creates, updates, restores, and validates polygon meshes", () => {
    const engine = new CadgroundEngine();
    const mesh = engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
      "Floor plate",
    );

    expect(mesh).toMatchObject({
      id: "mesh-1",
      name: "Floor plate",
    });
    expect(engine.snapshot().modelRevision).toBe(1);

    engine.updateMesh(mesh.id, {
      vertices: [
        [-2, -1, 0],
        [2, -1, 0],
        [2, 1, 0],
        [-2, 1, 0],
      ],
    });
    engine.selectObject(mesh.id);

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().meshes[0]?.vertices[0]).toEqual([-2, -1, 0]);
    expect(
      restored.addMesh(
        [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 0],
        ],
        [[0, 1, 2]],
      ).id,
    ).toBe("mesh-2");

    expect(() =>
      engine.addMesh(
        [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 0],
        ],
        [[0, 1, 4]],
      ),
    ).toThrow("outside the vertex array");
  });

  it("validates exact source evidence stored with a manual mesh", () => {
    const engine = new CadgroundEngine();
    const vertices: Vec3[] = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
    const mesh = engine.addMesh(
      vertices,
      [
        [0, 1, 2],
        [0, 1, 3],
        [1, 2, 3],
        [0, 2, 3],
      ],
      "Exact tetrahedron",
      false,
      {
        method: "manual",
        scope: "local",
        regionId: "region-1",
        sourcePointIds: [10, 11, 12, 13],
        pictureIds: ["picture-a", "picture-b"],
      },
    );

    expect(mesh.reconstruction?.sourcePointIds).toEqual([
      10, 11, 12, 13,
    ]);
    expect(() =>
      engine.addMesh(vertices, [[0, 1, 2]], "Bad evidence", false, {
        method: "manual",
        scope: "local",
        sourcePointIds: [10, 11, 12],
        pictureIds: ["picture-a", "picture-b"],
      }),
    ).toThrow("one unique non-negative source point ID per vertex");
  });

  it("reuses immutable mesh topology across view and appearance snapshots", () => {
    const engine = new CadgroundEngine();
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
    );
    const first = engine.snapshot().meshes[0]!;

    engine.camera.move({ forward: 1 });
    const afterCamera = engine.snapshot().meshes[0]!;
    expect(afterCamera.vertices).toBe(first.vertices);
    expect(afterCamera.faces).toBe(first.faces);
    expect(Object.isFrozen(afterCamera.vertices)).toBe(true);

    engine.updateComponent(mesh.id, { color: "#123456" });
    const afterAppearance = engine.snapshot().meshes[0]!;
    expect(afterAppearance.vertices).toBe(first.vertices);
    expect(afterAppearance.faces).toBe(first.faces);

    engine.updateMesh(mesh.id, {
      vertices: [
        [0, 0, 0],
        [2, 0, 0],
        [0, 2, 0],
      ],
    });
    expect(engine.snapshot().meshes[0]!.vertices).not.toBe(
      first.vertices,
    );
  });

  it("keeps reference meshes outside the CAD model revision", () => {
    const engine = new CadgroundEngine();
    const reference = engine.execute({
      type: "mesh.add",
      args: {
        name: "Scene reference",
        vertices: [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 0],
        ],
        faces: [[0, 1, 2]],
        reference: true,
      },
    }) as MeshState;

    expect(reference.reference).toBe(true);
    expect(engine.snapshot().modelRevision).toBe(0);

    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().meshes[0]?.reference).toBe(true);

    restored.updateMesh(reference.id, { reference: false });
    expect(restored.snapshot().modelRevision).toBe(1);
    expect(restored.snapshot().meshes[0]?.reference).toBeUndefined();
  });

  it("resets reconstruction provenance after a manual topology edit", () => {
    const engine = new CadgroundEngine();
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
      "Poisson candidate",
      false,
      {
        method: "screened-poisson",
        scope: "local",
        regionId: "region-1",
      },
    );

    engine.updateMesh(mesh.id, {
      vertices: [
        [0, 0, 0],
        [2, 0, 0],
        [0, 1, 0],
      ],
    });

    expect(engine.snapshot().meshes[0]?.reconstruction).toEqual({
      method: "manual",
      scope: "local",
    });
  });

  it("merges and unmerges scene objects without changing components", () => {
    const engine = new CadgroundEngine();
    const shape = engine.addShape("cylinder", {
      position: [1, 2, 3],
    });
    const surface = engine.addSurface("cylinder", {
      frame: { origin: [4, 5, 6] },
    });
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
    );
    const shapeObject = engine.createObject(
      sceneObject("roll-core", {
        componentIds: [shape.id],
        status: "modeled",
      }),
    );
    const surfaceObject = engine.createObject(
      sceneObject("roll-shell", {
        componentIds: [surface.id],
        status: "modeled",
      }),
    );
    const meshObject = engine.createObject(
      sceneObject("roll-cap", {
        componentIds: [mesh.id],
        status: "modeled",
      }),
    );
    const geometryBefore = engine.snapshot();
    const revisionBefore = geometryBefore.modelRevision;

    const group = engine.mergeObjects(
      [shapeObject.id, surfaceObject.id, meshObject.id],
      "Paper roll",
    );

    expect(group).toMatchObject({
      id: "object-group-1",
      name: "Paper roll",
      childObjectIds: [
        shapeObject.id,
        surfaceObject.id,
        meshObject.id,
      ],
      visible: true,
    });
    expect(engine.snapshot()).toMatchObject({
      modelRevision: revisionBefore,
      selectedObjectId: group.id,
      shapes: geometryBefore.shapes,
      surfaces: geometryBefore.surfaces,
      meshes: geometryBefore.meshes,
    });
    expect(
      engine.snapshot().objects
        .filter(({ parentObjectId }) => parentObjectId === group.id)
        .map(({ id }) => id),
    ).toEqual([shapeObject.id, surfaceObject.id, meshObject.id]);

    const removed = engine.unmergeObject(group.id);
    expect(removed.childObjectIds).toEqual([
      shapeObject.id,
      surfaceObject.id,
      meshObject.id,
    ]);
    expect(
      engine.snapshot().objects.some(({ parentObjectId }) => parentObjectId),
    ).toBe(false);
    expect(engine.snapshot().selectedObjectId).toBe(shapeObject.id);
    expect(
      engine.mergeObjects([shapeObject.id, meshObject.id]).id,
    ).toBe("object-group-2");
  });

  it("moves every child component atomically in its native representation", () => {
    const engine = new CadgroundEngine();
    const shape = engine.addShape("box", {
      position: [1, 2, 3],
    });
    engine.cutShape(shape.id, { z: 3.25, keep: "above" });
    const surface = engine.addSurface("plane", {
      frame: { origin: [4, 5, 6] },
    });
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
    );
    const shapeObject = engine.createObject(
      sceneObject("box-part", {
        componentIds: [shape.id],
        status: "modeled",
      }),
    );
    const surfaceObject = engine.createObject(
      sceneObject("surface-part", {
        componentIds: [surface.id],
        status: "modeled",
      }),
    );
    const meshObject = engine.createObject(
      sceneObject("mesh-part", {
        componentIds: [mesh.id],
        status: "modeled",
      }),
    );
    const group = engine.mergeObjects([
      shapeObject.id,
      surfaceObject.id,
      meshObject.id,
    ]);
    const visibleGeometryBounds =
      deriveObjectGeometryBounds(engine.snapshot()).get(group.id);
    engine.updateComponent(mesh.id, { visible: false });
    const snapshotBefore = engine.snapshot();
    const revisionBefore = snapshotBefore.modelRevision;
    const planningVolumeBefore = structuredClone(
      snapshotBefore.objects.find(({ id }) => id === group.id)?.planningVolume,
    );
    const geometryBoundsBefore =
      deriveObjectGeometryBounds(snapshotBefore).get(group.id);
    expect(geometryBoundsBefore).toBeDefined();
    expect(geometryBoundsBefore).toEqual(visibleGeometryBounds);
    let emissions = 0;
    const unsubscribe = engine.subscribe(() => {
      emissions += 1;
    });
    const emissionsBefore = emissions;

    const result = engine.moveObject(group.id, [10, -2, 0.5]);
    unsubscribe();

    const snapshot = engine.snapshot();
    expect(snapshot.modelRevision).toBe(revisionBefore + 1);
    expect(emissions).toBe(emissionsBefore + 1);
    expect(snapshot.shapes[0]).toMatchObject({
      position: [11, 0, 3.5],
      cut: { z: 3.75, keep: "above" },
    });
    expect(snapshot.surfaces[0]?.frame.origin).toEqual([
      14, 3, 6.5,
    ]);
    expect(snapshot.meshes[0]?.vertices).toEqual([
      [10, -2, 0.5],
      [11, -2, 0.5],
      [10, -1, 0.5],
    ]);
    expect(result.components.map(({ id }) => id)).toEqual(
      [shape.id, surface.id, mesh.id],
    );
    expect(result.object.id).toBe(group.id);
    expect(
      snapshot.objects.find(({ id }) => id === group.id)?.planningVolume,
    ).toEqual(planningVolumeBefore);
    expect(
      deriveObjectGeometryBounds(snapshot).get(group.id),
    ).toEqual({
      min: geometryBoundsBefore!.min.map(
        (value, axis) => value + [10, -2, 0.5][axis]!,
      ),
      max: geometryBoundsBefore!.max.map(
        (value, axis) => value + [10, -2, 0.5][axis]!,
      ),
    });
    expect(snapshot.meshes[0]?.visible).toBe(false);

    engine.updateShape(shape.id, {
      parameters: { size: [4, 6, 8] },
    });
    expect(
      deriveObjectGeometryBounds(engine.snapshot()).get(shapeObject.id),
    ).toEqual({
      min: [9, -3, 3.75],
      max: [13, 3, 7.5],
    });
  });

  it("updates names, colors, and visibility without invalidating geometry", () => {
    const engine = new CadgroundEngine();
    const shape = engine.addShape("sphere");
    const mesh = engine.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
    );
    const shapeObject = engine.createObject(
      sceneObject("shell", {
        componentIds: [shape.id],
        status: "modeled",
      }),
    );
    const meshObject = engine.createObject(
      sceneObject("cap", {
        componentIds: [mesh.id],
        status: "modeled",
      }),
    );
    const group = engine.mergeObjects(
      [shapeObject.id, meshObject.id],
      "Assembly",
    );
    const revisionBefore = engine.snapshot().modelRevision;

    engine.updateComponent(shape.id, {
      name: "Outer shell",
      color: "#ABCDEF",
      visible: false,
    });
    engine.updateObject(group.id, {
      name: "Roll",
      color: "#123456",
      visible: false,
    });

    expect(engine.snapshot()).toMatchObject({
      modelRevision: revisionBefore,
      shapes: [
        {
          id: shape.id,
          name: "Outer shell",
          color: "#abcdef",
          visible: false,
        },
      ],
      objects: expect.arrayContaining([
        expect.objectContaining({
          id: group.id,
          name: "Roll",
          color: "#123456",
          visible: false,
        }),
      ]),
    });
  });

  it("restores a current object hierarchy and continues merged IDs", () => {
    const source = new CadgroundEngine();
    const shape = source.addShape("box");
    const mesh = source.addMesh(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 2]],
    );
    const shapeObject = source.createObject(
      sceneObject("wall", {
        componentIds: [shape.id],
        status: "modeled",
      }),
    );
    const meshObject = source.createObject(
      sceneObject("trim", {
        componentIds: [mesh.id],
        status: "modeled",
      }),
    );
    const parent = source.mergeObjects([shapeObject.id, meshObject.id]);

    const restored = new CadgroundEngine();
    restored.restore(source.snapshot());

    expect(restored.snapshot()).toEqual(source.snapshot());
    expect(() =>
      restored.mergeObjects([shapeObject.id, meshObject.id]),
    ).toThrow("already belongs");
    restored.unmergeObject(parent.id);
    expect(
      restored.mergeObjects([shapeObject.id, meshObject.id]).id,
    ).toBe("object-group-2");
  });

  it("shares visibility and invalidates fit results after model edits", () => {
    const engine = new CadgroundEngine();
    engine.setVisibility({
      sourceMesh: true,
      pointCloud: false,
      residualHeatmap: true,
    });
    expect(engine.snapshot().visibility).toEqual({
      sourceMesh: true,
      pointCloud: false,
      cad: true,
      residualHeatmap: true,
    });

    const revision = engine.snapshot().modelRevision;
    engine.setFitEvaluation({
      evaluationVersion: 2,
      evaluatedAt: "2026-07-23T00:00:00.000Z",
      modelRevision: revision,
      accepted: false,
      tolerance: 0.1,
      toleranceSource: "explicit",
      estimatedPointSpacing: 0.05,
      cloudToCad: {
        count: 1,
        mean: 1,
        median: 1,
        p95: 1,
        max: 1,
        rmse: 1,
        withinTolerance: 0,
        coverage: 0,
      },
      cadToCloud: {
        count: 0,
        mean: 0,
        median: 0,
        p95: 0,
        max: 0,
        rmse: 0,
        withinTolerance: 0,
        coverage: 0,
      },
      scales: [],
      spatial: {
        cloudToCad: {
          cellSize: 0.8,
          cellCount: 1,
          passingCells: 0,
          requiredCellCoverage: 0.8,
          coverage: 0,
          meanCellCoverage: 0,
          p10CellCoverage: 0,
          worstCellCoverage: 0,
        },
        cadToCloud: {
          cellSize: 0.8,
          cellCount: 0,
          passingCells: 0,
          requiredCellCoverage: 0.8,
          coverage: 0,
          meanCellCoverage: 0,
          p10CellCoverage: 0,
          worstCellCoverage: 0,
        },
      },
      distanceMethod: {
        cloudToCad: "hybrid-exact",
        cadToCloud: "surface-sampled",
      },
      entities: [],
      worstRegions: [],
      reasons: ["No CAD geometry is available to evaluate."],
      warnings: [],
      sampling: {
        cloudPoints: 1,
        totalCloudPoints: 1,
        activeCloudPoints: 1,
        excludedCloudPoints: 0,
        excludedFraction: 0,
        exclusionRegions: [],
        supportCloudPoints: 1,
        cadPoints: 0,
        strategy: "provided",
        occupiedCloudCells: 1,
        approximate: false,
      },
      options: {
        tolerance: 0.1,
        minCoverage: 0.95,
        minEntityCoverage: 0.9,
        minSpatialCoverage: 0.9,
        minCellCoverage: 0.8,
        cloudSampleLimit: 30_000,
        cadSampleLimit: 30_000,
        showHeatmap: true,
      },
    });
    expect(engine.snapshot().fitEvaluation).toBeDefined();

    engine.addShape("box");
    expect(engine.snapshot().fitEvaluation).toBeUndefined();
    expect(engine.snapshot().modelRevision).toBe(revision + 1);
  });
});
