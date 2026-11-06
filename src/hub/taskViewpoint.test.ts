import { describe, expect, it, vi } from "vitest";
import type { TaskViewpoint } from "../core/types";
import { normalizeTaskViewpoint } from "./taskViewpoint";

const valid = (): TaskViewpoint => ({
  sceneKey: "builtin:starter-stool",
  viewpoint: {
    viewportMode: "overview",
    camera: { position: [4, 5, 6], orientation: [0, 0, 0, 1], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0] },
    projection: { kind: "perspective", verticalFieldOfViewDegrees: 38, aspectRatio: 1.5 },
    visibility: { sourceMesh: true, pointCloud: false, cad: true, residualHeatmap: false },
    modelRevision: 12,
  },
});

describe("task viewpoint handoff", () => {
  it("strips injected image, renderer, timestamp and authorization data, and takes its own timestamp", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-14T10:00:00Z"));
    try {
      const input = valid();
      Object.assign(input, { authorization: "secret" });
      Object.assign(input.viewpoint, { picture: { dataUrl: "data:image/png;secret" }, renderer: "user", capturedAt: "forged", source: "live" });
      const result = normalizeTaskViewpoint(input, input.sceneKey);
      expect(result.viewpoint).toMatchObject({ source: "task-start", capturedAt: "2026-10-14T10:00:00.000Z" });
      expect(result).not.toHaveProperty("authorization");
      expect(result.viewpoint).not.toHaveProperty("picture");
      expect(result.viewpoint).not.toHaveProperty("renderer");
      expect(result.viewpoint.camera).not.toBe(input.viewpoint.camera);
    } finally { vi.useRealTimers(); }
  });

  it("rejects a camera for a different scene", () => {
    expect(() => normalizeTaskViewpoint(valid(), "shared-file:another")).toThrow("different scene");
  });

  it.each([
    (value: TaskViewpoint) => { value.viewpoint.camera.position[0] = Infinity; },
    (value: TaskViewpoint) => { value.viewpoint.camera.position[0] = 1e10; },
    (value: TaskViewpoint) => { value.viewpoint.camera.orientation = [0, 0, 0, 0]; },
    (value: TaskViewpoint) => { value.viewpoint.camera.up[0] = NaN; },
    (value: TaskViewpoint) => { value.viewpoint.projection.verticalFieldOfViewDegrees = 180; },
    (value: TaskViewpoint) => { value.viewpoint.projection.verticalFieldOfViewDegrees = 0; },
    (value: TaskViewpoint) => { value.viewpoint.projection.aspectRatio = -1; },
    (value: TaskViewpoint) => { value.viewpoint.projection.aspectRatio = 1000; },
    (value: TaskViewpoint) => { value.viewpoint.modelRevision = -1; },
    (value: TaskViewpoint) => { Object.assign(value.viewpoint.visibility, { pointCloud: "true" }); },
  ])("rejects malformed or excessive camera data (%#)", (mutate) => {
    const input = valid();
    mutate(input);
    expect(() => normalizeTaskViewpoint(input, input.sceneKey)).toThrow("valid camera");
  });

  it("derives camera axes from the validated quaternion", () => {
    const input = valid();
    input.viewpoint.camera.right = [0, 1, 0];
    expect(normalizeTaskViewpoint(input, input.sceneKey).viewpoint.camera.right).toEqual([1, 0, 0]);
  });

  it("preserves the human drone's focus independently of the internal selected drone", () => {
    const input = valid();
    input.viewpoint.viewportMode = "drone";
    input.viewpoint.focus = { volume: { kind: "obb", center: [1, 2, 3], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [4, 5, 6] }, objectIds: ["chair"] };
    expect(normalizeTaskViewpoint(input, input.sceneKey).viewpoint.focus).toEqual(input.viewpoint.focus);
    input.viewpoint.focus.volume.axes[1] = [1, 0, 0];
    expect(() => normalizeTaskViewpoint(input, input.sceneKey)).toThrow("valid camera");
  });
});
