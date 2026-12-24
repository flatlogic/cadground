import { describe, expect, it } from "vitest";
import { Box3, Mesh, Object3D, PerspectiveCamera, Quaternion, Vector3 } from "three";
import { createDroneVisual } from "./droneVisual";
import { droneVisualScale } from "./pointCloudDisplay";

describe("Delta drone visual", () => {
  it("keeps the previous footprint and scene-relative helper scale", () => {
    const visual = createDroneVisual("drone-1");
    const model = visual.getObjectByName("Delta")!;
    const size = new Box3().setFromObject(model).getSize(new Vector3());
    expect(size.x).toBeCloseTo(1.256, 4);
    expect(visual.position.toArray()).toEqual([0, 0, 0]);
    expect(visual.quaternion.toArray()).toEqual([0, 0, 0, 1]);
    expect(visual.scale.toArray()).toEqual([1, 1, 1]);
    visual.scale.setScalar(droneVisualScale(100));
    visual.updateMatrixWorld(true);
    expect(new Box3().setFromObject(model).getSize(new Vector3()).x).toBeCloseTo(size.x * 4);
  });

  it("keeps the cyan scanner facing along the camera after moving and rotating", () => {
    const visual = createDroneVisual("drone-2");
    visual.position.set(13, -7, 5);
    visual.quaternion.setFromAxisAngle(new Vector3(1, 2, 3).normalize(), 1.2);
    visual.updateMatrixWorld(true);
    const emitter = visual.getObjectByName("Emitter")!;
    const scannerForward = new Vector3(0, 0, 1).applyQuaternion(emitter.getWorldQuaternion(new Quaternion()));
    const cameraForward = new Vector3(0, 0, -1).applyQuaternion(visual.quaternion);
    expect(scannerForward.distanceTo(cameraForward)).toBeLessThan(1e-12);
    const scannerOffset = emitter.getWorldPosition(new Vector3()).sub(visual.position);
    expect(scannerOffset.dot(cameraForward)).toBeGreaterThan(0);
  });

  it("excludes every model part and the heading from scan captures", () => {
    const visual = createDroneVisual("drone-1");
    const captureCamera = new PerspectiveCamera();
    const overviewCamera = new PerspectiveCamera();
    overviewCamera.layers.enable(1);
    visual.traverse((part) => {
      expect(part.layers.test(captureCamera.layers)).toBe(false);
      expect(part.layers.test(overviewCamera.layers)).toBe(true);
    });
  });

  it("keeps the support arms upright when the viewer changes the world to Z-up", () => {
    const previousUp = Object3D.DEFAULT_UP.clone();
    try {
      Object3D.DEFAULT_UP.set(0, 0, 1);
      const visual = createDroneVisual("drone-1");
      visual.updateMatrixWorld(true);
      for (const arm of visual.getObjectByName("Delta")!.children.filter((part) => part.name === "Beam")) {
        const up = new Vector3(0, 1, 0).applyQuaternion(arm.getWorldQuaternion(new Quaternion()));
        expect(up.distanceTo(new Vector3(0, 1, 0))).toBeLessThan(1e-12);
      }
    } finally {
      Object3D.DEFAULT_UP.copy(previousUp);
    }
  });

  it("owns its resources so deleting one drone cannot dispose another", () => {
    const first = createDroneVisual("drone-1");
    const second = createDroneVisual("drone-2");
    const firstMeshes: Mesh[] = [];
    const secondMeshes: Mesh[] = [];
    first.traverse((part) => {
      if (part instanceof Mesh) {
        firstMeshes.push(part);
      }
    });
    second.traverse((part) => {
      if (part instanceof Mesh) {
        secondMeshes.push(part);
      }
    });
    for (const mesh of secondMeshes) {
      expect(firstMeshes.some((other) => other.geometry === mesh.geometry || other.material === mesh.material)).toBe(false);
    }
  });
});
