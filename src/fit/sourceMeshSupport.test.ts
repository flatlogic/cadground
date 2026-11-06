import { describe, expect, it } from "vitest";
import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Points,
  Vector3,
} from "three";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { ObbVolume, Vec3 } from "../core/types";
import { TriangleDistanceIndex } from "../geometry/triangleDistance";
import { evaluateFit } from "./evaluateFit";
import { sourceMeshSupport } from "./sourceMeshSupport";

const rectangle = (x0 = -1, y0 = -1, x1 = 1, y1 = 1): BufferGeometry => {
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new Float32BufferAttribute([x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0], 3),
  );
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  return geometry;
};

const box = (center: Vec3, halfExtents: Vec3): ObbVolume => ({
  kind: "obb",
  center,
  halfExtents,
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
});

describe("source mesh support", () => {
  it("accepts a matching sparse mesh where nearest-vertex support fails", () => {
    const mesh = new Mesh(rectangle());
    const engine = new CadgroundEngine();
    engine.addSurface("plane", { domain: { u: [-1, 1], v: [-1, 1] } });
    const points: Vec3[] = [
      [-1, -1, 0],
      [1, -1, 0],
      [1, 1, 0],
      [-1, 1, 0],
    ];
    const cloud = { points, sourceIndices: [0, 1, 2, 3], totalPoints: 4 };
    const options = { tolerance: 0.008, cadSampleLimit: 1_000 };
    const pointResult = evaluateFit(cloud, engine.snapshot(), options).result;
    const meshResult = evaluateFit(
      { ...cloud, supportMesh: sourceMeshSupport(mesh) },
      engine.snapshot(),
      options,
    ).result;

    expect(pointResult.accepted).toBe(false);
    expect(pointResult.cadToCloud.p95).toBeGreaterThan(1);
    expect(pointResult.distanceMethod.cadToCloud).toBe("surface-sampled");
    expect(meshResult.accepted).toBe(true);
    expect(meshResult.cadToCloud.coverage).toBe(1);
    expect(meshResult.cadToCloud.p95).toBe(0);
    expect(meshResult.distanceMethod.cadToCloud).toBe("source-triangles");
    expect(meshResult.cloudToCad).toEqual(pointResult.cloudToCad);
    expect(meshResult.sampling.supportCloudPoints).toBe(0);
    expect(meshResult.sampling.supportMeshTriangles).toBe(2);
  });

  it("reports a real offset in meters without changing the tolerance", () => {
    const engine = new CadgroundEngine();
    engine.addSurface("plane", {
      frame: { origin: [0, 0, 0.012], rotation: [0, 0, 0] },
    });
    const result = evaluateFit(
      {
        points: [[0, 0, 0]],
        sourceIndices: [0],
        totalPoints: 1,
        supportMesh: sourceMeshSupport(new Mesh(rectangle(-5, -5, 5, 5))),
      },
      engine.snapshot(),
      { tolerance: 0.008 },
    ).result;
    expect(result.cadToCloud.p95).toBe(0.012);
    expect(result.cadToCloud.coverage).toBe(0);
    expect(result.tolerance).toBe(0.008);
    expect(result.accepted).toBe(false);
  });

  it("preserves source holes instead of spanning them with support", () => {
    const mesh = new Group();
    mesh.add(
      new Mesh(rectangle(-1, -1, -0.25, 1)),
      new Mesh(rectangle(0.25, -1, 1, 1)),
      new Mesh(rectangle(-0.25, -1, 0.25, -0.25)),
      new Mesh(rectangle(-0.25, 0.25, 0.25, 1)),
    );
    const index = sourceMeshSupport(mesh);
    expect(index.nearest([0, 0, 0])!.distanceSquared).toBeCloseTo(0.25 ** 2);
    expect(index.nearest([0.5, 0, 0])!.distanceSquared).toBeCloseTo(0);
  });

  it("uses world transforms, nonuniform scaling, instances, and non-indexed triangles", () => {
    const root = new Group();
    root.position.set(5, -3, 7);
    root.rotation.set(0.3, -0.6, 0.8);
    root.scale.set(2, 3, 4);
    const mesh = new InstancedMesh(
      rectangle().toNonIndexed(),
      new MeshBasicMaterial(),
      2,
    );
    mesh.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, 1));
    mesh.setMatrixAt(1, new Matrix4().makeTranslation(0, 0, 4));
    root.add(mesh);
    const index = sourceMeshSupport(root);
    for (const z of [1, 4]) {
      const point = new Vector3(0, 0, z + 0.125)
        .applyMatrix4(root.matrixWorld)
        .toArray() as Vec3;
      expect(index.nearest(point)!.distanceSquared).toBeCloseTo(0.5 ** 2);
    }
    expect(index.triangleCount).toBe(4);
  });

  it("supports indexed point geometry from PLY files", () => {
    const source = new Points(rectangle());
    source.position.set(0, 0, 2);
    expect(
      sourceMeshSupport(source).nearest([0, 0, 2.01])!.distanceSquared,
    ).toBeCloseTo(0.01 ** 2);
  });

  it("clips triangles crossing a rotated focus even when their vertices are outside", () => {
    const c = Math.SQRT1_2;
    const focus: ObbVolume = {
      ...box([0, 0, 0], [0.2, 0.3, 0.1]),
      axes: [
        [c, c, 0],
        [-c, c, 0],
        [0, 0, 1],
      ],
    };
    const index = sourceMeshSupport(new Mesh(rectangle()), focus);
    expect(index.nearest([0, 0, 0])!.distanceSquared).toBeCloseTo(0);
    const result = index.nearest([0.5 * c, 0.5 * c, 0])!;
    expect(result.distanceSquared).toBeCloseTo(0.3 ** 2);
    expect(result.point[0]).toBeCloseTo(0.2 * c);
    expect(result.point[1]).toBeCloseTo(0.2 * c);
  });

  it("subtracts exclusions through triangle interiors without creating caps", () => {
    const index = sourceMeshSupport(new Mesh(rectangle()), undefined, [
      box([0, 0, 0], [0.2, 0.3, 0.1]),
    ]);
    expect(index.nearest([0, 0, 0])!.distanceSquared).toBeCloseTo(0.2 ** 2);
    expect(index.nearest([0, 0, 0.05])!.distanceSquared).toBeCloseTo(
      0.2 ** 2 + 0.05 ** 2,
    );
    expect(index.nearest([0.7, 0.7, 0])!.distanceSquared).toBeCloseTo(0);
  });

  it("honors overlapping rotated exclusions and focus together", () => {
    const c = Math.SQRT1_2;
    const rotation = new Matrix4().makeRotationZ(Math.PI / 4);
    const exclusions = [-0.1, 0.1].map((x): ObbVolume => ({
      ...box(
        new Vector3(x, 0, 0).applyMatrix4(rotation).toArray() as Vec3,
        [0.15, 0.4, 0.1],
      ),
      axes: [
        [c, c, 0],
        [-c, c, 0],
        [0, 0, 1],
      ],
    }));
    const index = sourceMeshSupport(
      new Mesh(rectangle()),
      box([0, 0, 0], [0.8, 0.8, 0.1]),
      exclusions,
    );
    expect(index.nearest([0, 0, 0])!.distanceSquared).toBeCloseTo(0.25 ** 2);
  });

  it("does not let visibility change support and rejects entirely excluded geometry", () => {
    const mesh = new Mesh(rectangle());
    mesh.visible = false;
    expect(sourceMeshSupport(mesh).nearest([0, 0, 0])!.distanceSquared).toBe(0);
    expect(() =>
      sourceMeshSupport(mesh, undefined, [box([0, 0, 0.1], [2, 2, 0.1])]),
    ).toThrow("No source mesh triangles remain");
  });

  it("queries both BVH branches and ignores degenerate scan faces", () => {
    const triangles = Array.from({ length: 40 }, (_, i) => ({
      a: [i * 3, 0, 0] as Vec3,
      b: [i * 3 + 1, 0, 0] as Vec3,
      c: [i * 3, 1, 0] as Vec3,
    }));
    triangles.push({ a: [0, 0, 0], b: [0, 0, 0], c: [0, 0, 0] });
    const index = new TriangleDistanceIndex(triangles);
    expect(index.triangleCount).toBe(40);
    for (let i = 39; i >= 0; i -= 1) {
      expect(
        index.nearest([i * 3 + 0.2, 0.2, 0.5])!.distanceSquared,
      ).toBeCloseTo(0.25);
    }
    expect(
      () =>
        new TriangleDistanceIndex([
          { a: [NaN, 0, 0], b: [0, 1, 0], c: [1, 0, 0] },
        ]),
    ).toThrow("finite triangle coordinates");
  });
});
