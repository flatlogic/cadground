import { PerspectiveCamera, Quaternion } from "three";
import { describe, expect, it, vi } from "vitest";
import { CadgroundViewer } from "./CadgroundViewer";
import type { UserViewpoint } from "../core/types";

const viewpoint = (): UserViewpoint => ({
  source: "task-start", viewportMode: "drone",
  camera: { position: [8, 9, 10], orientation: new Quaternion().toArray(), forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0] },
  projection: { kind: "perspective", verticalFieldOfViewDegrees: 37, aspectRatio: 1.5 },
  visibility: { sourceMesh: false, pointCloud: true, cad: false, residualHeatmap: false },
  modelRevision: 3,
  focus: { volume: { kind: "obb", center: [1, 2, 3], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [2, 3, 4] } },
});

describe("managed capture from the human task viewpoint", () => {
  it("uses the handed-off pose, FOV and focus without moving either live camera", async () => {
    const mainCamera = new PerspectiveCamera(80, 1);
    const droneCamera = new PerspectiveCamera(65, 1);
    droneCamera.position.set(100, 200, 300);
    const cameraBefore = droneCamera.clone();
    const capture = vi.fn().mockResolvedValue({ pictureId: "capture" });
    const viewer = Object.create(CadgroundViewer.prototype) as CadgroundViewer;
    Object.assign(viewer, { mainCamera, droneCamera, pictureSize: (options: { width?: number; height?: number }) => ({ width: options.width ?? 1280, height: options.height ?? 720 }), captureUserViewpointAfterDetail: capture, selectedDroneFocus: () => { throw new Error("Must not borrow the managed drone focus."); } });
    const humanView = viewpoint();
    await viewer.captureUserViewpointPicture(humanView);
    const [, camera, focus] = capture.mock.calls[0]!;
    expect(camera.position.toArray()).toEqual([8, 9, 10]);
    expect(camera.fov).toBe(37);
    expect(camera.aspect).toBe(1.5);
    expect(capture.mock.calls[0]!.slice(3, 5)).toEqual([1080, 720]);
    expect(focus).toEqual(humanView.focus);
    expect(focus).not.toBe(humanView.focus);
    expect(droneCamera.position).toEqual(cameraBefore.position);
    expect(droneCamera.quaternion.toArray()).toEqual(cameraBefore.quaternion.toArray());
    expect(droneCamera.fov).toBe(65);
    expect(mainCamera.fov).toBe(80);
    await viewer.captureUserViewpointPicture(humanView, { width: 600 });
    expect(capture.mock.calls[1]!.slice(3, 5)).toEqual([600, 400]);
    await viewer.captureUserViewpointPicture(humanView, { height: 400 });
    expect(capture.mock.calls[2]!.slice(3, 5)).toEqual([600, 400]);
    await viewer.captureUserViewpointPicture(humanView, { width: 600, height: 600 });
    expect(capture.mock.calls[3]!.slice(3, 5)).toEqual([600, 600]);
    expect(capture.mock.calls[3]![1].aspect).toBe(1);
    await viewer.captureUserViewpointPicture({ ...humanView, source: "live" });
    expect(capture.mock.calls[4]!.slice(3, 5)).toEqual([1280, 720]);
  });
});
