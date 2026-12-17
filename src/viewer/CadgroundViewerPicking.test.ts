import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, Plane, Scene, Vector3 } from "three";
import { beforeEach, describe, expect, it } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { CadgroundSnapshot, DroneFocusState, SceneObjectState } from "../core/types";
import { CadgroundViewer } from "./CadgroundViewer";

describe("live CAD object hover picking", () => {
  let viewer: CadgroundViewer;
  let snapshot: CadgroundSnapshot;
  let cadGroup: Group;
  let front: Group;
  let camera: PerspectiveCamera;
  let focus: DroneFocusState | undefined;

  beforeEach(() => {
    const engine = new CadgroundEngine();
    engine.addShape("box");
    engine.addShape("box");
    snapshot = engine.snapshot();
    snapshot.shapes[0]!.name = "Panel A01";
    snapshot.shapes[1]!.name = "Mast";
    snapshot.objects = [{ id: "upper-panels", name: "Panel antennas · Upper", componentIds: ["shape-1"] } as SceneObjectState];
    camera = new PerspectiveCamera(50, 1.5, 0.1, 100);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    cadGroup = new Group();
    front = new Group();
    front.name = "shape-1";
    front.add(new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial()));
    const rear = new Group();
    rear.name = "shape-2";
    rear.position.z = -4;
    rear.add(new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial()));
    cadGroup.add(front, rear);
    const scene = new Scene();
    scene.add(cadGroup);
    focus = undefined;
    viewer = Object.assign(Object.create(CadgroundViewer.prototype), {
      scene, cadGroup, latestSnapshot: snapshot, mainCamera: camera,
      droneCamera: camera.clone(), mainAspect: 1.5,
      sourceMeshGroup: new Group(), sourceDisplayMeshes: [],
      selectedDroneFocus: () => focus,
      elements: { mainCanvas: { getBoundingClientRect: () => ({ left: 100, top: 50, right: 700, bottom: 450, width: 600, height: 400 }) } },
    });
  });

  it("returns the nearest component and its named owner without changing selection or camera", () => {
    const before = structuredClone(snapshot);
    const pose = camera.position.clone();
    expect(viewer.pickViewportObject(400, 250)).toEqual({
      objectId: "upper-panels", name: "Panel antennas · Upper", componentName: "Panel A01",
    });
    expect(snapshot).toEqual(before);
    expect(camera.position).toEqual(pose);
  });

  it("does not pick hidden components or a hidden CAD layer", () => {
    front.visible = false;
    expect(viewer.pickViewportObject(400, 250)?.name).toBe("Mast");
    cadGroup.visible = false;
    expect(viewer.pickViewportObject(400, 250)).toBeUndefined();
  });

  it("ignores clipped surfaces and region helper volumes", () => {
    (front.children[0] as Mesh<BoxGeometry, MeshBasicMaterial>).material.clippingPlanes = [new Plane(new Vector3(1, 0, 0), -0.1)];
    const helper = new Group();
    helper.userData.regionHelper = true;
    helper.position.z = 3;
    helper.add(new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial()));
    cadGroup.add(helper);
    expect(viewer.pickViewportObject(400, 250)?.name).toBe("Mast");
  });

  it("honours the drone's focused objects and clipped volume", () => {
    snapshot.viewportMode = "drone";
    focus = { objectIds: ["shape-2"], volume: {
      kind: "obb", center: [0, 0, -4], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [2, 2, 2],
    } };
    expect(viewer.pickViewportObject(400, 250)?.name).toBe("Mast");
    focus.volume.center = [10, 0, -4];
    expect(viewer.pickViewportObject(400, 250)).toBeUndefined();
  });

  it("does not pick outside the canvas or beyond the visible camera range", () => {
    expect(viewer.pickViewportObject(99, 250)).toBeUndefined();
    expect(viewer.pickViewportObject(700, 250)).toBeUndefined();
    camera.far = 5;
    expect(viewer.pickViewportObject(400, 250)).toBeUndefined();
  });
});
