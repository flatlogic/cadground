import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Points,
  PointsMaterial,
  Vector3,
} from "three";
import { describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import {
  CadgroundViewer,
  overviewCameraTranslation,
  trianglePlaneIntersectionSegment,
  turnedOverviewCameraDirection,
} from "./CadgroundViewer";

const expectVector = (actual: Vector3, expected: [number, number, number]): void => {
  expected.forEach((value, index) => {
    expect(actual.getComponent(index)).toBeCloseTo(value);
  });
};

describe("overviewCameraTranslation", () => {
  const up = new Vector3(0, 0, 1);
  const right = new Vector3(1, 0, 0);

  it("flies forward along the full camera direction and strafes sideways", () => {
    expectVector(
      overviewCameraTranslation(
        new Set(["w"]),
        new Vector3(0, Math.SQRT1_2, -Math.SQRT1_2),
        right,
        up,
        4,
      ),
      [0, 2 * Math.SQRT2, -2 * Math.SQRT2],
    );
    expectVector(
      overviewCameraTranslation(
        new Set(["d"]),
        new Vector3(0, 2, -1),
        right,
        up,
        4,
      ),
      [4, 0, 0],
    );
  });

  it("normalizes diagonal movement", () => {
    const movement = overviewCameraTranslation(
      new Set(["w", "d"]),
      new Vector3(0, 1, 0),
      right,
      up,
      5,
    );

    expect(movement.length()).toBeCloseTo(5);
    expect(movement.x).toBeGreaterThan(0);
    expect(movement.y).toBeGreaterThan(0);
  });

  it("moves vertically when the camera points vertically", () => {
    expectVector(
      overviewCameraTranslation(
        new Set(["w"]),
        new Vector3(0, 0, -1),
        right,
        up,
        3,
      ),
      [0, 0, -3],
    );
    expectVector(
      overviewCameraTranslation(
        new Set(["w"]),
        new Vector3(0, 0, 1),
        right,
        up,
        3,
      ),
      [0, 0, 3],
    );
  });

  it("moves up with Space and down with Control", () => {
    expectVector(
      overviewCameraTranslation(
        new Set(["up"]),
        new Vector3(0, 1, 0),
        right,
        up,
        3,
      ),
      [0, 0, 3],
    );
    expectVector(
      overviewCameraTranslation(
        new Set(["down"]),
        new Vector3(0, 1, 0),
        right,
        up,
        3,
      ),
      [0, 0, -3],
    );
  });

  it("cancels opposing keys", () => {
    const movement = overviewCameraTranslation(
      new Set(["w", "s", "a", "d", "up", "down"]),
      new Vector3(0, 1, 0),
      right,
      up,
      10,
    );

    expect(movement.length()).toBe(0);
  });
});

describe("turnedOverviewCameraDirection", () => {
  const up = new Vector3(0, 0, 1);
  const right = new Vector3(1, 0, 0);

  it("turns right in place and makes W follow the new heading", () => {
    const direction = turnedOverviewCameraDirection(
      new Vector3(0, 1, 0),
      right,
      up,
      -Math.PI / 2,
      0,
    );
    expectVector(direction, [1, 0, 0]);

    const movement = overviewCameraTranslation(
      new Set(["w"]),
      direction,
      right.clone().applyAxisAngle(up, -Math.PI / 2),
      up,
      3,
    );
    expectVector(movement, [3, 0, 0]);
  });

  it("looks vertically without rolling and clamps before straight up", () => {
    const upward = turnedOverviewCameraDirection(
      new Vector3(0, 1, 0),
      right,
      up,
      0,
      Math.PI / 4,
    );
    expectVector(upward, [0, Math.SQRT1_2, Math.SQRT1_2]);

    const clamped = turnedOverviewCameraDirection(
      new Vector3(0, 1, 0),
      right,
      up,
      0,
      Math.PI,
    );
    expect(clamped.z).toBeGreaterThan(0.99);
    expect(clamped.z).toBeLessThan(1);
  });
});

describe("trianglePlaneIntersectionSegment", () => {
  const planeOrigin = new Vector3(0, 0, 0);
  const planeNormal = new Vector3(0, 0, 1);

  it("returns the contour segment where a triangle crosses the plane", () => {
    const segment = trianglePlaneIntersectionSegment(
      [
        new Vector3(-1, 0, -1),
        new Vector3(1, 0, 1),
        new Vector3(-1, 2, 1),
      ],
      planeOrigin,
      planeNormal,
    );

    expect(segment).toBeDefined();
    expectVector(segment![0], [0, 0, 0]);
    expectVector(segment![1], [-1, 1, 0]);
  });

  it("uses an edge that lies on the plane and skips coplanar faces", () => {
    const edge = trianglePlaneIntersectionSegment(
      [
        new Vector3(-1, 0, 0),
        new Vector3(1, 0, 0),
        new Vector3(0, 1, 1),
      ],
      planeOrigin,
      planeNormal,
    );
    expect(edge).toBeDefined();
    expectVector(edge![0], [-1, 0, 0]);
    expectVector(edge![1], [1, 0, 0]);

    expect(
      trianglePlaneIntersectionSegment(
        [
          new Vector3(0, 0, 0),
          new Vector3(1, 0, 0),
          new Vector3(0, 1, 0),
        ],
        planeOrigin,
        planeNormal,
      ),
    ).toBeUndefined();
  });
});

describe("scene point-cloud replacement", () => {
  it("synchronizes the new cloud against the target scene snapshot", () => {
    const currentScene = new CadgroundEngine().snapshot();
    currentScene.selectedObjectId = "old-scene-object";
    const targetScene = new CadgroundEngine().snapshot();
    targetScene.selectedObjectId = "point-cloud";
    const syncPointCloudSelection = vi.fn();
    const syncSurfaceEvidence = vi.fn();
    const syncVisibility = vi.fn();
    const viewer = Object.create(
      CadgroundViewer.prototype,
    ) as CadgroundViewer;
    Object.assign(viewer, {
      latestSnapshot: currentScene,
      cloudGroup: new Group(),
      regionSelectionHighlight: new Group(),
      sourceDisplayMeshes: [],
      droneVisuals: new Map(),
      originVisual: new Group(),
      progressivePointClouds: new Map(),
      progressivePointCloudRanges: [],
      progressiveOriginalPointColors: new Map(),
      picturePointIds: new Map(),
      picturePointGeometry: new Map(),
      setDraftBoundingBox: vi.fn(),
      clearRegionBrushPreview: vi.fn(),
      clearRegionMembershipHighlight: vi.fn(),
      clearPointHighlights: vi.fn(),
      clearSurfaceEvidenceHighlight: vi.fn(),
      syncPointCloudSelection,
      syncSurfaceEvidence,
      syncVisibility,
    });
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute([0, 0, 0, 1, 1, 1], 3),
    );

    viewer.setPointCloud(geometry, targetScene);

    expect(syncPointCloudSelection).toHaveBeenCalledWith(targetScene);
    expect(syncSurfaceEvidence).toHaveBeenCalledWith(targetScene);
    expect(syncVisibility).toHaveBeenCalledWith(targetScene);
  });
});

