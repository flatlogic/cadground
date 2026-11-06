import { Euler, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { Vec3 } from "../core/types";
import {
  axisAlignedBoundingBoxFromPoints,
  boundedPlaneDomainOnSupport,
  boundedPlaneFromOrderedPoints,
  isUsableBoundingBox,
  orientedBoundingBoxFromPoints,
} from "./manualBoundingBox";

describe("manual bounding boxes", () => {
  it("derives exact world-axis bounds, center, and size", () => {
    const points: Vec3[] = [
      [4, -2, 8],
      [1, 3, 2],
      [2, 0, 11],
    ];

    expect(axisAlignedBoundingBoxFromPoints(points)).toEqual({
      bounds: {
        min: [1, -2, 2],
        max: [4, 3, 11],
      },
      center: [2.5, 0.5, 6.5],
      size: [3, 5, 9],
    });
  });

  it("requires selected points to span all three dimensions", () => {
    expect(axisAlignedBoundingBoxFromPoints([])).toBeUndefined();
    expect(
      isUsableBoundingBox(
        axisAlignedBoundingBoxFromPoints([
          [0, 0, 0],
          [2, 3, 0],
        ]),
      ),
    ).toBe(false);
    expect(
      isUsableBoundingBox(
        axisAlignedBoundingBoxFromPoints([
          [0, 0, 0],
          [2, 3, 4],
        ]),
      ),
    ).toBe(true);
  });

  it("recovers an oriented box from unordered corner points", () => {
    const center: Vec3 = [4, -3, 8];
    const size: Vec3 = [2, 1, 6];
    const sourceRotation = new Euler(
      10 * Math.PI / 180,
      -15 * Math.PI / 180,
      32 * Math.PI / 180,
      "XYZ",
    );
    const sourceAxes = [
      new Vector3(1, 0, 0).applyEuler(sourceRotation),
      new Vector3(0, 1, 0).applyEuler(sourceRotation),
      new Vector3(0, 0, 1).applyEuler(sourceRotation),
    ];
    const corners: Vec3[] = [];
    for (const x of [-size[0] / 2, size[0] / 2]) {
      for (const y of [-size[1] / 2, size[1] / 2]) {
        for (const z of [-size[2] / 2, size[2] / 2]) {
          corners.push(
            new Vector3(x, y, z)
              .applyEuler(sourceRotation)
              .add(new Vector3().fromArray(center))
              .toArray() as Vec3,
          );
        }
      }
    }

    const fitted = orientedBoundingBoxFromPoints([
      corners[5]!,
      corners[1]!,
      corners[7]!,
      corners[0]!,
      corners[3]!,
      corners[6]!,
      corners[2]!,
      corners[4]!,
    ]);

    expect(fitted).toBeDefined();
    expect(fitted!.center).toEqual(
      expect.arrayContaining([
        expect.closeTo(center[0], 8),
        expect.closeTo(center[1], 8),
        expect.closeTo(center[2], 8),
      ]),
    );
    for (let axis = 0; axis < 3; axis += 1) {
      expect(fitted!.size[axis]).toBeCloseTo(size[axis]!, 7);
    }
    for (let axis = 0; axis < 3; axis += 1) {
      expect(
        Math.abs(
          new Vector3()
            .fromArray(fitted!.axes[axis]!)
            .dot(sourceAxes[axis]!),
        ),
      ).toBeCloseTo(1, 8);
    }
    for (const point of corners) {
      for (let axis = 0; axis < 3; axis += 1) {
        const offset = new Vector3(...point).sub(
          new Vector3(...fitted!.center),
        );
        const localCoordinate = offset.dot(
          new Vector3(...fitted!.axes[axis]!),
        );
        expect(Math.abs(localCoordinate)).toBeLessThanOrEqual(
          fitted!.halfExtents[axis]! + 1e-9,
        );
      }
    }
  });

  it("does not invent depth from coplanar picks", () => {
    expect(
      orientedBoundingBoxFromPoints([
        [0, 0, 0],
        [2, 0, 0],
        [2, 3, 0],
        [0, 3, 0],
      ]),
    ).toBeUndefined();
  });

  it("derives one bounded analytic plane from ordered exact perimeter points", () => {
    const rotation = new Euler(
      18 * Math.PI / 180,
      -12 * Math.PI / 180,
      27 * Math.PI / 180,
      "XYZ",
    );
    const translation = new Vector3(3, -2, 5);
    const points = [
      [0, 0, 0],
      [4, 0, 0],
      [4, 2, 0],
      [0, 2, 0],
    ].map(
      (point) =>
        new Vector3().fromArray(point).applyEuler(rotation).add(translation)
          .toArray() as Vec3,
    );

    const plane = boundedPlaneFromOrderedPoints(points);

    expect(plane).toBeDefined();
    expect(plane!.domain.u[1] - plane!.domain.u[0]).toBeCloseTo(4, 8);
    expect(plane!.domain.v[1] - plane!.domain.v[0]).toBeCloseTo(2, 8);
    expect(plane!.maxResidual).toBeCloseTo(0, 10);
    const expectedNormal = new Vector3(0, 0, 1).applyEuler(rotation);
    expect(
      Math.abs(new Vector3().fromArray(plane!.normal).dot(expectedNormal)),
    ).toBeCloseTo(1, 8);
  });

  it("rejects non-planar and degenerate perimeter evidence", () => {
    expect(
      boundedPlaneFromOrderedPoints([
        [0, 0, 0],
        [2, 0, 0],
        [2, 3, 0.2],
        [0, 3, 0],
      ]),
    ).toBeUndefined();
    expect(
      boundedPlaneFromOrderedPoints([
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
      ]),
    ).toBeUndefined();
  });

  it("reuses one support plane for separately bounded coplanar panels", () => {
    const support = {
      origin: [3, -2, 5] as Vec3,
      rotation: [18, -12, 27] as Vec3,
    };
    const rotation = new Euler(
      support.rotation[0] * Math.PI / 180,
      support.rotation[1] * Math.PI / 180,
      support.rotation[2] * Math.PI / 180,
      "XYZ",
    );
    const normal = new Vector3(0, 0, 1).applyEuler(rotation);
    const translation = new Vector3().fromArray(support.origin);
    const points = [
      [5, 1, 0.01],
      [8, 1, -0.01],
      [8, 2, 0.02],
      [5, 2, -0.02],
    ].map(
      (point) =>
        new Vector3()
          .fromArray(point)
          .applyEuler(rotation)
          .add(translation)
          .toArray() as Vec3,
    );

    const bounded = boundedPlaneDomainOnSupport(points, support);

    expect(bounded).toBeDefined();
    expect(bounded!.domain.u[0]).toBeCloseTo(5, 8);
    expect(bounded!.domain.u[1]).toBeCloseTo(8, 8);
    expect(bounded!.domain.v[0]).toBeCloseTo(1, 8);
    expect(bounded!.domain.v[1]).toBeCloseTo(2, 8);
    expect(bounded!.maxResidual).toBeCloseTo(0.02, 8);

    const outside = points.map(
      (point) =>
        new Vector3()
          .fromArray(point)
          .addScaledVector(normal, 0.04)
          .toArray() as Vec3,
    );
    expect(boundedPlaneDomainOnSupport(outside, support)).toBeUndefined();
  });
});
