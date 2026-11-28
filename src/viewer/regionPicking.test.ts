import { describe, expect, it } from "vitest";
import { PerspectiveCamera, Vector2, Vector3 } from "three";
import { polygonIntersectsBrush, projectRegionTriangle } from "./regionPicking";
import { meshFaceTriangles } from "../geometry/meshFaceTriangles";
import type { Vec3 } from "../core/types";

describe("region brush footprint", () => {
  it("selects a triangle interior even when no vertex or centroid is brushed", () => {
    const polygon = [
      new Vector2(-100, -100),
      new Vector2(100, -100),
      new Vector2(0, 100),
    ];
    expect(polygonIntersectsBrush(polygon, 20, 0, 2)).toBe(true);
    expect(polygonIntersectsBrush(polygon, 90, 90, 2)).toBe(false);
  });

  it("clips triangles crossing the camera plane and rejects geometry behind it", () => {
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.updateMatrixWorld(true);
    const projected = projectRegionTriangle(
      [new Vector3(-1, -1, -2), new Vector3(1, -1, -2), new Vector3(0, 1, 1)],
      camera,
      100,
      100,
    );
    expect(projected.length).toBeGreaterThanOrEqual(3);
    expect(
      projected.every(
        (point) => Number.isFinite(point.x) && Number.isFinite(point.y),
      ),
    ).toBe(true);
    expect(
      projectRegionTriangle(
        [new Vector3(-1, -1, 2), new Vector3(1, -1, 2), new Vector3(0, 1, 2)],
        camera,
        100,
        100,
      ),
    ).toEqual([]);
  });

  it("does not mark the empty notch of a concave polygon", () => {
    const vertices: Vec3[] = [
      [0, 0, 0],
      [4, 0, 0],
      [4, 4, 0],
      [3, 4, 0],
      [3, 1, 0],
      [1, 1, 0],
      [1, 4, 0],
      [0, 4, 0],
    ];
    const triangles = meshFaceTriangles(
      vertices,
      vertices.map((_, id) => id),
    );
    const intersects = (x: number, y: number) =>
      triangles.some((triangle) =>
        polygonIntersectsBrush(
          triangle.map((id) => new Vector2(vertices[id]![0], vertices[id]![1])),
          x,
          y,
          0.1,
        ),
      );
    expect(intersects(2, 3)).toBe(false);
    expect(intersects(0.5, 3)).toBe(true);
    const area = triangles.reduce((sum, ids) => {
      const a = new Vector3(...vertices[ids[0]!]!);
      const b = new Vector3(...vertices[ids[1]!]!);
      const c = new Vector3(...vertices[ids[2]!]!);
      return sum + b.sub(a).cross(c.sub(a)).z / 2;
    }, 0);
    expect(area).toBe(10);
  });
});
