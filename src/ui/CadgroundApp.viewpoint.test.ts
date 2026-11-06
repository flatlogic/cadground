import { describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { UserViewpoint } from "../core/types";
import { CadgroundApp } from "./CadgroundApp";

const viewpoint = (): UserViewpoint => ({
  source: "task-start", viewportMode: "overview",
  camera: { position: [8, 9, 10], orientation: [0, 0, 0, 1], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0] },
  projection: { kind: "perspective", verticalFieldOfViewDegrees: 37, aspectRatio: 1.5 },
  visibility: { sourceMesh: false, pointCloud: true, cad: false, residualHeatmap: false },
  modelRevision: 123,
});

describe("task viewpoint capture isolation", () => {
  it.each([false, true])("restores visibility and publication suppression after capture (failure: %s)", async (failure) => {
    const engine = new CadgroundEngine();
    const original = engine.snapshot();
    const app = Object.create(CadgroundApp.prototype) as CadgroundApp;
    const capture = vi.fn(async (supplied: UserViewpoint) => {
      expect(engine.snapshot().visibility).toEqual(supplied.visibility);
      expect(supplied.modelRevision).toBe(original.modelRevision);
      expect((app as unknown as { suppressSessionPublish: boolean }).suppressSessionPublish).toBe(true);
      if (failure) { throw new Error("capture failed"); }
      return { pictureId: "test", modelRevision: supplied.modelRevision };
    });
    Object.assign(app, { engine, suppressSessionPublish: false, viewer: { captureUserViewpointPicture: capture }, finalizePictureCapture: vi.fn(async (result) => result) });
    const operation = app.getUserViewpoint(true, {}, viewpoint());
    if (failure) {
      await expect(operation).rejects.toThrow("capture failed");
    } else {
      const result = await operation;
      expect(result.modelRevision).toBe(original.modelRevision);
      expect(result.source).toBe("task-start");
      expect(result.picture?.modelRevision).toBe(original.modelRevision);
    }
    expect(engine.snapshot().visibility).toEqual(original.visibility);
    expect((app as unknown as { suppressSessionPublish: boolean }).suppressSessionPublish).toBe(false);
  });
});
