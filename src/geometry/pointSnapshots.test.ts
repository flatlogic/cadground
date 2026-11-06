import {
  BufferGeometry,
  Float32BufferAttribute,
  Matrix4,
  OrthographicCamera,
  PerspectiveCamera,
} from "three";
import { describe, expect, it } from "vitest";
import {
  encodeScenePointPly,
  encodeVisiblePointPly,
} from "./pointSnapshots";

const headerEnd = (bytes: Uint8Array): number => {
  const marker = new TextEncoder().encode("end_header\n");
  outer: for (
    let start = 0;
    start <= bytes.length - marker.length;
    start += 1
  ) {
    for (let index = 0; index < marker.length; index += 1) {
      if (bytes[start + index] !== marker[index]) {
        continue outer;
      }
    }
    return start + marker.length;
  }
  throw new Error("PLY header terminator was not found.");
};

describe("point snapshot PLY encoding", () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new Float32BufferAttribute(
      [
        0, 0, 0,
        1, 0, 0,
      ],
      3,
    ),
  );
  const source = {
    positions: geometry.getAttribute("position"),
    matrixWorld: new Matrix4().makeTranslation(2, 3, 4),
    colors: new Float32Array([
      1, 0, 0,
      0, 0.5, 1,
    ]),
  };

  it("writes every scene point with a stable point ID", () => {
    const bytes = encodeScenePointPly(source);
    const offset = headerEnd(bytes);
    const view = new DataView(bytes.buffer);

    expect(new TextDecoder().decode(bytes.slice(0, offset))).toContain(
      "element vertex 2",
    );
    expect(view.getFloat32(offset, true)).toBe(2);
    expect(view.getFloat32(offset + 4, true)).toBe(3);
    expect(view.getFloat32(offset + 8, true)).toBe(4);
    expect(view.getUint32(offset + 12, true)).toBe(0);
    expect([...bytes.slice(offset + 16, offset + 19)]).toEqual([
      255, 0, 0,
    ]);

    const second = offset + 19;
    expect(view.getFloat32(second, true)).toBe(3);
    expect(view.getUint32(second + 12, true)).toBe(1);
    expect([...bytes.slice(second + 16, second + 19)]).toEqual([
      0, 128, 255,
    ]);
  });

  it("writes visible points with camera, pixel, and depth fields", () => {
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    camera.position.set(2, 3, 9);
    camera.lookAt(2, 3, 4);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    const result = encodeVisiblePointPly(
      source,
      [0, 1],
      camera,
      1280,
      720,
      1_024,
    );
    const offset = headerEnd(result.bytes);
    const view = new DataView(result.bytes.buffer);

    expect(result.pointCount).toBe(2);
    expect(result.sample).toHaveLength(2);
    expect(result.sample[0]).toMatchObject({
      pointId: 0,
      worldPoint: [2, 3, 4],
      cameraPoint: [0, 0, 5],
      pixel: [640, 360],
      depth: 5,
      cameraDistance: 5,
      color: [255, 0, 0],
    });
    expect(view.getFloat32(offset + 20, true)).toBe(5);
    expect(view.getFloat32(offset + 24, true)).toBe(640);
    expect(view.getFloat32(offset + 28, true)).toBe(360);
    expect(view.getFloat32(offset + 32, true)).toBe(5);
    expect(view.getFloat32(offset + 36, true)).toBe(5);
    expect(view.getUint32(offset + 40, true)).toBe(0);
    const second = offset + 47;
    expect(view.getFloat32(second + 32, true)).toBe(5);
    expect(view.getFloat32(second + 36, true)).toBeCloseTo(
      Math.sqrt(26),
    );
    expect(view.getFloat32(second + 36, true)).toBeGreaterThan(
      view.getFloat32(second + 32, true),
    );
  });

  it("uses constant image scale at every orthographic depth", () => {
    const orthographicGeometry = new BufferGeometry();
    orthographicGeometry.setAttribute(
      "position",
      new Float32BufferAttribute(
        [
          1, 0, 0,
          1, 0, -3,
        ],
        3,
      ),
    );
    const camera = new OrthographicCamera(-2, 2, 1, -1, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    const result = encodeVisiblePointPly(
      {
        positions: orthographicGeometry.getAttribute("position"),
        matrixWorld: new Matrix4(),
      },
      [0, 1],
      camera,
      800,
      400,
    );

    const offset = headerEnd(result.bytes);
    const view = new DataView(result.bytes.buffer);
    const second = offset + 47;
    expect(result.pointCount).toBe(2);
    expect(view.getFloat32(offset + 24, true)).toBe(600);
    expect(view.getFloat32(offset + 28, true)).toBe(200);
    expect(view.getFloat32(offset + 32, true)).toBe(5);
    expect(view.getFloat32(second + 24, true)).toBe(600);
    expect(view.getFloat32(second + 28, true)).toBe(200);
    expect(view.getFloat32(second + 32, true)).toBe(8);
  });
});