describe("progressive point-cloud residency", () => {
  const point = (key: string, pointIdStart: number): Points => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute([0, 0, 0], 3),
    );
    const result = new Points(geometry, new PointsMaterial());
    result.userData.copcNodeKey = key;
    result.userData.pointIdStart = pointIdStart;
    result.userData.pointIdEnd = pointIdStart + 1;
    return result;
  };

  it("shows only the requested nodes and disposes evicted geometry", () => {
    const first = point("first", 0);
    const second = point("second", 1);
    const firstDispose = vi.spyOn(first.geometry, "dispose");
    const cloudGroup = new Group();
    cloudGroup.add(first, second);
    const ranges = [
      { start: 0, end: 1, point: first },
      { start: 1, end: 2, point: second },
    ];
    const originalColors = new Map([
      ["first", new Float32Array([1, 1, 1])],
      ["second", new Float32Array([1, 1, 1])],
    ]);
    const viewer = Object.create(
      CadgroundViewer.prototype,
    ) as CadgroundViewer;
    Object.assign(viewer, {
      cloudGroup,
      progressivePointClouds: new Map([
        ["first", first],
        ["second", second],
      ]),
      progressivePointCloudRanges: ranges,
      progressiveOriginalPointColors: originalColors,
    });

    viewer.setProgressivePointCloudVisibleKeys(new Set(["second"]));

    expect(first.visible).toBe(false);
    expect(second.visible).toBe(true);

    viewer.removeProgressivePointCloudBatch("first");

    expect(firstDispose).toHaveBeenCalledOnce();
    expect(cloudGroup.children).toEqual([second]);
    expect(ranges).toEqual([{ start: 1, end: 2, point: second }]);
    expect(originalColors.has("first")).toBe(false);
  });
});
