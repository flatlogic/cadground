import { describe, expect, it, vi } from "vitest";
import { DroneCamera } from "./DroneCamera";

describe("DroneCamera", () => {
  it("moves relative to its current viewing direction", () => {
    const changed = vi.fn();
    const camera = new DroneCamera(
      [0, -10, 0],
      [0, 0, 0],
      changed,
    );

    camera.move({ forward: 2, right: 1, up: 3 });

    expect(camera.position[0]).toBeCloseTo(1);
    expect(camera.position[1]).toBeCloseTo(-8);
    expect(camera.position[2]).toBeCloseTo(3);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("rotates incrementally from its current orientation", () => {
    const camera = new DroneCamera(
      [0, -10, 0],
      [0, 0, 0],
      () => undefined,
    );

    camera.rotate({ yaw: 90 });
    const { forward } = camera.snapshot();

    expect(forward[0]).toBeCloseTo(-1);
    expect(forward[1]).toBeCloseTo(0);
    expect(forward[2]).toBeCloseTo(0);
  });

  it("delegates picture capture to the attached renderer", async () => {
    const camera = new DroneCamera(
      [0, -10, 0],
      [0, 0, 0],
      () => undefined,
    );
    const capture = {
      pictureId: "picture-test",
      dataUrl: "data:image/png;base64,test",
      filename: "test.png",
      capturedAt: "2026-07-23T00:00:00.000Z",
      width: 1280,
      height: 720,
      fieldOfViewDegrees: 55,
      camera: camera.snapshot(),
      modelRevision: 0,
      visibility: {
        pointCloud: true,
        cad: true,
        residualHeatmap: false,
      },
      visibleObjects: [],
    };
    camera.setCaptureHandler(() => capture);

    await expect(camera.takePicture()).resolves.toEqual(capture);
  });

  it("restores an absolute pose", () => {
    const source = new DroneCamera(
      [2, -4, 6],
      [0, 0, 1],
      () => undefined,
    );
    source.rotate({ yaw: 18, pitch: -7 });

    const target = new DroneCamera(
      [0, -10, 0],
      [0, 0, 0],
      () => undefined,
    );
    target.restore(source.snapshot());

    expect(target.snapshot().position).toEqual(source.snapshot().position);
    expect(target.snapshot().orientation).toEqual(
      source.snapshot().orientation,
    );
  });

  it("frames bounds while preserving the current viewing direction", () => {
    const changed = vi.fn();
    const camera = new DroneCamera(
      [8, -10, 6],
      [0, 0, 2],
      changed,
    );
    camera.rotate({ yaw: 17, pitch: -8 });
    changed.mockClear();
    const before = camera.snapshot();
    const bounds = {
      min: [-3, -2, 0] as [number, number, number],
      max: [5, 4, 7] as [number, number, number],
    };

    const framed = camera.frameBounds(bounds);

    expect(framed.forward).toEqual(before.forward);
    expect(framed.right).toEqual(before.right);
    expect(framed.up).toEqual(before.up);
    expect(changed).toHaveBeenCalledOnce();

    const center = bounds.min.map(
      (minimum, index) => (minimum + bounds.max[index]!) / 2,
    );
    const centerOffset = center.map(
      (coordinate, index) => coordinate - framed.position[index]!,
    );
    const dot = (left: number[], right: number[]) =>
      left.reduce(
        (sum, value, index) => sum + value * right[index]!,
        0,
      );
    expect(dot(centerOffset, framed.right)).toBeCloseTo(0);
    expect(dot(centerOffset, framed.up)).toBeCloseTo(0);

    const verticalTangent = Math.tan((55 * Math.PI) / 360);
    const horizontalTangent = verticalTangent * (16 / 9);
    for (const x of [bounds.min[0], bounds.max[0]]) {
      for (const y of [bounds.min[1], bounds.max[1]]) {
        for (const z of [bounds.min[2], bounds.max[2]]) {
          const offset = [
            x - framed.position[0],
            y - framed.position[1],
            z - framed.position[2],
          ];
          const depth = dot(offset, framed.forward);
          expect(depth).toBeGreaterThan(0);
          expect(Math.abs(dot(offset, framed.right)) / depth).toBeLessThan(
            horizontalTangent,
          );
          expect(Math.abs(dot(offset, framed.up)) / depth).toBeLessThan(
            verticalTangent,
          );
        }
      }
    }
  });
});
