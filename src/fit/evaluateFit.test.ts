import { describe, expect, it } from "vitest";
import { Euler, Vector3 } from "three";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { ObbVolume, Vec3 } from "../core/types";
import { evaluateFit } from "./evaluateFit";

const identityObb = (min: Vec3, max: Vec3): ObbVolume => ({
  kind: "obb",
  center: min.map(
    (value, axis) => (value + max[axis]!) / 2,
  ) as Vec3,
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  halfExtents: min.map(
    (value, axis) => (max[axis]! - value) / 2,
  ) as Vec3,
});

const grid = (
  minimum: number,
  maximum: number,
  count: number,
  z = 0,
): Vec3[] => {
  const points: Vec3[] = [];
  for (let x = 0; x < count; x += 1) {
    for (let y = 0; y < count; y += 1) {
      points.push([
        minimum + ((maximum - minimum) * x) / (count - 1),
        minimum + ((maximum - minimum) * y) / (count - 1),
        z,
      ]);
    }
  }
  return points;
};

const sample = (points: Vec3[]) => ({
  points,
  sourceIndices: points.map((_, index) => index),
  totalPoints: points.length,
});

const boxSurface = (halfExtent: number, count: number): Vec3[] => {
  const points: Vec3[] = [];
  for (let first = 0; first < count; first += 1) {
    for (let second = 0; second < count; second += 1) {
      const a =
        -halfExtent + 2 * halfExtent * first / (count - 1);
      const b =
        -halfExtent + 2 * halfExtent * second / (count - 1);
      points.push(
        [-halfExtent, a, b],
        [halfExtent, a, b],
        [a, -halfExtent, b],
        [a, halfExtent, b],
        [a, b, -halfExtent],
        [a, b, halfExtent],
      );
    }
  }
  return points;
};

describe("evaluateFit", () => {
  it("evaluates a rotated analytic box in its true orientation", () => {
    const rotation = new Euler(0.12, -0.2, 0.63, "XYZ");
    const points = boxSurface(1, 15).map((point): Vec3 => {
      const rotated = new Vector3(...point).applyEuler(rotation);
      return [rotated.x, rotated.y, rotated.z];
    });
    const engine = new CadgroundEngine();
    engine.addShape("box", {
      position: [0, 0, 0],
      rotation: [
        rotation.x * 180 / Math.PI,
        rotation.y * 180 / Math.PI,
        rotation.z * 180 / Math.PI,
      ],
      parameters: { size: [2, 2, 2] },
    });

    const result = evaluateFit(sample(points), engine.snapshot(), {
      tolerance: 0.12,
      cloudSampleLimit: 5_000,
      cadSampleLimit: 5_000,
    }).result;

    expect(result.cloudToCad.coverage).toBeGreaterThanOrEqual(0.99);
    expect(result.cloudToCad.p95).toBeLessThan(0.01);
    expect(result.cadToCloud.coverage).toBeGreaterThanOrEqual(0.95);
  });

  it("does not count a reference mesh as CAD", () => {
    const engine = new CadgroundEngine();
    engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
      "Scene reference",
      true,
    );

    const analysis = evaluateFit(
      sample(grid(-1, 1, 21)),
      engine.snapshot(),
      { tolerance: 0.15 },
    );

    expect(analysis.result.accepted).toBe(false);
    expect(analysis.result.sampling.cadPoints).toBe(0);
    expect(analysis.result.reasons).toContain(
      "No CAD geometry is available to evaluate.",
    );
  });

  it("accepts a well-supported polygon face in both directions", () => {
    const engine = new CadgroundEngine();
    engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
    );

    const analysis = evaluateFit(
      sample(grid(-1, 1, 21)),
      engine.snapshot(),
      {
        tolerance: 0.15,
        cloudSampleLimit: 1_000,
        cadSampleLimit: 3_000,
      },
    );

    expect(analysis.result.accepted).toBe(true);
    expect(analysis.result.cloudToCad.coverage).toBeGreaterThanOrEqual(0.95);
    expect(analysis.result.cadToCloud.coverage).toBeGreaterThanOrEqual(0.95);
    expect(analysis.result.entities).toMatchObject([
      {
        id: "mesh-1",
        accepted: true,
      },
    ]);
  });

  it("does not treat a planar hole as reconstructed CAD surface", () => {
    const engine = new CadgroundEngine();
    engine.addSurface("plane", {
      boundary: {
        outer: [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ],
        holes: [
          [
            [-0.5, -0.5],
            [-0.5, 0.5],
            [0.5, 0.5],
            [0.5, -0.5],
          ],
        ],
      },
    });

    const result = evaluateFit(sample(grid(-0.25, 0.25, 7)), engine.snapshot(), {
      tolerance: 0.1,
      cloudSampleLimit: 1_000,
      cadSampleLimit: 3_000,
    }).result;

    expect(result.cloudToCad.coverage).toBe(0);
    expect(result.cloudToCad.p95).toBeGreaterThan(0.4);
  });

  it("rejects missing and protruding geometry independently", () => {
    const shifted = new CadgroundEngine();
    shifted.addMesh(
      [
        [-1, -1, 0.6],
        [1, -1, 0.6],
        [1, 1, 0.6],
        [-1, 1, 0.6],
      ],
      [[0, 1, 2, 3]],
    );
    const shiftedResult = evaluateFit(
      sample(grid(-1, 1, 21)),
      shifted.snapshot(),
      { tolerance: 0.15 },
    ).result;
    expect(shiftedResult.accepted).toBe(false);
    expect(shiftedResult.cloudToCad.p95).toBeGreaterThan(0.5);

    const oversized = new CadgroundEngine();
    oversized.addMesh(
      [
        [-3, -3, 0],
        [3, -3, 0],
        [3, 3, 0],
        [-3, 3, 0],
      ],
      [[0, 1, 2, 3]],
    );
    const oversizedResult = evaluateFit(
      sample(grid(-0.5, 0.5, 21)),
      oversized.snapshot(),
      { tolerance: 0.15 },
    ).result;
    expect(oversizedResult.accepted).toBe(false);
    expect(oversizedResult.cadToCloud.coverage).toBeLessThan(0.5);
    expect(oversizedResult.entities[0]?.accepted).toBe(false);
  });

  it("reports explicit noise exclusions without counting them as residuals", () => {
    const engine = new CadgroundEngine();
    engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
    );
    const active = grid(-1, 1, 21);
    const analysis = evaluateFit(
      {
        points: active,
        sourceIndices: active.map((_, index) => index),
        totalPoints: active.length + 25,
        activePoints: active.length,
        excludedPoints: 25,
        exclusionRegions: [
          {
            id: "region-1",
            pointCount: 25,
            reason: "Detached scan fragment",
          },
        ],
      },
      engine.snapshot(),
      { tolerance: 0.15 },
    );

    expect(analysis.result.accepted).toBe(true);
    expect(analysis.result.sampling).toMatchObject({
      activeCloudPoints: active.length,
      excludedCloudPoints: 25,
      exclusionRegions: [{ id: "region-1" }],
    });
    expect(analysis.result.warnings).toContainEqual(
      expect.stringContaining("excluded by explicit noise masks"),
    );
  });

  it("keeps visually hidden CAD geometry in residual evaluation", () => {
    const engine = new CadgroundEngine();
    const mesh = engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
    );
    engine.updateComponent(mesh.id, {
      color: "#123456",
      visible: false,
    });

    const result = evaluateFit(
      sample(grid(-1, 1, 21)),
      engine.snapshot(),
      { tolerance: 0.15 },
    ).result;

    expect(result.accepted).toBe(true);
    expect(result.entities).toMatchObject([
      {
        id: mesh.id,
        accepted: true,
      },
    ]);
  });

  it("does not award or penalize residual coverage for explicit semantic continuations", () => {
    const engine = new CadgroundEngine();
    const observed = engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
      "Observed wall face",
    );
    const inferred = engine.addMesh(
      [
        [10, 10, 0],
        [12, 10, 0],
        [12, 12, 0],
        [10, 12, 0],
      ],
      [[0, 1, 2, 3]],
      "Occluded continuation",
    );
    engine.createObject({
      id: "wall-01",
      name: "Wall",
      class: "structure",
      planningVolume: identityObb([-1, -1, -0.1], [12, 12, 0.1]),
      visibility: "partial",
      evidence: "partially-observed",
      confidence: 0.96,
      representation: "composed",
      surfacePolicy: "continuous",
      validationRule: "Continue the planar wall through occlusion.",
      relationships: [],
      status: "validated",
      componentIds: [observed.id, inferred.id],
      inferredComponentIds: [inferred.id],
      assignedDroneId: "drone-1",
      inferenceReason:
        "The same wall plane continues behind an occluding cabinet.",
      color: "#ff8c32",
      visible: true,
    });

    const result = evaluateFit(
      sample(grid(-1, 1, 21)),
      engine.snapshot(),
      { tolerance: 0.15 },
    ).result;

    expect(result.accepted).toBe(true);
    expect(result.entities.map(({ id }) => id)).toEqual([observed.id]);
    expect(result.sampling.inferredCadEntityIds).toEqual([inferred.id]);
    expect(result.warnings).toContainEqual(
      expect.stringContaining("excluded from residual coverage"),
    );
  });

  it("evaluates only focused cloud points and CAD geometry", () => {
    const engine = new CadgroundEngine();
    const target = engine.addMesh(
      [
        [-3, -3, 0],
        [3, -3, 0],
        [3, 3, 0],
        [-3, 3, 0],
      ],
      [[0, 1, 2, 3]],
      "Target floor",
    );
    const targetObject = engine.createObject({
      id: "target-floor",
      name: "Target floor",
      class: "structure",
      planningVolume: identityObb([-3, -3, -0.1], [3, 3, 0.1]),
      visibility: "clear",
      evidence: "observed",
      confidence: 1,
      representation: "source-topology",
      surfacePolicy: "continuous",
      validationRule: "Match the observed floor boundary.",
      relationships: [],
      status: "modeled",
      componentIds: [target.id],
      color: "#ff8c32",
      visible: true,
    });
    engine.addMesh(
      [
        [10, 10, 0],
        [12, 10, 0],
        [12, 12, 0],
        [10, 12, 0],
      ],
      [[0, 1, 2, 3]],
      "External floor",
    );
    const points = grid(-1, 1, 21);
    const focus = {
      droneId: "drone-1",
      volume: {
        kind: "obb" as const,
        center: [0, 0, 0] as Vec3,
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ] as [Vec3, Vec3, Vec3],
        halfExtents: [1.1, 1.1, 0.1] as Vec3,
      },
      objectIds: [targetObject.id],
    };

    const result = evaluateFit(
      {
        ...sample(points),
        outsideFocusPoints: 50,
      },
      engine.snapshot(),
      { tolerance: 0.15 },
      focus,
    ).result;

    expect(result.accepted).toBe(true);
    expect(result.focus).toEqual(focus);
    expect(result.entities.map(({ id }) => id)).toEqual([target.id]);
    expect(result.sampling.outsideFocusPoints).toBe(50);
    expect(result.warnings).toContainEqual(
      expect.stringContaining("focused local fit"),
    );
    expect(result.warnings).toContainEqual(
      expect.stringContaining("geometry outside that scope was not evaluated"),
    );
    expect(result.warnings.join(" ")).not.toContain("run a global fit");
    expect(result.warnings).toContainEqual(
      expect.stringContaining("were not classified as noise"),
    );
  });

  it("uses a fixed engineering default instead of inflating tolerance from sparse samples", () => {
    const engine = new CadgroundEngine();
    engine.addMesh(
      [
        [-1, -1, 0.08],
        [1, -1, 0.08],
        [1, 1, 0.08],
        [-1, 1, 0.08],
      ],
      [[0, 1, 2, 3]],
    );

    const result = evaluateFit(
      sample(grid(-1, 1, 11)),
      engine.snapshot(),
    ).result;

    expect(result.tolerance).toBe(0.03);
    expect(result.toleranceSource).toBe("default");
    expect(result.accepted).toBe(false);
    expect(result.cloudToCad.coverage).toBe(0);
    expect(result.scales.map(({ label }) => label)).toEqual([
      "fine",
      "target",
      "coarse",
    ]);
  });

  it("rejects a loose enclosing box instead of treating containment as fit", () => {
    const engine = new CadgroundEngine();
    engine.addShape("box", {
      position: [0, 0, 0],
      parameters: { size: [2.2, 2.2, 2.2] },
    });

    const result = evaluateFit(
      sample(boxSurface(1, 15)),
      engine.snapshot(),
    ).result;

    expect(result.accepted).toBe(false);
    expect(result.cloudToCad.coverage).toBe(0);
    expect(result.cadToCloud.coverage).toBeLessThan(0.95);
    expect(result.reasons.join(" ")).toContain("coverage");
  });

  it("lets sparse missing regions fail even when dense points dominate aggregate coverage", () => {
    const engine = new CadgroundEngine();
    engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
      "Dense supported plane",
    );
    const denseSupported = grid(-1, 1, 101);
    const sparseMissing = grid(4, 5, 9);

    const result = evaluateFit(
      sample([...denseSupported, ...sparseMissing]),
      engine.snapshot(),
      { tolerance: 0.03 },
    ).result;

    expect(result.cloudToCad.coverage).toBeGreaterThan(0.98);
    expect(result.spatial.cloudToCad.coverage).toBeLessThan(0.9);
    expect(result.accepted).toBe(false);
    expect(result.reasons).toContainEqual(
      expect.stringContaining("spatial coverage"),
    );
  });

  it("keeps fit results invariant when cloud point order changes", () => {
    const engine = new CadgroundEngine();
    engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
    );
    const points = [...grid(-1, 1, 31), ...grid(3, 3.5, 7)];

    const forward = evaluateFit(
      sample(points),
      engine.snapshot(),
      { tolerance: 0.03 },
    ).result;
    const reversed = evaluateFit(
      sample([...points].reverse()),
      engine.snapshot(),
      { tolerance: 0.03 },
    ).result;

    expect(reversed.cloudToCad).toEqual(forward.cloudToCad);
    expect(reversed.spatial).toEqual(forward.spatial);
    expect(reversed.accepted).toBe(forward.accepted);
  });

  it("uses a denser support cloud for CAD-to-cloud verification", () => {
    const engine = new CadgroundEngine();
    engine.addMesh(
      [
        [-1, -1, 0],
        [1, -1, 0],
        [1, 1, 0],
        [-1, 1, 0],
      ],
      [[0, 1, 2, 3]],
    );
    const evaluationPoints = grid(-1, 1, 11);
    const supportPoints = grid(-1, 1, 101);

    const result = evaluateFit(
      {
        ...sample(evaluationPoints),
        supportPoints,
      },
      engine.snapshot(),
      { tolerance: 0.03 },
    ).result;

    expect(result.accepted).toBe(true);
    expect(result.cadToCloud.coverage).toBeGreaterThanOrEqual(0.95);
    expect(result.sampling.supportCloudPoints).toBe(supportPoints.length);
  });

  it("measures points inside analytic solids to their boundary", () => {
    const engine = new CadgroundEngine();
    engine.addShape("cylinder", {
      position: [0, 0, 0],
      parameters: { radius: 1, height: 10 },
    });

    const analysis = evaluateFit(
      sample([[0, 0, 0]]),
      engine.snapshot(),
      { tolerance: 0.03 },
    );

    expect(analysis.cloudResiduals).toEqual([1]);
    expect(analysis.result.cloudToCad.coverage).toBe(0);
  });
});
