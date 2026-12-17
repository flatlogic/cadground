import { meshFaceTriangles } from "../geometry/meshFaceTriangles";
import { createRegionIdMesh, renderRegionIds } from "./regionIdPass";
import { DoubleSide, GreaterDepth, LessEqualDepth, ShaderMaterial } from "three";
import type { PointRegionMembership, RegionElementMembership, RegionSelection, ExactRegionSelection } from "../core/types";
import { regionElements, regionMembershipCounts, mergeRegionElements, regionMaskCount, regionElementKey, maskFromIds, meshTopologyKey, objectRegionElements, objectEffectiveVisibility, componentVisible, componentColor, regionVolumeExclusions, validateRegionMembership } from "../geometry/regionMembership";
import { sourceMeshInstances, geometryTriangles, sourceTopologyKey, sourceSelectionMasks, objectSourceSelectionMasks, sourceRemovedPoints, sourceRegionPoints, filterMeshFaces } from "../geometry/sourceGeometry";
import { createPointRegionMask, encodePointRegionMask, POINT_REGION_MASK_ENCODING, pointRegionMaskHas, pointIdsFromRegionMask, setPointRegionMaskPoint } from "../geometry/pointRegionMask";
import { regionHitKey, meshRegionHit, projectRegionTriangle, polygonIntersectsBrush, type RegionHit, type RegionBrushTargets, type RegionPickMesh } from "./regionPicking";
import { MathUtils } from "three";
import {
  AmbientLight,
  AxesHelper,
  Box3,
  BoxGeometry,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  EdgesGeometry,
  Float32BufferAttribute,
  GLSL3,
  GridHelper,
  Group,
  Frustum,
  Line,
  LineBasicMaterial,
  LineSegments,
  Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  MOUSE,
  NearestFilter,
  NoBlending,
  Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Plane,
  Points,
  PointsMaterial,
  Quaternion,
  RawShaderMaterial,
  Raycaster,
  RingGeometry,
  Scene,
  Sphere,
  SphereGeometry,
  Texture,
  TorusGeometry,
  Uint32BufferAttribute,
  Vector2,
  Vector3,
  WebGLRenderTarget,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { CadgroundEngine } from "../core/CadgroundEngine";
import type {
  CameraPictureOptions,
  CadgroundSnapshot,
  DroneSnapshot,
  DroneFocusState,
  FitEvaluationOptions,
  FitEvaluationResult,
  FitFocusScope,
  FocusBounds,
  PicturePointSample,
  PointHighlightEvent,
  MeshState,
  ObjectPickResult,
  OrthographicPictureOptions,
  PointRegionState,
  RegionBoundsImage,
  RegionBoundsObservation,
  RenderedCameraCapture,
  SceneObjectState,
  SceneObjectKind,
  ShapeState,
  SpatialVolume,
  SurfaceState,
  UserViewpoint,
  Vec2,
  Vec3,
  VisibleObjectObservation,
} from "../core/types";
import { POINT_HIGHLIGHT_DURATION_MS } from "../core/types";
import {
  planarBoundaryForSurface,
  triangulatePlanarSurface,
} from "../geometry/planarSurface";
import {
  evaluateFit,
  type FitAnalysis,
  type PointCloudSample,
} from "../fit/evaluateFit";
import { focusedObjectGeometrySignatures } from "../validation/objectGeometrySignature";
import {
  extractIndexedMesh,
  type IndexedMeshExtraction,
} from "../reconstruction/extractIndexedMesh";
import {
  encodeScenePointPly,
  encodeVisiblePointPly,
} from "../geometry/pointSnapshots";
import type {
  CopcPointBatch,
  CopcViewDetailRequest,
} from "../clouds/CopcPointCloudStream";
import {
  pointInsideSpatialVolume,
  spatialVolumeAxes,
  spatialVolumeBounds,
  spatialVolumeCenter,
  spatialVolumeCorners,
  spatialVolumeHalfExtents,
} from "../geometry/spatialVolume";
import {
  analyzeBoundaryCrossing,
  type IdentifiedPoint,
} from "../geometry/regionBoundsEvidence";
import { estimatePointSpacing } from "../fit/evaluateFit";
import { sourceMeshSupport } from "../fit/sourceMeshSupport";
import {
  droneVisualScale,
  pointHighlightStyle,
  pointPickThreshold,
  pointSizeForCloud,
  sceneHelperScale,
} from "./pointCloudDisplay";
import { nearestVisiblePointPixel } from "./nearestVisiblePointPixel";
import { tessellateBsplineSurface } from "../geometry/bsplineSurface";
import {
  countPointRegionMaskPoints,
  decodePointRegionMask,
  validatePointRegionMask,
} from "../geometry/pointRegionMask";

interface ViewerElements {
  mainCanvas: HTMLCanvasElement;
  mainViewport: HTMLElement;
  previewCanvas: HTMLCanvasElement;
  previewViewport: HTMLElement;
}

interface SelectableSceneObject {
  id: string;
  kind: SceneObjectKind;
  object: Object3D;
  bounds?: Box3;
}

interface DroneTransition {
  startedAt: number;
  fromPosition: Vector3;
  toPosition: Vector3;
  fromOrientation: Quaternion;
  toOrientation: Quaternion;
}

export interface PicturePointGeometryPayload {
  bytes: Uint8Array;
  pointCount: number;
  pointSize: number;
  sample: PicturePointSample[];
}

export interface ViewportPointPick {
  pointId: number;
  worldPoint: Vec3;
  distance: number;
}

export interface ViewportObjectPick {
  objectId: string;
  name: string;
  componentName?: string;
}

export interface PointRegionMaskSummary {
  volume: SpatialVolume;
  sourcePointCount: number;
  eligiblePointCount: number;
}

interface PicturePointIdSnapshot {
  width: number;
  height: number;
  pointIds: Uint32Array;
  visiblePointIds: Uint32Array;
  visiblePixels: Uint32Array;
}

interface ActivePointHighlight {
  point: Points;
  startedAt: number;
  durationMs: number;
  baseSize: number;
}

interface ResolvedPointCloudPoint {
  point: Points;
  localIndex: number;
  pointId: number;
  worldPoint: Vector3;
}

interface SurfaceEvidenceEntry {
  id: string;
  color: string;
  pointIds: number[];
}

interface ViewportPointIdBuffer {
  key: string;
  width: number;
  height: number;
  rgba: Uint8Array;
}

type PictureCamera = PerspectiveCamera | OrthographicCamera;

interface OrthographicFrame {
  normal: Vector3;
  right: Vector3;
  up: Vector3;
  viewCenter: Vector3;
  horizontalSpan: number;
  verticalSpan: number;
  depthRange: [number, number];
}

const DRONE_TRANSITION_MS = 600;
const DENSE_MESH_EDGE_FACE_LIMIT = 10_000;
const POINT_PICK_HIGHLIGHT_LAYER = 2;
const SURFACE_EVIDENCE_HIGHLIGHT_LAYER = 3;
const MAX_ACTIVE_POINT_HIGHLIGHTS = 256;
const SURFACE_EVIDENCE_POINT_SCALE = 1.8;
const REGION_POINT_SCALE = 1.9;
const CAMERA_MOVE_SPEED_SCALE = 0.2;
const CAMERA_MOVE_MIN_SPEED = 0.35;
const CAMERA_MOVE_MAX_SPEED = 100;
const CAMERA_MOVE_FAST_MULTIPLIER = 3;
const CAMERA_MOVE_MAX_FRAME_SECONDS = 0.05;
const CAMERA_LOOK_RADIANS_PER_PIXEL = 0.003;
const CAMERA_LOOK_DRAG_THRESHOLD_PIXELS = 5;
const CAMERA_LOOK_MAX_PITCH = Math.PI / 2 - Math.PI / 180;
const PICTURE_WIDTH = 1280;
const PICTURE_HEIGHT = 720;
const ORTHOGRAPHIC_FRAME_PADDING = 1.1;
const ORTHOGRAPHIC_POINT_SIZE_PIXELS = 2;
const SECTION_INTERSECTION_EPSILON = 1e-7;
const TRIANGLE_EDGES = [
  [0, 1],
  [1, 2],
  [2, 0],
] as const;

const CAMERA_MOVE_KEYS = {
  KeyW: "w",
  KeyA: "a",
  KeyS: "s",
  KeyD: "d",
  Space: "up",
  ControlLeft: "down",
  ControlRight: "down",
} as const;

type CameraMoveKey = (typeof CAMERA_MOVE_KEYS)[keyof typeof CAMERA_MOVE_KEYS];
export type OverviewNavigationMode = "orbit" | "walk";

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(Math.max(value, minimum), maximum);

const easeInOutCubic = (progress: number): number =>
  progress < 0.5
    ? 4 * progress ** 3
    : 1 - ((-2 * progress + 2) ** 3) / 2;

export const overviewCameraTranslation = (
  keys: ReadonlySet<string>,
  viewDirection: Vector3,
  cameraRight: Vector3,
  worldUp: Vector3,
  distance: number,
): Vector3 => {
  const forwardInput = Number(keys.has("w")) - Number(keys.has("s"));
  const rightInput = Number(keys.has("d")) - Number(keys.has("a"));
  const verticalInput = Number(keys.has("up")) - Number(keys.has("down"));
  if (forwardInput === 0 && rightInput === 0 && verticalInput === 0) {
    return new Vector3();
  }

  if (viewDirection.lengthSq() < 1e-8) {
    throw new Error("Camera view direction cannot be zero.");
  }
  if (cameraRight.lengthSq() < 1e-8) {
    throw new Error("Camera right direction cannot be zero.");
  }
  if (worldUp.lengthSq() < 1e-8) {
    throw new Error("Camera world-up direction cannot be zero.");
  }

  const translation = viewDirection
    .clone()
    .normalize()
    .multiplyScalar(forwardInput)
    .addScaledVector(cameraRight.clone().normalize(), rightInput)
    .addScaledVector(worldUp.clone().normalize(), verticalInput);
  if (translation.lengthSq() === 0) {
    return translation;
  }
  return translation.normalize().multiplyScalar(distance);
};

export const turnedOverviewCameraDirection = (
  viewDirection: Vector3,
  cameraRight: Vector3,
  worldUp: Vector3,
  yawRadians: number,
  pitchRadians: number,
): Vector3 => {
  if (viewDirection.lengthSq() < 1e-8) {
    throw new Error("Camera view direction cannot be zero.");
  }
  if (cameraRight.lengthSq() < 1e-8) {
    throw new Error("Camera right direction cannot be zero.");
  }
  if (worldUp.lengthSq() < 1e-8) {
    throw new Error("Camera world-up direction cannot be zero.");
  }

  const up = worldUp.clone().normalize();
  const direction = viewDirection
    .clone()
    .normalize()
    .applyAxisAngle(up, yawRadians);
  const right = cameraRight
    .clone()
    .addScaledVector(up, -cameraRight.dot(up));
  if (right.lengthSq() < 1e-8) {
    throw new Error("Camera right direction must not be parallel to world up.");
  }
  right.normalize().applyAxisAngle(up, yawRadians);

  const currentPitch = Math.asin(clamp(direction.dot(up), -1, 1));
  const nextPitch = clamp(
    currentPitch + pitchRadians,
    -CAMERA_LOOK_MAX_PITCH,
    CAMERA_LOOK_MAX_PITCH,
  );
  return direction
    .applyAxisAngle(right, nextPitch - currentPitch)
    .normalize();
};

export const trianglePlaneIntersectionSegment = (
  triangle: readonly [Vector3, Vector3, Vector3],
  planeOrigin: Vector3,
  planeNormal: Vector3,
): [Vector3, Vector3] | undefined => {
  const depths = triangle.map(
    (point) =>
      (point.x - planeOrigin.x) * planeNormal.x +
      (point.y - planeOrigin.y) * planeNormal.y +
      (point.z - planeOrigin.z) * planeNormal.z,
  );
  if (
    depths.every(
      (depth) => Math.abs(depth) <= SECTION_INTERSECTION_EPSILON,
    )
  ) {
    return undefined;
  }

  const intersections: Vector3[] = [];
  const addIntersection = (point: Vector3): void => {
    if (
      intersections.some(
        (candidate) =>
          candidate.distanceToSquared(point) <=
          SECTION_INTERSECTION_EPSILON ** 2,
      )
    ) {
      return;
    }
    intersections.push(point.clone());
  };
  for (const [startIndex, endIndex] of TRIANGLE_EDGES) {
    const start = triangle[startIndex];
    const end = triangle[endIndex];
    const startDepth = depths[startIndex]!;
    const endDepth = depths[endIndex]!;
    const startOnPlane =
      Math.abs(startDepth) <= SECTION_INTERSECTION_EPSILON;
    const endOnPlane =
      Math.abs(endDepth) <= SECTION_INTERSECTION_EPSILON;
    if (startOnPlane) {
      addIntersection(start);
    }
    if (endOnPlane) {
      addIntersection(end);
    }
    if (!startOnPlane && !endOnPlane && startDepth * endDepth < 0) {
      addIntersection(
        start
          .clone()
          .lerp(end, startDepth / (startDepth - endDepth)),
      );
    }
  }
  if (intersections.length < 2) {
    return undefined;
  }

  let first = intersections[0]!;
  let second = intersections[1]!;
  let longest = first.distanceToSquared(second);
  for (let left = 0; left < intersections.length - 1; left += 1) {
    for (let right = left + 1; right < intersections.length; right += 1) {
      const distance = intersections[left]!.distanceToSquared(
        intersections[right]!,
      );
      if (distance > longest) {
        first = intersections[left]!;
        second = intersections[right]!;
        longest = distance;
      }
    }
  }
  if (longest <= SECTION_INTERSECTION_EPSILON ** 2) {
    return undefined;
  }
  return [first, second];
};

interface CameraLookDrag {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  active: boolean;
}

const disposeObject = (object: Object3D): void => {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  object.traverse((child) => {
    if (
      child instanceof Mesh ||
      child instanceof LineSegments ||
      child instanceof Line ||
      child instanceof Points
    ) {
      geometries.add(child.geometry);
      const childMaterials = Array.isArray(child.material)
        ? child.material
        : [child.material];
      for (const material of childMaterials) {
        materials.add(material);
        for (const value of Object.values(material)) {
          if (value instanceof Texture) {
            textures.add(value);
          }
        }
      }
    }
  });
  for (const geometry of geometries) {
    geometry.dispose();
  }
  for (const texture of textures) {
    texture.dispose();
  }
  for (const material of materials) {
    material.dispose();
  }
};

export class CadgroundViewer {
  private readonly engine: CadgroundEngine;
  private readonly elements: ViewerElements;
  private readonly scene = new Scene();
  private readonly mainRenderer: WebGLRenderer;
  private readonly previewRenderer: WebGLRenderer;
  private readonly captureRenderer: WebGLRenderer;
  private readonly mainCamera = new PerspectiveCamera(48, 1, 0.02, 10_000);
  private readonly droneCamera = new PerspectiveCamera(55, 16 / 9, 0.02, 10_000);
  private readonly controls: OrbitControls;
  private readonly cadGroup = new Group();
  private readonly cloudGroup = new Group();
  private readonly sourceMeshGroup = new Group();
  private sourceAnalysisGeometry?: BufferGeometry;
  private sourceVisibilityKey = "";
  private hiddenSourcePoints?: Uint8Array;
  private readonly regionSelectionHighlight = new Group();
  private regionDraftMembership?: PointRegionMembership;
  private regionIdBuffer?: { key: string; rgba: Uint8Array; hits: RegionHit[] };
  private sourceDisplayMeshes: Mesh[] = [];
  private readonly draftGroup = new Group();
  private readonly originVisual = new Group();
  private environmentGrid?: GridHelper;
  private readonly droneVisuals = new Map<string, Group>();
  private readonly focusVisuals = new Map<string, Group>();
  private readonly resizeObserver: ResizeObserver;

  private pointCloud?: Points;
  private readonly progressivePointClouds = new Map<string, Points>();
  private progressivePointCloudVisibleKeys?: ReadonlySet<string>;
  private readonly progressivePointCloudRanges: Array<{
    start: number;
    end: number;
    point: Points;
  }> = [];
  private pointCloudMaterial?: PointsMaterial;
  private pointCloudSourcePointCount = 0;
  private pointCloudBounds?: Box3;
  private pointCloudViewDetailHandler?: (
    request: CopcViewDetailRequest,
    signal?: AbortSignal,
  ) => Promise<void>;
  private lastPointCloudViewDetailKey = "";
  private pointCloudViewDetailAbortController?: AbortController;
  private sourceMesh?: Group;
  private fitSourceMesh?: {
    source: Object3D;
    scope: string;
    index: ReturnType<typeof sourceMeshSupport>;
  };
  private readonly pointHighlights = new Map<
    number,
    ActivePointHighlight
  >();
  private surfaceEvidenceHighlight?: Points;
  private surfaceEvidenceRenderKey = "";
  private surfaceEvidenceVisible = true;
  private regionMembershipHighlight?: Points;
  private regionMembershipRegionId?: string;
  private regionMembershipData?: string;
  private regionBrushPreview?: Points;
  private regionBrushPreviewPositions?: Float32Array;
  private regionBrushPreviewCapacity = 0;
  private regionBrushPreviewPointIds: number[] = [];
  private regionBrushPreviewIndices?: Map<number, number>;
  private regionBrushInteractionActive = false;
  private viewportPointIdBuffer?: ViewportPointIdBuffer;
  private pointCloudBaseSize = 1;
  private originalPointColors?: Float32Array;
  private readonly progressiveOriginalPointColors = new Map<
    string,
    Float32Array
  >();
  private readonly picturePointIds = new Map<
    string,
    PicturePointIdSnapshot
  >();
  private readonly picturePointGeometry = new Map<
    string,
    PicturePointGeometryPayload
  >();
  private lastFitAnalysis?: FitAnalysis;
  private pendingFitEvaluation?: string;
  private pointColorMode = "";
  private cadRenderKey = "";
  private latestSnapshot: CadgroundSnapshot;
  private selectedDroneId = "drone-1";
  private droneHelperScale = 1;
  private mainAspect = 1;
  private previewAspect = 16 / 9;
  private droneTransition?: DroneTransition;
  private hasSyncedDrone = false;
  private readonly cameraMoveKeys = new Set<CameraMoveKey>();
  private cameraMoveFast = false;
  private cameraLookDrag?: CameraLookDrag;
  private navigationMode: OverviewNavigationMode = "walk";
  private lastAnimationTime = performance.now();
  private animationFrame = 0;

  constructor(elements: ViewerElements, engine: CadgroundEngine) {
    this.elements = elements;
    this.engine = engine;
    this.latestSnapshot = engine.snapshot();

    Object3D.DEFAULT_UP.set(0, 0, 1);
    this.scene.background = new Color(getComputedStyle(elements.mainCanvas).getPropertyValue("--cg-viewport").trim());

    this.mainRenderer = this.createRenderer(elements.mainCanvas);
    this.previewRenderer = this.createRenderer(elements.previewCanvas);
    this.captureRenderer = this.createRenderer(document.createElement("canvas"), true);
    this.captureRenderer.setPixelRatio(1);

    this.mainCamera.up.set(0, 0, 1);
    this.mainCamera.position.set(9, -11, 7);
    this.mainCamera.layers.enable(1);
    this.mainCamera.layers.enable(POINT_PICK_HIGHLIGHT_LAYER);
    this.mainCamera.layers.enable(SURFACE_EVIDENCE_HIGHLIGHT_LAYER);

    this.controls = new OrbitControls(
      this.mainCamera,
      this.mainRenderer.domElement,
    );
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.target.set(0, 0, 2);
    this.controls.minDistance = 0.25;
    this.controls.maxDistance = 5_000;
    this.controls.mouseButtons.LEFT = null;
    // Run before OrbitControls so the first gesture can leave drone-follow mode.
    elements.mainCanvas.addEventListener(
      "pointerdown",
      this.handleNavigationPointerDown,
      true,
    );
    elements.mainCanvas.addEventListener(
      "wheel",
      this.handleNavigationWheel,
      { capture: true, passive: true },
    );
    elements.mainCanvas.tabIndex = 0;
    elements.mainCanvas.addEventListener("pointerdown", this.focusMainCanvas);
    elements.mainCanvas.addEventListener(
      "pointerdown",
      this.handleCameraLookPointerDown,
    );
    elements.mainCanvas.addEventListener(
      "pointermove",
      this.handleCameraLookPointerMove,
    );
    elements.mainCanvas.addEventListener(
      "pointerup",
      this.finishCameraLookDrag,
    );
    elements.mainCanvas.addEventListener(
      "pointercancel",
      this.finishCameraLookDrag,
    );
    elements.mainCanvas.addEventListener("keydown", this.handleCameraKeyDown);
    elements.mainCanvas.addEventListener("keyup", this.handleCameraKeyUp);
    elements.mainCanvas.addEventListener("blur", this.clearCameraMoveKeys);

    this.droneCamera.up.set(0, 0, 1);
    this.droneCamera.layers.set(0);

    this.addEnvironment();
    this.scene.add(
      this.sourceMeshGroup,
      this.cloudGroup,
      this.cadGroup,
      this.draftGroup,
      this.regionSelectionHighlight,
    );

    this.engine.subscribe((snapshot) => {
      this.latestSnapshot = snapshot;
      this.syncDrone(snapshot);
      this.syncVisibility(snapshot);
      this.syncCad(
        snapshot.shapes,
        snapshot.surfaces,
        snapshot.meshes,
        snapshot.objects,
        snapshot.regions,
      );
      this.syncPointCloudSelection();
      this.syncSurfaceEvidence(snapshot);
      this.syncPointRegionMembership(snapshot);
      this.syncFitHeatmap(snapshot);
    });
    this.engine.setCameraCaptureHandler((droneId, options) =>
      this.capture(options, droneId),
    );

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(elements.mainViewport);
    this.resizeObserver.observe(elements.previewViewport);
    this.resize();
    this.animate(performance.now());
  }

  clearPointCloud(): void {
    this.setDraftBoundingBox();
    this.sourceAnalysisGeometry?.dispose();
    this.sourceAnalysisGeometry = undefined;
    this.sourceVisibilityKey = "";
    this.hiddenSourcePoints = undefined;
    this.regionIdBuffer = undefined;
    this.regionDraftMembership = undefined;
    this.drawRegionHighlight();
    this.clearRegionBrushPreview();
    this.clearRegionMembershipHighlight();
    this.viewportPointIdBuffer = undefined;
    this.clearPointHighlights();
    this.clearSurfaceEvidenceHighlight();
    this.surfaceEvidenceRenderKey = "";
    this.picturePointIds.clear();
    this.picturePointGeometry.clear();
    if (this.pointCloud) {
      this.cloudGroup.remove(this.pointCloud);
      this.pointCloud.geometry.dispose();
    }
    for (const point of this.progressivePointClouds.values()) {
      this.cloudGroup.remove(point);
      point.geometry.dispose();
    }
    this.pointCloudMaterial?.dispose();
    this.pointCloud = undefined;
    this.pointCloudMaterial = undefined;
    this.progressivePointClouds.clear();
    this.progressivePointCloudVisibleKeys = undefined;
    this.progressivePointCloudRanges.length = 0;
    this.progressiveOriginalPointColors.clear();
    this.pointCloudSourcePointCount = 0;
    this.pointCloudBounds = undefined;
    this.originalPointColors = undefined;
    this.lastPointCloudViewDetailKey = "";
    this.pointCloudViewDetailAbortController?.abort();
    this.pointCloudViewDetailAbortController = undefined;
  }

  private configurePointCloudDisplay(
    bounds: Box3,
    pointCount: number,
    vertexColors: boolean,
  ): void {
    const sphere = bounds.getBoundingSphere(new Sphere());
    const radius = sphere.radius || 2;
    const pointSize = pointSizeForCloud(radius, pointCount);
    const boundsSize = bounds.getSize(new Vector3());
    const longestSceneDimension = Math.max(
      boundsSize.x,
      boundsSize.y,
      boundsSize.z,
    );
    this.droneHelperScale = droneVisualScale(longestSceneDimension);
    for (const visual of this.droneVisuals.values()) {
      visual.scale.setScalar(this.droneHelperScale);
    }
    this.originVisual.scale.setScalar(sceneHelperScale(radius));
    this.pointCloudBaseSize = pointSize;
    this.pointCloudMaterial = new PointsMaterial({
      color: vertexColors ? 0xffffff : 0x176584,
      size: pointSize,
      sizeAttenuation: true,
      transparent: true,
      opacity: pointCount < 1_000 ? 1 : 0.94,
      vertexColors,
    });
    this.pointCloudBounds = bounds.clone();
    this.pointCloudSourcePointCount = pointCount;
    this.lastFitAnalysis = undefined;
    this.pendingFitEvaluation = undefined;
    this.pointColorMode = "";
    this.cadRenderKey = "";
  }

  private ensureStablePointIds(geometry: BufferGeometry): void {
    if (geometry.hasAttribute("point_id")) {
      return;
    }
    const pointCount = geometry.getAttribute("position")?.count ?? 0;
    const pointIds = new Uint32Array(pointCount);
    for (let index = 0; index < pointCount; index += 1) {
      pointIds[index] = index;
    }
    geometry.setAttribute(
      "point_id",
      new Uint32BufferAttribute(pointIds, 1),
    );
  }

  private pointCloudObjects(): Points[] {
    if (this.pointCloud) {
      return [this.pointCloud];
    }
    return [...this.progressivePointClouds.values()];
  }

  private hasPointCloud(): boolean {
    return this.pointCloud !== undefined || this.progressivePointClouds.size > 0;
  }

  private residentPointCount(): number {
    return this.pointCloudObjects().reduce(
      (total, point) =>
        total + (point.geometry.getAttribute("position")?.count ?? 0),
      0,
    );
  }

  private pointIdAt(point: Points, localIndex: number): number {
    const pointIds = point.geometry.getAttribute("point_id");
    return pointIds ? pointIds.getX(localIndex) : localIndex;
  }

  private resolvePointCloudPoint(
    pointId: number,
  ): ResolvedPointCloudPoint | undefined {
    if (!Number.isInteger(pointId) || pointId < 0) {
      return undefined;
    }
    if (this.pointCloud) {
      const positions = this.pointCloud.geometry.getAttribute("position");
      if (!positions || pointId >= positions.count) {
        return undefined;
      }
      this.pointCloud.updateMatrixWorld(true);
      return {
        point: this.pointCloud,
        localIndex: pointId,
        pointId,
        worldPoint: new Vector3()
          .fromBufferAttribute(positions, pointId)
          .applyMatrix4(this.pointCloud.matrixWorld),
      };
    }
    let low = 0;
    let high = this.progressivePointCloudRanges.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const range = this.progressivePointCloudRanges[middle]!;
      if (pointId < range.start) {
        high = middle - 1;
        continue;
      }
      if (pointId >= range.end) {
        low = middle + 1;
        continue;
      }
      const localIndex = pointId - range.start;
      const positions = range.point.geometry.getAttribute("position");
      if (!positions || localIndex >= positions.count) {
        throw new Error(
          `COPC point range ${range.start}-${range.end} is inconsistent with its geometry.`,
        );
      }
      range.point.updateMatrixWorld(true);
      return {
        point: range.point,
        localIndex,
        pointId,
        worldPoint: new Vector3()
          .fromBufferAttribute(positions, localIndex)
          .applyMatrix4(range.point.matrixWorld),
      };
    }
    return undefined;
  }

  private forEachResidentPoint(
    visit: (
      pointId: number,
      worldPoint: Vector3,
      point: Points,
      localIndex: number,
    ) => void,
  ): void {
    const worldPoint = new Vector3();
    for (const point of this.pointCloudObjects()) {
      const positions = point.geometry.getAttribute("position");
      if (!positions) {
        continue;
      }
      point.updateMatrixWorld(true);
      for (let localIndex = 0; localIndex < positions.count; localIndex += 1) {
        worldPoint
          .fromBufferAttribute(positions, localIndex)
          .applyMatrix4(point.matrixWorld);
        visit(
          this.pointIdAt(point, localIndex),
          worldPoint,
          point,
          localIndex,
        );
      }
    }
  }

  setPointCloudViewDetailHandler(
    handler?: (
      request: CopcViewDetailRequest,
      signal?: AbortSignal,
    ) => Promise<void>,
  ): void {
    this.pointCloudViewDetailAbortController?.abort();
    this.pointCloudViewDetailAbortController = undefined;
    this.pointCloudViewDetailHandler = handler;
    this.lastPointCloudViewDetailKey = "";
  }

  private pictureSize(options: {
    width?: number;
    height?: number;
  }): { width: number; height: number } {
    const width = options.width ?? PICTURE_WIDTH;
    const height = options.height ?? PICTURE_HEIGHT;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1
    ) {
      throw new Error("Picture width and height must be positive integers.");
    }
    const maximum = this.captureRenderer.capabilities.maxTextureSize;
    if (width > maximum || height > maximum) {
      throw new Error(
        `This GPU supports pictures up to ${maximum}×${maximum}; requested ${width}×${height}.`,
      );
    }
    return { width, height };
  }

  private pointCloudViewDetailRequest(
    camera: PictureCamera,
    viewportHeight: number,
    verticalSpan?: number,
  ): CopcViewDetailRequest {
    camera.updateMatrixWorld(true);
    const aspect = camera instanceof PerspectiveCamera
      ? camera.aspect
      : Math.abs(
          (camera.right - camera.left) /
          (camera.top - camera.bottom),
        );
    const viewProjectionMatrix = new Matrix4().multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    return {
      cameraPosition: camera.position.toArray() as Vec3,
      viewProjectionMatrix: Array.from(viewProjectionMatrix.elements),
      viewportWidth: Math.max(
        1,
        Math.round(viewportHeight * aspect),
      ),
      viewportHeight,
      ...(camera instanceof PerspectiveCamera
        ? { verticalFieldOfViewDegrees: camera.fov }
        : { verticalSpan }),
    };
  }

  private pointCloudViewDetailKey(request: CopcViewDetailRequest): string {
    const rounded = (value: number): number => Math.round(value * 10_000) / 10_000;
    return JSON.stringify({
      cameraPosition: request.cameraPosition.map(rounded),
      viewProjectionMatrix: request.viewProjectionMatrix.map(rounded),
      viewportWidth: request.viewportWidth,
      viewportHeight: request.viewportHeight,
      verticalFieldOfViewDegrees: request.verticalFieldOfViewDegrees,
      verticalSpan: request.verticalSpan,
    });
  }

  private requestInteractivePointCloudDetail(
    camera: PictureCamera,
    viewportHeight: number,
    verticalSpan?: number,
  ): void {
    if (!this.pointCloudViewDetailHandler) {
      return;
    }
    const request = this.pointCloudViewDetailRequest(
      camera,
      viewportHeight,
      verticalSpan,
    );
    const key = this.pointCloudViewDetailKey(request);
    if (key === this.lastPointCloudViewDetailKey) {
      return;
    }
    this.lastPointCloudViewDetailKey = key;
    this.pointCloudViewDetailAbortController?.abort();
    const controller = new AbortController();
    this.pointCloudViewDetailAbortController = controller;
    void this.pointCloudViewDetailHandler(request, controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        console.error("CADground view refinement failed.", error);
      })
      .finally(() => {
        if (this.pointCloudViewDetailAbortController === controller) {
          this.pointCloudViewDetailAbortController = undefined;
        }
      });
  }

  private async waitForPointCloudViewDetail(
    camera: PictureCamera,
    viewportHeight: number,
    wait: boolean,
    verticalSpan?: number,
  ): Promise<void> {
    if (!wait || !this.pointCloudViewDetailHandler) {
      return;
    }
    try {
      await this.pointCloudViewDetailHandler(
        this.pointCloudViewDetailRequest(camera, viewportHeight, verticalSpan),
      );
    } finally {
      this.lastPointCloudViewDetailKey = "";
    }
  }

  beginProgressivePointCloud(
    sourcePointCount: number,
    bounds: Box3,
    sceneSnapshot = this.latestSnapshot,
  ): void {
    if (!Number.isInteger(sourcePointCount) || sourcePointCount < 1) {
      throw new Error("A progressive point cloud needs a positive source count.");
    }
    this.clearPointCloud();
    this.configurePointCloudDisplay(bounds, sourcePointCount, true);
    this.syncPointCloudSelection(sceneSnapshot);
    this.syncVisibility(sceneSnapshot);
  }

  setProgressivePointCloudVisibleKeys(keys: ReadonlySet<string>): void {
    this.progressivePointCloudVisibleKeys = new Set(keys);
    for (const [key, point] of this.progressivePointClouds) {
      point.visible = keys.has(key);
    }
    this.viewportPointIdBuffer = undefined;
  }

  addProgressivePointCloudBatch(
    batch: CopcPointBatch,
    sceneSnapshot = this.latestSnapshot,
  ): void {
    if (!this.pointCloudMaterial || !this.pointCloudBounds) {
      throw new Error("Begin the progressive point cloud before adding data.");
    }
    if (this.progressivePointClouds.has(batch.key)) {
      throw new Error(`COPC node ${batch.key} was added twice.`);
    }
    const positions = batch.geometry.getAttribute("position");
    const pointIds = batch.geometry.getAttribute("point_id");
    if (
      !positions ||
      !pointIds ||
      pointIds.count !== positions.count ||
      batch.pointIdEnd - batch.pointIdStart !== positions.count
    ) {
      throw new Error(`COPC node ${batch.key} has inconsistent attributes.`);
    }
    const point = new Points(batch.geometry, this.pointCloudMaterial);
    point.name = "point-cloud";
    point.visible =
      this.progressivePointCloudVisibleKeys?.has(batch.key) ?? true;
    point.userData.copcNodeKey = batch.key;
    point.userData.pointIdStart = batch.pointIdStart;
    point.userData.pointIdEnd = batch.pointIdEnd;
    this.progressivePointClouds.set(batch.key, point);
    this.progressivePointCloudRanges.push({
      start: batch.pointIdStart,
      end: batch.pointIdEnd,
      point,
    });
    this.progressivePointCloudRanges.sort((left, right) => left.start - right.start);
    this.progressiveOriginalPointColors.set(
      batch.key,
      this.copyPointColors(batch.geometry),
    );
    this.cloudGroup.add(point);
    this.viewportPointIdBuffer = undefined;
    this.surfaceEvidenceRenderKey = "";
    this.pointColorMode = "";
    this.syncPointCloudSelection(sceneSnapshot);
    this.syncSurfaceEvidence(sceneSnapshot);
    this.syncPointRegionMembership(sceneSnapshot);
    this.syncFitHeatmap(sceneSnapshot);
    this.syncVisibility(sceneSnapshot);
  }

  removeProgressivePointCloudBatch(key: string): void {
    const point = this.progressivePointClouds.get(key);
    if (!point) {
      throw new Error(`Cannot evict unknown COPC node ${key}.`);
    }
    this.cloudGroup.remove(point);
    point.geometry.dispose();
    this.progressivePointClouds.delete(key);
    const rangeIndex = this.progressivePointCloudRanges.findIndex(
      ({ point: candidate }) => candidate === point,
    );
    if (rangeIndex < 0) {
      throw new Error(`COPC node ${key} is missing its point-ID range.`);
    }
    this.progressivePointCloudRanges.splice(rangeIndex, 1);
    this.progressiveOriginalPointColors.delete(key);
    this.viewportPointIdBuffer = undefined;
    this.surfaceEvidenceRenderKey = "";
  }

  setPointCloud(
    geometry: BufferGeometry,
    sceneSnapshot = this.latestSnapshot,
  ): void {
    this.clearPointCloud();

    if (!geometry.boundingSphere) {
      geometry.computeBoundingSphere();
    }
    if (!geometry.boundingBox) {
      geometry.computeBoundingBox();
    }
    const pointCount = geometry.getAttribute("position")?.count ?? 0;
    this.ensureStablePointIds(geometry);
    this.configurePointCloudDisplay(
      geometry.boundingBox ?? new Box3(),
      pointCount,
      geometry.hasAttribute("color"),
    );
    this.sourceAnalysisGeometry = geometry;
    this.sourceVisibilityKey = "";
    this.pointCloud = new Points(geometry.clone(), this.pointCloudMaterial!);
    this.pointCloud.name = "point-cloud";
    this.originalPointColors = geometry.hasAttribute("color")
      ? this.copyPointColors(geometry)
      : undefined;
    this.cloudGroup.add(this.pointCloud);
    this.syncPointCloudSelection(sceneSnapshot);
    this.syncSurfaceEvidence(sceneSnapshot);
    this.syncVisibility(sceneSnapshot);
  }

  setSourceMesh(sourceMesh?: Group, snapshot = this.latestSnapshot): void {
    this.fitSourceMesh = undefined;
    this.clearSourceDisplayMeshes();
    if (this.sourceMesh) {
      disposeObject(this.sourceMesh);
    }
    this.sourceMesh = sourceMesh;
    this.sourceVisibilityKey = "";
    this.syncVisibility(snapshot);
  }

  private clearSourceDisplayMeshes(): void {
    for (const mesh of this.sourceDisplayMeshes) {
      this.sourceMeshGroup.remove(mesh);
      mesh.geometry.dispose();
    }
    this.sourceDisplayMeshes = [];
  }

  private syncSourceVisibility(snapshot: CadgroundSnapshot): void {
    const key = JSON.stringify({ objects: snapshot.objects, regions: snapshot.regions });
    if (this.sourceVisibilityKey === key) {
      return;
    }
    this.sourceVisibilityKey = key;
    this.regionIdBuffer = undefined;
    this.viewportPointIdBuffer = undefined;
    const hidden = snapshot.objects.filter(object => !objectEffectiveVisibility(object, snapshot.objects));
    const geometry = this.sourceAnalysisGeometry;
    const masks = geometry ? objectSourceSelectionMasks(hidden, snapshot.regions, geometry) : undefined;
    this.hiddenSourcePoints = geometry && masks ? sourceRemovedPoints(geometry, masks) : undefined;
    if (this.pointCloud && geometry && this.hiddenSourcePoints) {
      const visible: number[] = [];
      for (let id = 0; id < geometry.getAttribute("position").count; id += 1) {
        if (!pointRegionMaskHas(this.hiddenSourcePoints, id)) {
          visible.push(id);
        }
      }
      this.pointCloud.geometry.setIndex(visible);
    }
    this.clearSourceDisplayMeshes();
    if (this.sourceMesh) {
      for (const instance of sourceMeshInstances(this.sourceMesh)) {
        const filtered = filterMeshFaces(instance.geometry, face => !masks || !pointRegionMaskHas(masks.faces, instance.faceStart + face));
        filtered.userData.regionFaceIds = (filtered.userData.regionFaceIds as number[]).map(face => face + instance.faceStart);
        const mesh = new Mesh(filtered, instance.mesh.material);
        mesh.name = instance.mesh.name;
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(instance.matrix);
        mesh.visible = instance.mesh.visible;
        this.sourceMeshGroup.add(mesh);
        this.sourceDisplayMeshes.push(mesh);
      }
    }
  }

  hasSourceMesh(): boolean {
    return this.sourceMesh !== undefined;
  }

  pickViewportPoint(
    clientX: number,
    clientY: number,
  ): ViewportPointPick | undefined {
    if (
      !this.cloudGroup.visible ||
      !this.pointCloudObjects().some(({ visible }) => visible)
    ) {
      return undefined;
    }

    const bounds = this.elements.mainCanvas.getBoundingClientRect();
    if (
      bounds.width <= 0 ||
      bounds.height <= 0 ||
      clientX < bounds.left ||
      clientX > bounds.right ||
      clientY < bounds.top ||
      clientY > bounds.bottom
    ) {
      return undefined;
    }

    const viewportMode =
      this.latestSnapshot.viewportMode ?? "overview";
    const camera =
      viewportMode === "overview" ? this.mainCamera : this.droneCamera;
    if (viewportMode === "drone") {
      this.setDroneCameraAspect(this.mainAspect);
    }
    camera.updateMatrixWorld(true);

    const focus =
      viewportMode === "drone" ? this.selectedDroneFocus() : undefined;
    const width = Math.max(Math.floor(bounds.width), 1);
    const height = Math.max(Math.floor(bounds.height), 1);
    const pixelX = clamp(
      Math.floor(((clientX - bounds.left) / bounds.width) * width),
      0,
      width - 1,
    );
    const pixelY = clamp(
      Math.floor(((clientY - bounds.top) / bounds.height) * height),
      0,
      height - 1,
    );
    const pointId = this.renderPointIdAt(
      camera,
      width,
      height,
      pixelX,
      pixelY,
      focus,
    );
    if (
      pointId === undefined ||
      pointId < 0 ||
      pointId >= this.pointCloudSourcePointCount
    ) {
      return undefined;
    }
    const resolved = this.resolvePointCloudPoint(pointId);
    if (!resolved) {
      throw new Error(
        `Rendered point ${pointId} is missing from the resident point cloud.`,
      );
    }
    const worldPoint = resolved.worldPoint;
    this.highlightPoints([
      {
        pointId,
        worldPoint: worldPoint.toArray() as Vec3,
        startedAt: Date.now(),
        durationMs: POINT_HIGHLIGHT_DURATION_MS,
      },
    ]);
    return {
      pointId,
      worldPoint: worldPoint.toArray() as Vec3,
      distance: worldPoint.distanceTo(camera.position),
    };
  }

  getPointCloudPointCount(): number {
    return this.pointCloudSourcePointCount;
  }

  getNavigationMode(): OverviewNavigationMode {
    return this.navigationMode;
  }

  getUserViewpoint(): UserViewpoint {
    const viewportMode = this.latestSnapshot.viewportMode ?? "overview";
    const camera = viewportMode === "overview"
      ? this.mainCamera
      : this.droneCamera;
    camera.updateMatrixWorld(true);
    return {
      source: "live",
      viewportMode,
      focus: viewportMode === "drone" ? structuredClone(this.selectedDroneFocus()) : undefined,
      camera: this.pictureCameraSnapshot(camera),
      projection: {
        kind: "perspective",
        verticalFieldOfViewDegrees: camera.fov,
        aspectRatio: this.mainAspect,
      },
      visibility: structuredClone(this.latestSnapshot.visibility),
      modelRevision: this.latestSnapshot.modelRevision,
    };
  }

  captureUserViewpointPicture(
    viewpoint: UserViewpoint,
    options: Pick<CameraPictureOptions, "width" | "height" | "waitForViewDetail"> = {},
  ): Promise<RenderedCameraCapture> {
    const sourceCamera = viewpoint.viewportMode === "overview"
      ? this.mainCamera
      : this.droneCamera;
    const camera = sourceCamera.clone() as PerspectiveCamera;
    camera.position.fromArray(viewpoint.camera.position);
    camera.quaternion.fromArray(viewpoint.camera.orientation).normalize();
    camera.fov = viewpoint.projection.verticalFieldOfViewDegrees;
    camera.aspect = viewpoint.projection.aspectRatio;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    let sizeOptions = options;
    if (viewpoint.source === "task-start" && (options.width === undefined || options.height === undefined)) {
      const aspect = viewpoint.projection.aspectRatio;
      const width = options.width ?? (options.height !== undefined
        ? Math.max(1, Math.round(options.height * aspect))
        : Math.min(PICTURE_WIDTH, Math.max(1, Math.round(PICTURE_HEIGHT * aspect))));
      const height = options.height ?? Math.max(1, Math.round(width / aspect));
      sizeOptions = { ...options, width, height };
    }
    const { width, height } = this.pictureSize(sizeOptions);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    const focus = viewpoint.viewportMode === "drone"
      ? structuredClone(viewpoint.focus)
      : undefined;
    return this.captureUserViewpointAfterDetail(
      viewpoint,
      camera,
      focus,
      width,
      height,
      options.waitForViewDetail ?? true,
    );
  }

  private async captureUserViewpointAfterDetail(
    viewpoint: UserViewpoint,
    camera: PerspectiveCamera,
    focus: DroneFocusState | undefined,
    width: number,
    height: number,
    waitForViewDetail: boolean,
  ): Promise<RenderedCameraCapture> {
    await this.waitForPointCloudViewDetail(
      camera,
      height,
      waitForViewDetail,
    );
    this.captureRenderer.setSize(width, height, false);
    this.renderWithFocus(
      this.captureRenderer,
      camera,
      focus,
      true,
      true,
    );
    const dataUrl = this.captureRenderer.domElement.toDataURL("image/png");
    const capturedAt = new Date().toISOString();
    const pictureId = `picture-${MathUtils.generateUUID()}`;
    this.capturePointGeometry(pictureId, camera, width, height, focus);
    const visibleObjects = this.visibleObjects(
      camera,
      width,
      height,
      focus,
      true,
    );
    const selectedDrone = viewpoint.viewportMode === "drone" && viewpoint.source !== "task-start"
      ? this.engine.getDrone(this.selectedDroneId)
      : undefined;
    return {
      pictureId,
      dataUrl,
      capturedAt,
      filename: `cadground-user-view-${capturedAt.replaceAll(":", "-")}.png`,
      width,
      height,
      fieldOfViewDegrees: viewpoint.projection.verticalFieldOfViewDegrees,
      projection: {
        kind: "perspective",
        verticalFieldOfViewDegrees:
          viewpoint.projection.verticalFieldOfViewDegrees,
        aspectRatio: width / height,
      },
      camera: this.pictureCameraSnapshot(camera),
      droneId: selectedDrone?.id,
      droneName: selectedDrone?.name,
      focus,
      modelRevision: this.latestSnapshot.modelRevision,
      objectGeometrySignatures: focusedObjectGeometrySignatures(
        this.latestSnapshot,
        focus?.objectIds ??
          this.latestSnapshot.objects.map(({ id }) => id),
      ),
      visibility: structuredClone(viewpoint.visibility),
      fitEvaluation: this.latestSnapshot.fitEvaluation
        ? {
            evaluatedAt: this.latestSnapshot.fitEvaluation.evaluatedAt,
            modelRevision: this.latestSnapshot.fitEvaluation.modelRevision,
            targetGeometrySignatures: structuredClone(
              this.latestSnapshot.fitEvaluation.targetGeometrySignatures,
            ),
            accepted: this.latestSnapshot.fitEvaluation.accepted,
            tolerance: this.latestSnapshot.fitEvaluation.tolerance,
            focus: this.latestSnapshot.fitEvaluation.focus
              ? structuredClone(this.latestSnapshot.fitEvaluation.focus)
              : undefined,
          }
        : undefined,
      visibleObjects,
    };
  }

  setNavigationMode(mode: OverviewNavigationMode): void {
    if (mode !== "orbit" && mode !== "walk") {
      throw new Error(`Unknown overview navigation mode: ${mode}`);
    }
    this.navigationMode = mode;
    this.controls.mouseButtons.LEFT =
      mode === "orbit" ? MOUSE.ROTATE : null;
    this.cameraLookDrag = undefined;
    this.clearCameraMoveKeys();
    this.leaveDroneView();
  }

  sourceGeometrySummary(): { pointCount: number; faceCount: number; topologyKey?: string; sourceTransform?: number[] } {
    const geometry = this.sourceAnalysisGeometry;
    return {
      pointCount: this.pointCloudSourcePointCount,
      faceCount: geometry?.index ? geometry.index.count / 3 : 0,
      topologyKey: geometry?.index ? sourceTopologyKey(geometry) : undefined,
      sourceTransform: this.sourceMesh?.userData.sourceTransform ?? this.sourceMesh?.matrix.toArray() ?? geometry?.userData.sourceTransform,
    };
  }

  private hiddenMeshFaces(mesh: MeshState): Set<number> {
    const ids = new Set<number>();
    for (const object of this.latestSnapshot.objects) {
      if (objectEffectiveVisibility(object, this.latestSnapshot.objects)) {
        continue;
      }
      for (const item of objectRegionElements(object, this.latestSnapshot.regions)) {
        if (item.kind !== "mesh-face-mask" || item.meshId !== mesh.id) {
          continue;
        }
        if (item.topologyKey !== meshTopologyKey(mesh) || item.faceCount !== mesh.faces.length) {
          throw new Error(`Selection topology no longer matches ${mesh.id}.`);
        }
        for (const id of pointIdsFromRegionMask(decodePointRegionMask(item.data, item.faceCount), item.faceCount)) {
          ids.add(id);
        }
      }
    }
    return ids;
  }

  private regionPickMeshes(): RegionPickMesh[] {
    const entries: RegionPickMesh[] = [];
    if (this.sourceMeshGroup.visible) {
      this.sourceMeshGroup.updateWorldMatrix(true, true);
      for (const mesh of this.sourceDisplayMeshes) {
        if (mesh.visible) {
          entries.push({ mesh, sourceFaceIds: mesh.geometry.userData.regionFaceIds });
        }
      }
    }
    if (this.cadGroup.visible) {
      this.cadGroup.updateWorldMatrix(true, true);
      for (const root of this.cadGroup.children) {
        if (root.userData.regionHelper) {
          continue;
        }
        root.traverseVisible(child => {
          if (child instanceof Mesh) {
            entries.push({ mesh: child, componentId: root.name, meshFaceIds: child.geometry.userData.regionMeshFaceIds });
          }
        });
      }
    }
    return entries;
  }

  private regionFocusPlanes(focus = (this.latestSnapshot.viewportMode ?? "overview") === "drone" ? this.selectedDroneFocus()?.volume : undefined): Plane[] {
    if (!focus) {
      return [];
    }
    return focus.axes.flatMap((axis, i) => [-1, 1].map(sign => {
      const normal = new Vector3(...axis).multiplyScalar(sign);
      return new Plane(normal, focus.halfExtents[i]! - normal.dot(new Vector3(...focus.center)));
    }));
  }

  pickViewportRegion(clientX: number, clientY: number, radius: number, targets: RegionBrushTargets): RegionHit[] {
    if (!Number.isFinite(radius) || radius < 1 || radius > 200) {
      throw new Error("Region brush radius must be between 1 and 200 pixels.");
    }
    const bounds = this.elements.mainCanvas.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) {
      return [];
    }
    const x = clientX - bounds.left;
    const y = clientY - bounds.top;
    const width = Math.max(1, Math.floor(bounds.width));
    const height = Math.max(1, Math.floor(bounds.height));
    const camera = (this.latestSnapshot.viewportMode ?? "overview") === "overview" ? this.mainCamera : this.droneCamera;
    camera.updateMatrixWorld(true);
    const meshes = this.regionPickMeshes();
    const planes = this.regionFocusPlanes();
    const selected = new Map<string, RegionHit>();
    if (targets.through) {
      if (this.progressivePointClouds.size > 0 && targets.points) {
        throw new Error("Select-through is not supported for progressive COPC; resident preview points are not the complete source.");
      }
      for (const entry of meshes) {
        const positions = entry.mesh.geometry.getAttribute("position");
        let face = 0;
        const materials = Array.isArray(entry.mesh.material) ? entry.mesh.material : [entry.mesh.material];
        for (const triangle of geometryTriangles(entry.mesh.geometry)) {
          const hit = meshRegionHit(entry, face, targets);
          const group = entry.mesh.geometry.groups.find(group => face * 3 >= group.start && face * 3 < group.start + group.count);
          const material = materials[group?.materialIndex ?? 0]!;
          if (hit && !selected.has(regionHitKey(hit))) {
            const polygon = projectRegionTriangle(triangle.map(id => new Vector3().fromBufferAttribute(positions, id).applyMatrix4(entry.mesh.matrixWorld)), camera, width, height, [...planes, ...(material.clippingPlanes ?? [])]);
            if (polygonIntersectsBrush(polygon, x, y, radius)) {
              selected.set(regionHitKey(hit), hit);
            }
          }
          face += 1;
        }
      }
      if (targets.points && this.cloudGroup.visible) {
        this.forEachResidentPoint((id, point) => {
          if (this.hiddenSourcePoints && pointRegionMaskHas(this.hiddenSourcePoints, id)) {
            return;
          }
          if (planes.some(plane => plane.distanceToPoint(point) < 0)) {
            return;
          }
          const projected = point.clone().project(camera);
          if (projected.z < -1 || projected.z > 1) {
            return;
          }
          const px = (projected.x + 1) * width / 2;
          const py = (1 - projected.y) * height / 2;
          if ((px - x) ** 2 + (py - y) ** 2 <= radius * radius) {
            const hit: RegionHit = { kind: "point", id };
            selected.set(regionHitKey(hit), hit);
          }
        });
      }
      return [...selected.values()];
    }
    const key = JSON.stringify({
      camera: camera.matrixWorld.elements, projection: camera.projectionMatrix.elements,
      width, height, targets, source: this.sourceVisibilityKey, cad: this.cadRenderKey,
      visibility: this.latestSnapshot.visibility, focus: planes.map(plane => [plane.normal.toArray(), plane.constant]),
      resident: this.residentPointCount(), pointSize: this.pointCloudMaterial?.size,
    });
    if (this.regionIdBuffer?.key !== key) {
      const clouds = this.cloudGroup.visible ? this.pointCloudObjects().filter(cloud => cloud.visible) : [];
      for (const cloud of clouds) {
        cloud.updateMatrixWorld(true);
      }
      this.regionIdBuffer = { key, ...renderRegionIds(this.captureRenderer, camera, width, height, meshes, clouds, targets, planes, this.pointCloudMaterial?.size ?? 1) };
    }
    const { rgba, hits } = this.regionIdBuffer;
    for (let py = Math.max(0, Math.floor(y - radius)); py <= Math.min(height - 1, Math.ceil(y + radius)); py += 1) {
      for (let px = Math.max(0, Math.floor(x - radius)); px <= Math.min(width - 1, Math.ceil(x + radius)); px += 1) {
        if ((px + 0.5 - x) ** 2 + (py + 0.5 - y) ** 2 > radius * radius) {
          continue;
        }
        const offset = ((height - py - 1) * width + px) * 4;
        const id = this.decodePointId(rgba, offset);
        const hit = hits[id - 1];
        if (hit) {
          selected.set(regionHitKey(hit), hit);
        }
      }
    }
    return [...selected.values()];
  }

  regionMembershipFromHits(hits: readonly RegionHit[], sourceKey: string): PointRegionMembership {
    const selections = new Map<string, ExactRegionSelection>();
    for (const hit of hits) {
      const key = hit.kind === "mesh-face" ? `mesh:${hit.meshId}` : hit.kind;
      let selection = selections.get(key);
      if (!selection) {
        if (hit.kind === "component") {
          selection = { kind: "components", ids: [] };
        } else if (hit.kind === "mesh-face") {
          const mesh = this.latestSnapshot.meshes.find(mesh => mesh.id === hit.meshId)!;
          selection = { kind: "mesh_faces", mesh_id: mesh.id, topology_key: meshTopologyKey(mesh), ids: [] };
        } else {
          selection = { kind: hit.kind === "point" ? "points" : "faces", source_key: sourceKey, ids: [] };
        }
        selections.set(key, selection);
      }
      if (selection.kind === "components" && typeof hit.id === "string") {
        selection.ids.push(hit.id);
      } else if (selection.kind !== "components" && typeof hit.id === "number") {
        selection.ids.push(hit.id);
      }
    }
    return this.resolveRegionSelection({ items: [...selections.values()] }, sourceKey);
  }

  regionOwnershipMembership(region: PointRegionState, sourceKey: string): PointRegionMembership {
    const geometry = this.sourceAnalysisGeometry;
    let membership = region.membership;
    if (!membership || membership.kind === "volume") {
      if (!geometry || this.progressivePointClouds.size > 0) throw new Error("Source ownership requires complete resident geometry; progressive COPC is not supported.");
      const ids = this.querySourcePointIds({ volume: region.volume, applyExclusions: false });
      membership = this.resolveRegionSelection({ kind: "points", source_key: sourceKey, ids }, sourceKey);
    }
    const result = structuredClone(membership);
    this.summarizeRegionMembership(result);
    return result;
  }

  resolveRegionSelection(selection: RegionSelection, sourceKey: string): PointRegionMembership {
    if ("project_file_path" in selection) {
      throw new Error("Selection files must be resolved by the project backend.");
    }
    if ("membership" in selection) {
      validateRegionMembership(selection.membership);
      for (const item of regionElements(selection.membership)) {
        if ((item.kind === "point-mask" || item.kind === "face-mask") && item.sourceKey !== sourceKey) {
          throw new Error(`Selection belongs to ${item.sourceKey}, not ${sourceKey}.`);
        }
      }
      this.summarizeRegionMembership(selection.membership);
      return structuredClone(selection.membership);
    }
    const geometry = this.sourceAnalysisGeometry;
    let selections: ExactRegionSelection[];
    if ("kind" in selection && selection.kind === "unassigned") {
      if (!geometry) {
        throw new Error("Unassigned selection requires a resident source mesh or point cloud.");
      }
      const owned = objectSourceSelectionMasks(this.latestSnapshot.objects, this.latestSnapshot.regions, geometry, sourceKey);
      const count = geometry.index ? geometry.index.count / 3 : geometry.getAttribute("position").count;
      const mask = geometry.index ? owned.faces : owned.points;
      const ids: number[] = [];
      for (let id = 0; id < count; id += 1) {
        if (!pointRegionMaskHas(mask, id)) {
          ids.push(id);
        }
      }
      selections = [{ kind: geometry.index ? "faces" : "points", source_key: sourceKey, ids }];
    } else {
      selections = "items" in selection ? selection.items : [selection];
    }
    if (!Array.isArray(selections)) {
      throw new Error("An exact selection requires an items array.");
    }
    const items: RegionElementMembership[] = [];
    for (const item of selections) {
      if (!item || !["points", "faces", "mesh_faces", "components"].includes(item.kind) || !Array.isArray(item.ids) || item.ids.length === 0) {
        throw new Error("Selection items must identify points, faces, mesh_faces or components with a nonempty IDs array.");
      }
      if (item.kind === "components") {
        const ids = new Set([...this.latestSnapshot.shapes, ...this.latestSnapshot.surfaces, ...this.latestSnapshot.meshes].map(component => component.id));
        for (const id of item.ids) {
          if (!ids.has(id)) {
            throw new Error(`Unknown CAD component ${id}.`);
          }
        }
        items.push({ kind: "components", ids: [...new Set(item.ids)] });
      } else if (item.kind === "mesh_faces") {
        const mesh = this.latestSnapshot.meshes.find(mesh => mesh.id === item.mesh_id);
        if (!mesh || meshTopologyKey(mesh) !== item.topology_key) {
          throw new Error(`Unknown or changed mesh topology: ${item.mesh_id}.`);
        }
        items.push({ kind: "mesh-face-mask", meshId: mesh.id, topologyKey: item.topology_key, faceCount: mesh.faces.length, encoding: POINT_REGION_MASK_ENCODING, data: encodePointRegionMask(maskFromIds(mesh.faces.length, item.ids)) });
      } else {
        if (item.source_key !== sourceKey) {
          throw new Error(`Selection belongs to ${item.source_key}, not ${sourceKey}.`);
        }
        if (item.kind === "points") {
          items.push({ kind: "point-mask", sourceKey, pointCloudPointCount: this.pointCloudSourcePointCount, encoding: POINT_REGION_MASK_ENCODING, data: encodePointRegionMask(maskFromIds(this.pointCloudSourcePointCount, item.ids)) });
        } else {
          if (!geometry?.index) {
            throw new Error("This source has no resident triangle topology.");
          }
          items.push({ kind: "face-mask", sourceKey, faceCount: geometry.index.count / 3, topologyKey: sourceTopologyKey(geometry), encoding: POINT_REGION_MASK_ENCODING, data: encodePointRegionMask(maskFromIds(geometry.index.count / 3, item.ids)) });
        }
      }
    }
    return { kind: "selection", items: mergeRegionElements(items) };
  }

  summarizeRegionMembership(membership: PointRegionMembership): PointRegionMaskSummary {
    validateRegionMembership(membership);
    const bounds = new Box3();
    const geometry = this.sourceAnalysisGeometry;
    const sourceItems = regionElements(membership).filter(item => item.kind === "point-mask" || item.kind === "face-mask");
    if (sourceItems.length > 0) {
      if (!geometry) {
        throw new Error("Exact region bounds require the resident source; progressive COPC selections are not supported here.");
      }
      const points = sourceRegionPoints({ kind: "selection", items: sourceItems }, geometry);
      this.forEachResidentPoint((id, point) => {
        if (pointRegionMaskHas(points, id)) {
          bounds.expandByPoint(point);
        }
      });
    }
    for (const item of regionElements(membership)) {
      if (item.kind === "mesh-face-mask") {
        const mesh = this.latestSnapshot.meshes.find(mesh => mesh.id === item.meshId);
        if (!mesh || meshTopologyKey(mesh) !== item.topologyKey) {
          throw new Error(`Selection topology no longer matches ${item.meshId}.`);
        }
        const mask = decodePointRegionMask(item.data, item.faceCount);
        mesh.faces.forEach((face, id) => {
          if (pointRegionMaskHas(mask, id)) {
            for (const vertex of face) {
              bounds.expandByPoint(new Vector3(...mesh.vertices[vertex]!));
            }
          }
        });
      } else if (item.kind === "components") {
        for (const id of item.ids) {
          const component = this.latestSnapshot.shapes.find(component => component.id === id);
          const surface = this.latestSnapshot.surfaces.find(component => component.id === id);
          const mesh = this.latestSnapshot.meshes.find(component => component.id === id);
          const visual = component ? this.createShapeVisual(component) : surface ? this.createSurfaceVisual(surface) : mesh ? this.createMeshVisual(mesh) : undefined;
          if (!visual) {
            throw new Error(`Selection refers to missing component ${id}.`);
          }
          bounds.expandByObject(visual);
          disposeObject(visual);
        }
      }
    }
    if (bounds.isEmpty()) {
      throw new Error("The region contains no geometry.");
    }
    const counts = regionMembershipCounts(membership);
    const excluded = this.excludedSourcePoints(this.latestSnapshot.regions);
    let eligiblePointCount = counts.points;
    for (const item of regionElements(membership)) {
      if (item.kind === "point-mask") {
        const mask = decodePointRegionMask(item.data, item.pointCloudPointCount);
        this.forEachResidentPoint((id, point) => {
          if (pointRegionMaskHas(mask, id) && this.sourcePointExcluded(id, point, this.latestSnapshot.regions, excluded)) {
            eligiblePointCount -= 1;
          }
        });
      }
    }
    return { volume: { kind: "obb", center: bounds.getCenter(new Vector3()).toArray() as Vec3, axes: [[1,0,0],[0,1,0],[0,0,1]], halfExtents: bounds.getSize(new Vector3()).multiplyScalar(0.5).toArray().map(value => Math.max(0.001, value)) as Vec3 }, sourcePointCount: counts.points, eligiblePointCount };
  }

  private excludedSourcePoints(regions: readonly PointRegionState[]): Uint8Array | undefined {
    if (!this.sourceAnalysisGeometry) {
      return undefined;
    }
    const masks = sourceSelectionMasks(regions.filter(region => region.mode === "exclude").flatMap(region => regionElements(region.membership)), this.sourceAnalysisGeometry);
    return sourceRemovedPoints(this.sourceAnalysisGeometry, masks);
  }

  private sourcePointExcluded(id: number, point: Vector3, regions: readonly PointRegionState[], mask?: Uint8Array): boolean {
    return Boolean(mask && pointRegionMaskHas(mask, id)) || regionVolumeExclusions(regions).some(region => this.pointInsideVolume(point, region.volume));
  }

  setRegionDraftMembership(membership?: PointRegionMembership): void {
    this.regionDraftMembership = membership;
    this.syncPointRegionMembership(this.latestSnapshot);
  }

  private drawRegionHighlight(membership?: PointRegionMembership): void {
    for (const child of [...this.regionSelectionHighlight.children]) {
      this.regionSelectionHighlight.remove(child);
      disposeObject(child);
    }
    const items = regionElements(membership);
    if (items.length === 0) {
      return;
    }
    const masks = new Map(items.filter(item => item.kind !== "components").map(item => [regionElementKey(item), decodePointRegionMask(item.data, regionMaskCount(item))]));
    const componentIds = new Set(items.flatMap(item => item.kind === "components" ? item.ids : []));
    const sourceFaces = items.filter(item => item.kind === "face-mask");
    const meshFaces = items.filter(item => item.kind === "mesh-face-mask");
    for (const entry of this.regionPickMeshes()) {
      const positions = entry.mesh.geometry.getAttribute("position");
      const selectedPositions: number[] = [];
      let face = 0;
      for (const triangle of geometryTriangles(entry.mesh.geometry)) {
        const selected = Boolean(entry.componentId && componentIds.has(entry.componentId)) ||
          Boolean(entry.sourceFaceIds && sourceFaces.some(item => pointRegionMaskHas(masks.get(regionElementKey(item))!, entry.sourceFaceIds![face]!))) ||
          Boolean(entry.meshFaceIds && meshFaces.some(item => item.meshId === entry.componentId && pointRegionMaskHas(masks.get(regionElementKey(item))!, entry.meshFaceIds![face]!)));
        if (selected) {
          for (const id of triangle) {
            selectedPositions.push(...new Vector3().fromBufferAttribute(positions, id).applyMatrix4(entry.mesh.matrixWorld).toArray());
          }
        }
        face += 1;
      }
      if (selectedPositions.length > 0) {
        for (const occluded of [false, true]) {
          const geometry = new BufferGeometry();
          geometry.setAttribute("position", new Float32BufferAttribute(selectedPositions, 3));
          const material = new MeshBasicMaterial({ color: 0xe62f89, side: DoubleSide, transparent: true, opacity: occluded ? 0.16 : 0.62, depthWrite: false, depthTest: true, depthFunc: occluded ? GreaterDepth : LessEqualDepth, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, clippingPlanes: [...this.regionFocusPlanes(), ...((Array.isArray(entry.mesh.material) ? entry.mesh.material[0]! : entry.mesh.material).clippingPlanes ?? [])] });
          const mesh = new Mesh(geometry, material);
          mesh.renderOrder = 10_000;
          this.regionSelectionHighlight.add(mesh);
        }
      }
    }
    if (this.cloudGroup.visible) {
      const positions: number[] = [];
      const selectedPoints = this.sourceAnalysisGeometry && membership ? sourceRegionPoints(membership, this.sourceAnalysisGeometry) : undefined;
      this.forEachResidentPoint((id, point) => {
        if (selectedPoints && pointRegionMaskHas(selectedPoints, id) && !(this.hiddenSourcePoints && pointRegionMaskHas(this.hiddenSourcePoints, id))) {
          positions.push(...point.toArray());
        }
      });
      if (positions.length > 0) {
        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
        const points = new Points(geometry, new PointsMaterial({ color: 0xe62f89, size: this.pointCloudBaseSize * REGION_POINT_SCALE, transparent: true, opacity: 0.9, depthWrite: false, depthTest: false }));
        points.renderOrder = 10_001;
        this.regionSelectionHighlight.add(points);
      }
    }
  }

  setRegionBrushInteractionActive(active: boolean): void {
    this.regionBrushInteractionActive = active;
    if (active) {
      this.cameraLookDrag = undefined;
      this.clearCameraMoveKeys();
    }
    this.controls.enabled =
      !active &&
      (this.latestSnapshot.viewportMode ?? "overview") === "overview";
  }

  pickViewportPointsInCircle(
    clientX: number,
    clientY: number,
    radius: number,
  ): number[] {
    if (
      !this.cloudGroup.visible ||
      !this.pointCloudObjects().some(({ visible }) => visible)
    ) {
      throw new Error("Show the point cloud before brushing a region.");
    }
    if (!Number.isFinite(radius) || radius < 1 || radius > 200) {
      throw new Error("Point-region brush radius must be between 1 and 200 pixels.");
    }

    const bounds = this.elements.mainCanvas.getBoundingClientRect();
    if (
      bounds.width <= 0 ||
      bounds.height <= 0 ||
      clientX < bounds.left ||
      clientX > bounds.right ||
      clientY < bounds.top ||
      clientY > bounds.bottom
    ) {
      return [];
    }

    const viewportMode = this.latestSnapshot.viewportMode ?? "overview";
    const camera =
      viewportMode === "overview" ? this.mainCamera : this.droneCamera;
    if (viewportMode === "drone") {
      this.setDroneCameraAspect(this.mainAspect);
    }
    camera.updateMatrixWorld(true);
    const focus =
      viewportMode === "drone" ? this.selectedDroneFocus() : undefined;
    const width = Math.max(Math.floor(bounds.width), 1);
    const height = Math.max(Math.floor(bounds.height), 1);
    const key = JSON.stringify({
      width,
      height,
      camera: Array.from(camera.matrixWorld.elements),
      projection: Array.from(camera.projectionMatrix.elements),
      residentPointCount: this.residentPointCount(),
      pointSize: this.pointCloudMaterial?.size,
      source: this.sourceVisibilityKey,
      cad: this.cadRenderKey,
      visibility: this.latestSnapshot.visibility,
      focus,
    });
    if (this.viewportPointIdBuffer?.key !== key) {
      const rgba = this.renderPointIdPass(
        camera,
        width,
        height,
        focus,
        (target) => {
          const pixels = new Uint8Array(width * height * 4);
          this.captureRenderer.readRenderTargetPixels(
            target,
            0,
            0,
            width,
            height,
            pixels,
          );
          return pixels;
        },
      );
      this.viewportPointIdBuffer = { key, width, height, rgba };
    }

    const buffer = this.viewportPointIdBuffer;
    const pixelX = ((clientX - bounds.left) / bounds.width) * width;
    const pixelY = ((clientY - bounds.top) / bounds.height) * height;
    const minimumX = clamp(Math.floor(pixelX - radius), 0, width - 1);
    const maximumX = clamp(Math.ceil(pixelX + radius), 0, width - 1);
    const minimumY = clamp(Math.floor(pixelY - radius), 0, height - 1);
    const maximumY = clamp(Math.ceil(pixelY + radius), 0, height - 1);
    const radiusSquared = radius * radius;
    const selected = new Set<number>();
    for (let y = minimumY; y <= maximumY; y += 1) {
      const deltaY = y + 0.5 - pixelY;
      for (let x = minimumX; x <= maximumX; x += 1) {
        const deltaX = x + 0.5 - pixelX;
        if (deltaX * deltaX + deltaY * deltaY > radiusSquared) {
          continue;
        }
        const sourceY = height - y - 1;
        const offset = (sourceY * width + x) * 4;
        const encoded = this.decodePointId(buffer.rgba, offset);
        if (encoded !== 0) {
          selected.add(encoded - 1);
        }
      }
    }
    return [...selected];
  }

  beginRegionBrushPreview(): void {
    this.clearRegionBrushPreview();
    if (!this.hasPointCloud()) {
      throw new Error("Load a point cloud before brushing a region.");
    }
    this.regionBrushPreviewIndices = new Map();
    this.regionBrushPreviewCapacity = Math.min(
      Math.max(this.residentPointCount(), 1),
      1_024,
    );
    this.regionBrushPreviewPositions = new Float32Array(
      this.regionBrushPreviewCapacity * 3,
    );
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(this.regionBrushPreviewPositions, 3),
    );
    geometry.setDrawRange(0, 0);
    const material = new PointsMaterial({
      color: 0xe62f89,
      size: this.pointCloudBaseSize * REGION_POINT_SCALE,
      sizeAttenuation: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: false,
    });
    const preview = new Points(geometry, material);
    preview.name = "point-region-brush-preview";
    preview.frustumCulled = false;
    preview.renderOrder = 10_001;
    preview.layers.set(POINT_PICK_HIGHLIGHT_LAYER);
    this.cloudGroup.add(preview);
    this.regionBrushPreview = preview;
  }

  updateRegionBrushPreview(
    pointIds: readonly number[],
    selected: boolean,
  ): void {
    if (
      !this.regionBrushPreview ||
      !this.regionBrushPreviewIndices ||
      !this.regionBrushPreviewPositions
    ) {
      throw new Error("Point-region brush preview is not active.");
    }

    let changed = false;
    for (const pointId of pointIds) {
      if (
        !Number.isInteger(pointId) ||
        pointId < 0 ||
        pointId >= this.pointCloudSourcePointCount
      ) {
        throw new Error(`Point ID ${pointId} exceeds the loaded point cloud.`);
      }
      const existingIndex: number =
        this.regionBrushPreviewIndices.get(pointId) ?? -1;
      if (selected) {
        if (existingIndex >= 0) {
          continue;
        }
        const targetIndex = this.regionBrushPreviewPointIds.length;
        this.ensureRegionBrushPreviewCapacity(targetIndex + 1);
        this.regionBrushPreviewPointIds.push(pointId);
        this.regionBrushPreviewIndices.set(pointId, targetIndex);
        const resolved = this.resolvePointCloudPoint(pointId);
        if (!resolved) {
          throw new Error(
            `Point ${pointId} is not resident and cannot be brushed.`,
          );
        }
        const localPoint = this.cloudGroup.worldToLocal(
          resolved.worldPoint.clone(),
        );
        const offset = targetIndex * 3;
        this.regionBrushPreviewPositions![offset] =
          localPoint.x;
        this.regionBrushPreviewPositions![offset + 1] =
          localPoint.y;
        this.regionBrushPreviewPositions![offset + 2] =
          localPoint.z;
        changed = true;
        continue;
      }
      if (existingIndex < 0) {
        continue;
      }
      const lastIndex = this.regionBrushPreviewPointIds.length - 1;
      const lastPointId = this.regionBrushPreviewPointIds[lastIndex]!;
      if (existingIndex !== lastIndex) {
        const targetOffset = existingIndex * 3;
        const sourceOffset = lastIndex * 3;
        this.regionBrushPreviewPositions[targetOffset] =
          this.regionBrushPreviewPositions[sourceOffset]!;
        this.regionBrushPreviewPositions[targetOffset + 1] =
          this.regionBrushPreviewPositions[sourceOffset + 1]!;
        this.regionBrushPreviewPositions[targetOffset + 2] =
          this.regionBrushPreviewPositions[sourceOffset + 2]!;
        this.regionBrushPreviewPointIds[existingIndex] = lastPointId;
        this.regionBrushPreviewIndices.set(lastPointId, existingIndex);
      }
      this.regionBrushPreviewPointIds.pop();
      this.regionBrushPreviewIndices.delete(pointId);
      changed = true;
    }

    if (!changed) {
      return;
    }
    const geometry = this.regionBrushPreview.geometry;
    geometry.getAttribute("position").needsUpdate = true;
    geometry.setDrawRange(0, this.regionBrushPreviewPointIds.length);
  }

  clearRegionBrushPreview(): void {
    if (this.regionBrushPreview) {
      this.cloudGroup.remove(this.regionBrushPreview);
      this.regionBrushPreview.geometry.dispose();
      (this.regionBrushPreview.material as PointsMaterial).dispose();
    }
    this.regionBrushPreview = undefined;
    this.regionBrushPreviewPositions = undefined;
    this.regionBrushPreviewCapacity = 0;
    this.regionBrushPreviewPointIds = [];
    this.regionBrushPreviewIndices = undefined;
  }

  private ensureRegionBrushPreviewCapacity(required: number): void {
    if (
      required <= this.regionBrushPreviewCapacity ||
      !this.regionBrushPreview ||
      !this.regionBrushPreviewPositions
    ) {
      return;
    }
    const pointCount = this.residentPointCount();
    const capacity = Math.min(
      pointCount,
      Math.max(required, this.regionBrushPreviewCapacity * 2),
    );
    const positions = new Float32Array(capacity * 3);
    positions.set(
      this.regionBrushPreviewPositions.subarray(
        0,
        this.regionBrushPreviewPointIds.length * 3,
      ),
    );
    this.regionBrushPreviewPositions = positions;
    this.regionBrushPreviewCapacity = capacity;
    this.regionBrushPreview.geometry.setAttribute(
      "position",
      new Float32BufferAttribute(positions, 3),
    );
  }

  summarizePointRegionMask(
    mask: Uint8Array,
    exclusions: readonly SpatialVolume[] = [],
  ): PointRegionMaskSummary {
    if (!this.hasPointCloud()) {
      throw new Error("Load a point cloud before saving a brushed region.");
    }
    validatePointRegionMask(mask, this.pointCloudSourcePointCount);
    const sourcePointCount = countPointRegionMaskPoints(mask);
    if (sourcePointCount === 0) {
      throw new Error("Brush at least one visible point before saving the region.");
    }

    const minimum = new Vector3(Infinity, Infinity, Infinity);
    const maximum = new Vector3(-Infinity, -Infinity, -Infinity);
    let eligiblePointCount = 0;
    for (
      let pointId = 0;
      pointId < this.pointCloudSourcePointCount;
      pointId += 1
    ) {
      const byte = mask[pointId >>> 3]!;
      if ((byte & (1 << (pointId & 7))) === 0) {
        continue;
      }
      const resolved = this.resolvePointCloudPoint(pointId);
      if (!resolved) {
        throw new Error(
          `Brushed point ${pointId} is no longer resident in the progressive cloud.`,
        );
      }
      const point = resolved.worldPoint;
      minimum.min(point);
      maximum.max(point);
      if (
        !exclusions.some((exclusion) =>
          this.pointInsideVolume(point, exclusion),
        )
      ) {
        eligiblePointCount += 1;
      }
    }
    const center = minimum.clone().add(maximum).multiplyScalar(0.5);
    const halfExtents = maximum
      .clone()
      .sub(minimum)
      .multiplyScalar(0.5)
      .toArray()
      .map((extent) => Math.max(extent, 0.001)) as Vec3;
    return {
      volume: {
        kind: "obb",
        center: center.toArray() as Vec3,
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents,
      },
      sourcePointCount,
      eligiblePointCount,
    };
  }

  exportScenePointPly(): Uint8Array {
    const positions = this.pointCloud?.geometry.getAttribute("position");
    if (!positions || !this.pointCloud) {
      if (this.progressivePointClouds.size > 0) {
        throw new Error(
          "Progressive COPC scenes must use their server-side source asset; CADground will not rebuild the scene in browser memory.",
        );
      }
      throw new Error("Load a point cloud before exporting scene points.");
    }
    this.pointCloud.updateMatrixWorld(true);
    const material = this.pointCloud.material as PointsMaterial;
    return encodeScenePointPly({
      positions,
      matrixWorld: this.pointCloud.matrixWorld,
      colors: this.originalPointColors,
      fallbackColor: [
        Math.round(material.color.r * 255),
        Math.round(material.color.g * 255),
        Math.round(material.color.b * 255),
      ],
    });
  }

  consumePicturePointGeometry(
    pictureId: string,
  ): PicturePointGeometryPayload {
    const payload = this.picturePointGeometry.get(pictureId);
    if (!payload) {
      throw new Error(
        `No visible-point geometry was captured for ${pictureId}.`,
      );
    }
    this.picturePointGeometry.delete(pictureId);
    return payload;
  }

  async captureOrthographicPicture(
    options: OrthographicPictureOptions,
  ): Promise<RenderedCameraCapture> {
    const { width, height } = this.pictureSize(options);
    const origin = this.pictureVector(options.planeOrigin, "plane_origin");
    const normal = this.pictureVector(
      options.planeNormal,
      "plane_normal",
    );
    if (normal.lengthSq() < 1e-12) {
      throw new Error("plane_normal must have a non-zero length.");
    }
    normal.normalize();
    if (
      options.sectionThickness !== undefined &&
      (!Number.isFinite(options.sectionThickness) ||
        options.sectionThickness <= 0)
    ) {
      throw new Error("section_thickness must be a positive number.");
    }

    const requestedUp = options.imageUp
      ? this.pictureVector(options.imageUp, "image_up")
      : Math.abs(normal.z) > 0.9
        ? new Vector3(0, 1, 0)
        : new Vector3(0, 0, 1);
    const up = requestedUp.addScaledVector(
      normal,
      -requestedUp.dot(normal),
    );
    if (up.lengthSq() < 1e-12) {
      throw new Error("image_up cannot be parallel to plane_normal.");
    }
    up.normalize();
    const forward = normal.clone().negate();
    const right = forward.clone().cross(up).normalize();
    up.copy(right).cross(forward).normalize();

    const frame = this.orthographicFrame(
      origin,
      normal,
      right,
      up,
      width / height,
      options.sectionThickness,
    );
    const depthSpan = frame.depthRange[1] - frame.depthRange[0];
    const depthMargin = Math.max(depthSpan * 0.02, 0.001);
    const cameraDepthMaximum = frame.depthRange[1] + depthMargin;
    const camera = new OrthographicCamera(
      -frame.horizontalSpan / 2,
      frame.horizontalSpan / 2,
      frame.verticalSpan / 2,
      -frame.verticalSpan / 2,
      depthMargin,
      cameraDepthMaximum - frame.depthRange[0],
    );
    camera.up.copy(frame.up);
    camera.position
      .copy(frame.viewCenter)
      .addScaledVector(frame.normal, cameraDepthMaximum);
    camera.lookAt(frame.viewCenter);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    const sectionContours =
      options.sectionThickness === undefined
        ? undefined
        : this.createSectionContours(origin, normal);
    if (sectionContours) {
      this.scene.add(sectionContours);
    }

    const pointMaterial = this.pointCloudMaterial;
    const previousPointSize = pointMaterial?.size;
    if (pointMaterial) {
      pointMaterial.size = ORTHOGRAPHIC_POINT_SIZE_PIXELS;
    }
    try {
      await this.waitForPointCloudViewDetail(
        camera,
        height,
        options.waitForViewDetail ?? true,
        frame.verticalSpan,
      );
      this.captureRenderer.setSize(width, height, false);
      this.renderWithFocus(
        this.captureRenderer,
        camera,
        undefined,
        false,
        false,
      );
      const dataUrl = this.captureRenderer.domElement.toDataURL("image/png");
      const capturedAt = new Date().toISOString();
      const pictureId = `picture-${MathUtils.generateUUID()}`;
      this.capturePointGeometry(pictureId, camera, width, height);
      const visibleObjects = this.visibleObjects(
        camera,
        width,
        height,
        undefined,
        false,
      );
      const cameraSnapshot = this.pictureCameraSnapshot(camera);
      return {
        pictureId,
        dataUrl,
        capturedAt,
        filename: `cadground-${capturedAt.replaceAll(":", "-")}-orthographic.png`,
        width,
        height,
        projection: {
          kind: "orthographic",
          planeOrigin: origin.toArray() as Vec3,
          planeNormal: frame.normal.toArray() as Vec3,
          imageRight: frame.right.toArray() as Vec3,
          imageUp: frame.up.toArray() as Vec3,
          viewCenter: frame.viewCenter.toArray() as Vec3,
          horizontalSpan: frame.horizontalSpan,
          verticalSpan: frame.verticalSpan,
          depthRange: frame.depthRange,
          metersPerPixel: frame.verticalSpan / height,
          sectionThickness: options.sectionThickness,
        },
        camera: cameraSnapshot,
        modelRevision: this.latestSnapshot.modelRevision,
        objectGeometrySignatures: focusedObjectGeometrySignatures(
          this.latestSnapshot,
          this.latestSnapshot.objects.map(({ id }) => id),
        ),
        visibility: structuredClone(this.latestSnapshot.visibility),
        fitEvaluation: this.latestSnapshot.fitEvaluation
          ? {
              evaluatedAt: this.latestSnapshot.fitEvaluation.evaluatedAt,
              modelRevision: this.latestSnapshot.fitEvaluation.modelRevision,
              targetGeometrySignatures: structuredClone(
                this.latestSnapshot.fitEvaluation.targetGeometrySignatures,
              ),
              accepted: this.latestSnapshot.fitEvaluation.accepted,
              tolerance: this.latestSnapshot.fitEvaluation.tolerance,
              focus: this.latestSnapshot.fitEvaluation.focus
                ? structuredClone(this.latestSnapshot.fitEvaluation.focus)
                : undefined,
            }
          : undefined,
        visibleObjects,
      };
    } finally {
      if (sectionContours) {
        this.scene.remove(sectionContours);
        disposeObject(sectionContours);
      }
      if (pointMaterial && previousPointSize !== undefined) {
        pointMaterial.size = previousPointSize;
      }
    }
  }

  discardPictureGeometry(pictureId: string): void {
    this.picturePointIds.delete(pictureId);
    this.picturePointGeometry.delete(pictureId);
  }

  querySourcePointIds(query: { volume?: SpatialVolume; exclusions?: SpatialVolume[]; pointIds?: number[]; regionId?: string; applyExclusions?: boolean }): number[] {
    if (!this.sourceAnalysisGeometry) {
      throw new Error("Exact source queries require resident geometry; progressive COPC exact selection is not supported.");
    }
    const region = query.regionId ? this.latestSnapshot.regions.find(region => region.id === query.regionId) : undefined;
    if (query.regionId && !region) {
      throw new Error(`Unknown region ${query.regionId}.`);
    }
    const items = regionElements(region?.membership);
    if (items.some(item => item.kind === "components" || item.kind === "mesh-face-mask")) {
      throw new Error("Point fitting requires source points/faces; use a separate region for CAD components.");
    }
    const exact = region?.membership && region.membership.kind !== "volume" ? sourceRegionPoints(region.membership, this.sourceAnalysisGeometry) : undefined;
    const explicit = query.pointIds ? new Set(query.pointIds) : undefined;
    const excluded = query.applyExclusions ? this.excludedSourcePoints(this.latestSnapshot.regions) : undefined;
    const volume = region?.volume ?? query.volume;
    const ids: number[] = [];
    this.forEachResidentPoint((id, point) => {
      if (explicit && !explicit.has(id)) {
        return;
      }
      if (exact && !pointRegionMaskHas(exact, id)) {
        return;
      }
      if (volume && !this.pointInsideVolume(point, volume)) {
        return;
      }
      if ((query.exclusions ?? []).some(volume => this.pointInsideVolume(point, volume))) {
        return;
      }
      if (query.applyExclusions && this.sourcePointExcluded(id, point, this.latestSnapshot.regions, excluded)) {
        return;
      }
      ids.push(id);
    });
    return ids;
  }

  exportPointCloudPositions(
    options: {
      maximumPoints?: number;
      volume?: SpatialVolume;
      exclusionVolumes?: SpatialVolume[];
      regionId?: string;
    } = {},
  ): {
    positions: Float32Array;
    sourcePointCount: number;
    eligiblePointCount: number;
  } {
    const maximumPoints = options.maximumPoints ?? 2_000_000;
    const residentPointCount = this.residentPointCount();
    if (residentPointCount === 0) {
      throw new Error("Load a point cloud before running Poisson reconstruction.");
    }
    if (!Number.isInteger(maximumPoints) || maximumPoints < 30) {
      throw new Error("The Poisson point limit must be at least 30.");
    }

    const sourcePointCount = residentPointCount;
    if (sourcePointCount < 30) {
      throw new Error(
        "Screened Poisson requires at least 30 scene points; choose a denser point cloud.",
      );
    }

    const selectedIds = new Set(this.querySourcePointIds({ volume: options.volume, exclusions: options.exclusionVolumes, regionId: options.regionId, applyExclusions: true }));
    const isEligible = (id: number): boolean => selectedIds.has(id);
    let eligiblePointCount = 0;
    this.forEachResidentPoint((pointId, point) => {
      if (isEligible(pointId)) {
        eligiblePointCount += 1;
      }
    });
    if (eligiblePointCount < 30) {
      throw new Error(
        options.volume
          ? "The selected region contains fewer than 30 active points after noise exclusions."
          : "Fewer than 30 active scene points remain after noise exclusions.",
      );
    }

    const sampleCount = Math.min(eligiblePointCount, maximumPoints);
    const exported = new Float32Array(sampleCount * 3);
    let eligibleIndex = 0;
    let sampleIndex = 0;
    let wantedEligibleIndex =
      sampleCount === eligiblePointCount
        ? 0
        : Math.floor(eligiblePointCount / (sampleCount * 2));
    this.forEachResidentPoint((pointId, point) => {
      if (sampleIndex >= sampleCount || !isEligible(pointId)) {
        return;
      }
      if (eligibleIndex !== wantedEligibleIndex) {
        eligibleIndex += 1;
        return;
      }
      exported[sampleIndex * 3] = point.x;
      exported[sampleIndex * 3 + 1] = point.y;
      exported[sampleIndex * 3 + 2] = point.z;
      sampleIndex += 1;
      eligibleIndex += 1;
      wantedEligibleIndex =
        sampleCount === eligiblePointCount
          ? sampleIndex
          : Math.min(
              eligiblePointCount - 1,
              Math.floor(
                ((sampleIndex + 0.5) * eligiblePointCount) / sampleCount,
              ),
            );
    });
    return {
      positions: exported,
      sourcePointCount,
      eligiblePointCount,
    };
  }

  exportIndexedPointCloudMesh(options: {
    volume: SpatialVolume;
    exclusionVolumes?: SpatialVolume[];
    membership?: PointRegionMembership;
  }): IndexedMeshExtraction | undefined {
    const geometry = this.sourceAnalysisGeometry;
    if (!geometry || !this.pointCloud) {
      if (this.progressivePointClouds.size > 0) {
        throw new Error("Exact mesh extraction is not supported for progressive COPC.");
      }
      throw new Error("Load a source mesh before reconstructing a region.");
    }
    const selected = options.membership && options.membership.kind !== "volume"
      ? sourceSelectionMasks(regionElements(options.membership), geometry) : undefined;
    const excluded = sourceSelectionMasks(this.latestSnapshot.regions.filter(region => region.mode === "exclude").flatMap(region => regionElements(region.membership)), geometry);
    this.pointCloud.updateMatrixWorld(true);
    return extractIndexedMesh(geometry, {
      volume: options.volume,
      exclusionVolumes: options.exclusionVolumes,
      matrixWorld: this.pointCloud.matrixWorld,
      faceMask: selected?.faces,
      excludedFaceMask: excluded.faces,

    });
  }

  fitScene(): void {
    const bounds = new Box3();
    bounds.expandByObject(this.sourceMeshGroup);
    bounds.expandByObject(this.cloudGroup);
    bounds.expandByObject(this.cadGroup);

    if (bounds.isEmpty()) {
      return;
    }

    const sphere = bounds.getBoundingSphere(new Sphere());
    const radius = Math.max(sphere.radius, 0.05);
    this.controls.target.copy(sphere.center);
    this.mainCamera.position.copy(sphere.center).add(
      new Vector3(-radius * 1.5, radius * 1.85, radius * 1.2),
    );
    this.mainCamera.near = Math.max(radius / 1_000, 0.01);
    this.mainCamera.far = Math.max(radius * 100, 1_000);
    this.mainCamera.updateProjectionMatrix();
    this.controls.update();

    this.droneCamera.far = Math.max(radius * 30, 500);
    this.droneCamera.updateProjectionMatrix();
  }

  countPointsInVolume(
    volume: SpatialVolume,
    exclusions: readonly SpatialVolume[] = [],
  ): { sourcePointCount: number; eligiblePointCount: number } {
    if (!this.hasPointCloud()) {
      return { sourcePointCount: 0, eligiblePointCount: 0 };
    }

    const excludedMask = this.excludedSourcePoints(this.latestSnapshot.regions);
    let sourcePointCount = 0;
    let eligiblePointCount = 0;
    this.forEachResidentPoint((pointId, point) => {
      if (this.pointInsideVolume(point, volume)) {
        sourcePointCount += 1;
        if (
          !this.sourcePointExcluded(pointId, point, this.latestSnapshot.regions, excludedMask) &&
          !exclusions.some((exclusion) =>
            this.pointInsideVolume(point, exclusion),
          )
        ) {
          eligiblePointCount += 1;
        }
      }
    });
    return { sourcePointCount, eligiblePointCount };
  }

  evaluateFit(
    options: FitEvaluationOptions = {},
    droneId?: string,
  ): FitEvaluationResult {
    const snapshot = this.engine.snapshot();
    const focus = this.fitFocus(droneId);
    const cloud = this.samplePointCloud(
      options.cloudSampleLimit ?? 30_000,
      snapshot.regions,
      focus?.volume,
      focus?.regionId,
    );
    return this.evaluateFitSample(cloud, options, focus, snapshot);
  }

  evaluateFitWithSample(
    cloud: PointCloudSample,
    options: FitEvaluationOptions = {},
    droneId?: string,
  ): FitEvaluationResult {
    const snapshot = this.engine.snapshot();
    return this.evaluateFitSample(
      cloud,
      options,
      this.fitFocus(droneId),
      snapshot,
    );
  }

  private fitFocus(droneId?: string): FitFocusScope | undefined {
    const drone = droneId ? this.engine.getDrone(droneId) : undefined;
    return drone?.focus
      ? {
          droneId: drone.id,
          ...structuredClone(drone.focus),
        }
      : undefined;
  }

  private evaluateFitSample(
    cloud: PointCloudSample,
    options: FitEvaluationOptions,
    focus: FitFocusScope | undefined,
    snapshot: CadgroundSnapshot,
  ): FitEvaluationResult {
    const analysis = evaluateFit(cloud, snapshot, options, focus);
    this.lastFitAnalysis = analysis;
    this.engine.setVisibility({
      residualHeatmap: analysis.result.options.showHeatmap,
    });
    this.engine.setFitEvaluation(analysis.result);
    return structuredClone(analysis.result);
  }

  pickViewportObject(clientX: number, clientY: number): ViewportObjectPick | undefined {
    if (!this.cadGroup.visible) {
      return undefined;
    }
    const bounds = this.elements.mainCanvas.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0 ||
        clientX < bounds.left || clientX >= bounds.right ||
        clientY < bounds.top || clientY >= bounds.bottom) {
      return undefined;
    }
    const droneView = this.latestSnapshot.viewportMode === "drone";
    const camera = droneView ? this.droneCamera : this.mainCamera;
    if (droneView) {
      this.setDroneCameraAspect(this.mainAspect);
    }
    camera.updateMatrixWorld(true);
    const focus = droneView ? this.selectedDroneFocus() : undefined;
    const focusedIds = this.focusedEntityIds(focus);
    // Only raycast CAD meshes: scan points and helper outlines are not objects.
    const entries = this.regionPickMeshes().filter(({ componentId }) =>
      componentId && (!focusedIds || focusedIds.has(componentId)),
    );
    const componentIds = new Map(entries.map(({ mesh, componentId }) => [mesh, componentId!]));
    const raycaster = new Raycaster();
    raycaster.setFromCamera(new Vector2(
      ((clientX - bounds.left) / bounds.width) * 2 - 1,
      -((clientY - bounds.top) / bounds.height) * 2 + 1,
    ), camera);
    for (const hit of raycaster.intersectObjects(entries.map(({ mesh }) => mesh), false)) {
      const mesh = hit.object as Mesh;
      const material = Array.isArray(mesh.material)
        ? mesh.material[hit.face!.materialIndex]!
        : mesh.material;
      const depth = -hit.point.clone().applyMatrix4(camera.matrixWorldInverse).z;
      if (!material.visible || material.opacity === 0 ||
          depth < camera.near || depth > camera.far ||
          material.clippingPlanes?.some(plane => plane.distanceToPoint(hit.point) < 0) ||
          (focus && !this.pointInsideVolume(hit.point, focus.volume))) {
        continue;
      }
      const id = componentIds.get(mesh)!;
      const component = this.latestSnapshot.shapes.find(item => item.id === id)
        ?? this.latestSnapshot.surfaces.find(item => item.id === id)
        ?? this.latestSnapshot.meshes.find(item => item.id === id);
      if (!component) {
        continue;
      }
      const owner = this.owningObject(id);
      return {
        objectId: owner?.id ?? id,
        name: owner?.name ?? component.name,
        componentName: owner && owner.name !== component.name ? component.name : undefined,
      };
    }
    return undefined;
  }

  pickObject(
    capture: RenderedCameraCapture,
    x: number,
    y: number,
  ): ObjectPickResult | undefined {
    const pixel = this.picturePixel(capture, x, y);
    const camera = this.cameraFromCapture(capture);
    const exactCloudPick = this.pointPickFromSnapshot(
      capture.pictureId,
      pixel[0],
      pixel[1],
      camera,
    );
    if (
      exactCloudPick &&
      capture.visibility.pointCloud &&
      !capture.visibility.cad
    ) {
      return {
        pictureId: capture.pictureId,
        pixel,
        objectId: "point-cloud",
        kind: "point-cloud",
        ...exactCloudPick,
      };
    }
    const raycaster = new Raycaster();
    const cloudRadius = this.pointCloudBounds
      ?.getBoundingSphere(new Sphere()).radius ?? 1;
    raycaster.params.Points = {
      threshold: pointPickThreshold(
        this.pointCloudBaseSize,
        cloudRadius,
      ),
    };
    raycaster.setFromCamera(
      new Vector2(
        (pixel[0] / capture.width) * 2 - 1,
        -(pixel[1] / capture.height) * 2 + 1,
      ),
      camera,
    );

    const manifest = new Map(
      capture.visibleObjects.map((observation) => [
        observation.id,
        observation,
      ]),
    );
    const roots: Object3D[] = this.cadGroup.visible
      ? [...this.cadGroup.children]
      : [];
    if (this.cloudGroup.visible) {
      roots.push(...this.pointCloudObjects());
    }
    for (const intersection of raycaster.intersectObjects(roots, true)) {
      const id = this.sceneObjectId(intersection.object);
      const observation = id ? manifest.get(id) : undefined;
      if (!id || !observation) {
        continue;
      }
      if (
        capture.focus &&
        !this.pointInsideVolume(intersection.point, capture.focus.volume)
      ) {
        continue;
      }
      if (id === "point-cloud" && exactCloudPick) {
        return {
          pictureId: capture.pictureId,
          pixel,
          objectId: id,
          kind: observation.kind,
          ...exactCloudPick,
        };
      }
      return {
        pictureId: capture.pictureId,
        pixel,
        objectId: id,
        kind: observation.kind,
        worldPoint: intersection.point.toArray() as Vec3,
        distance: intersection.distance,
      };
    }
    return undefined;
  }

  pickPicturePoint(
    capture: RenderedCameraCapture,
    x: number,
    y: number,
    searchRadius = 0,
  ): ObjectPickResult | undefined {
    if (!capture.visibility.pointCloud) {
      throw new Error(
        "Exact point picking requires a picture with the point layer visible.",
      );
    }
    if (
      !Number.isInteger(searchRadius) ||
      searchRadius < 0 ||
      searchRadius > 64
    ) {
      throw new Error("Point-pick search radius must be 0–64 pixels.");
    }
    let pixel = this.picturePixel(capture, x, y);
    let exactCloudPick = this.pointPickFromSnapshot(
      capture.pictureId,
      pixel[0],
      pixel[1],
      this.cameraFromCapture(capture),
    );
    if (!exactCloudPick && searchRadius > 0) {
      const snapshot = this.picturePointIds.get(capture.pictureId);
      const nearest = snapshot
        ? nearestVisiblePointPixel(
            snapshot.visiblePointIds,
            snapshot.visiblePixels,
            pixel,
            searchRadius,
          )
        : undefined;
      if (nearest) {
        pixel = nearest.pixel;
        exactCloudPick = this.pointPickFromSnapshot(
          capture.pictureId,
          pixel[0],
          pixel[1],
          this.cameraFromCapture(capture),
        );
      }
    }
    if (!exactCloudPick) {
      return undefined;
    }
    return {
      pictureId: capture.pictureId,
      pixel,
      objectId: "point-cloud",
      kind: "point-cloud",
      ...exactCloudPick,
    };
  }

  pickNearestVisiblePoint(
    capture: RenderedCameraCapture,
  ): ObjectPickResult {
    if (!capture.visibility.pointCloud) {
      throw new Error(
        "Nearest-visible point picking requires a picture with the point layer visible.",
      );
    }
    const snapshot = this.picturePointIds.get(capture.pictureId);
    if (!snapshot || !this.hasPointCloud()) {
      throw new Error(
        `Exact point geometry is unavailable for ${capture.pictureId}; take a new cloud-only picture.`,
      );
    }
    const camera = this.cameraFromCapture(capture);
    const orthographic = capture.projection?.kind === "orthographic";
    let best:
      | {
          pointId: number;
          visibleIndex: number;
          world: Vector3;
          local: Vector3;
          distance: number;
        }
      | undefined;
    for (
      let visibleIndex = 0;
      visibleIndex < snapshot.visiblePointIds.length;
      visibleIndex += 1
    ) {
      const pointId = snapshot.visiblePointIds[visibleIndex]!;
      const resolved = this.resolvePointCloudPoint(pointId);
      if (!resolved) {
        continue;
      }
      const world = resolved.worldPoint;
      const local = world.clone().applyMatrix4(camera.matrixWorldInverse);
      const distance = local.length();
      const rank = orthographic ? -local.z : distance;
      const bestRank = best
        ? orthographic
          ? -best.local.z
          : best.distance
        : Number.POSITIVE_INFINITY;
      if (
        !best ||
        rank < bestRank - 1e-12 ||
        (Math.abs(rank - bestRank) <= 1e-12 &&
          pointId < best.pointId)
      ) {
        best = { pointId, visibleIndex, world, local, distance };
      }
    }
    if (!best) {
      throw new Error(
        `Picture ${capture.pictureId} contains no visible cloud points.`,
      );
    }
    const pixel: Vec2 = [
      snapshot.visiblePixels[best.visibleIndex * 2]!,
      snapshot.visiblePixels[best.visibleIndex * 2 + 1]!,
    ];
    const depth = -best.local.z;
    return {
      pictureId: capture.pictureId,
      pixel,
      objectId: "point-cloud",
      kind: "point-cloud",
      pointId: best.pointId,
      worldPoint: best.world.toArray() as Vec3,
      cameraPoint: [best.local.x, best.local.y, depth],
      depth,
      distance: best.distance,
    };
  }

  private pointPickFromSnapshot(
    pictureId: string,
    pixelX: number,
    pixelY: number,
    camera: PictureCamera,
  ):
    | {
        pointId: number;
        worldPoint: Vec3;
        cameraPoint: Vec3;
        depth: number;
        distance: number;
      }
    | undefined {
    const snapshot = this.picturePointIds.get(pictureId);
    if (!snapshot || !this.hasPointCloud()) {
      return undefined;
    }
    const encodedId =
      snapshot.pointIds[pixelY * snapshot.width + pixelX] ?? 0;
    if (encodedId === 0) {
      return undefined;
    }

    const pointId = encodedId - 1;
    const resolved = this.resolvePointCloudPoint(pointId);
    if (!resolved) {
      return undefined;
    }
    const world = resolved.worldPoint;
    const local = world.clone().applyMatrix4(camera.matrixWorldInverse);
    const depth = -local.z;
    return {
      pointId,
      worldPoint: world.toArray() as Vec3,
      cameraPoint: [local.x, local.y, depth],
      depth,
      distance: world.distanceTo(camera.position),
    };
  }

  private picturePixel(
    capture: RenderedCameraCapture,
    x: number,
    y: number,
  ): Vec2 {
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      x >= capture.width ||
      y < 0 ||
      y >= capture.height
    ) {
      throw new Error(
        `Pixel must be inside the ${capture.width}×${capture.height} picture.`,
      );
    }
    return [
      clamp(Math.round(x), 0, capture.width - 1),
      clamp(Math.round(y), 0, capture.height - 1),
    ];
  }

  dispose(): void {
    cancelAnimationFrame(this.animationFrame);
    this.elements.mainCanvas.removeEventListener(
      "pointerdown",
      this.handleNavigationPointerDown,
      true,
    );
    this.elements.mainCanvas.removeEventListener(
      "wheel",
      this.handleNavigationWheel,
      true,
    );
    this.elements.mainCanvas.removeEventListener(
      "pointerdown",
      this.focusMainCanvas,
    );
    this.elements.mainCanvas.removeEventListener(
      "pointerdown",
      this.handleCameraLookPointerDown,
    );
    this.elements.mainCanvas.removeEventListener(
      "pointermove",
      this.handleCameraLookPointerMove,
    );
    this.elements.mainCanvas.removeEventListener(
      "pointerup",
      this.finishCameraLookDrag,
    );
    this.elements.mainCanvas.removeEventListener(
      "pointercancel",
      this.finishCameraLookDrag,
    );
    this.elements.mainCanvas.removeEventListener(
      "keydown",
      this.handleCameraKeyDown,
    );
    this.elements.mainCanvas.removeEventListener(
      "keyup",
      this.handleCameraKeyUp,
    );
    this.elements.mainCanvas.removeEventListener(
      "blur",
      this.clearCameraMoveKeys,
    );
    this.setDraftBoundingBox();
    this.clearRegionBrushPreview();
    this.clearRegionMembershipHighlight();
    this.viewportPointIdBuffer = undefined;
    this.clearPointHighlights();
    this.setSourceMesh();
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.mainRenderer.dispose();
    this.previewRenderer.dispose();
    this.captureRenderer.dispose();
    this.picturePointIds.clear();
    this.picturePointGeometry.clear();
  }

  private createRenderer(
    canvas: HTMLCanvasElement,
    preserveDrawingBuffer = false,
  ): WebGLRenderer {
    const renderer = new WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = "srgb";
    renderer.localClippingEnabled = true;
    return renderer;
  }

  private addEnvironment(): void {
    const ambient = new AmbientLight(0xffffff, 1.8);
    const key = new DirectionalLight(0xffffff, 2.1);
    key.position.set(6, -8, 12);
    const fill = new DirectionalLight(0xb9d5e2, 0.9);
    fill.position.set(-8, 5, 4);
    this.scene.add(ambient, key, fill);

    const grid = new GridHelper(40, 40, 0x9babb4, 0xd6dfe4);
    grid.rotation.x = Math.PI / 2;
    const gridMaterials = Array.isArray(grid.material)
      ? grid.material
      : [grid.material];
    for (const material of gridMaterials) {
      material.transparent = true;
      material.opacity = 0.72;
    }
    this.environmentGrid = grid;
    this.scene.add(grid);

    const axes = new AxesHelper(1.4);
    this.originVisual.add(axes);

    const originRing = new Mesh(
      new RingGeometry(0.12, 0.16, 32),
      new MeshStandardMaterial({
        color: 0xffb15a,
        emissive: 0x5b2600,
        side: 2,
      }),
    );
    originRing.position.z = 0.004;
    this.originVisual.add(originRing);
    this.originVisual.traverse((child) => child.layers.set(1));
    this.scene.add(this.originVisual);
  }

  private createDroneVisual(id: string): Group {
    const group = new Group();
    group.name = id;

    const shell = new MeshStandardMaterial({
      color: 0xff9d3d,
      roughness: 0.3,
      metalness: 0.55,
      emissive: 0x2f1300,
    });
    const dark = new MeshStandardMaterial({
        color: 0x43545e,
      roughness: 0.25,
      metalness: 0.8,
    });
    const lens = new MeshStandardMaterial({
      color: 0x69d6ff,
        emissive: 0x0d2c38,
      roughness: 0.1,
      metalness: 0.25,
    });

    const body = new Mesh(new SphereGeometry(0.23, 24, 16), shell);
    body.scale.set(1.15, 0.62, 1.4);
    group.add(body);

    const armPoints: Array<[Vector3, Vector3]> = [
      [new Vector3(-0.06, 0, -0.06), new Vector3(-0.44, 0, -0.42)],
      [new Vector3(0.06, 0, -0.06), new Vector3(0.44, 0, -0.42)],
      [new Vector3(-0.06, 0, 0.06), new Vector3(-0.44, 0, 0.42)],
      [new Vector3(0.06, 0, 0.06), new Vector3(0.44, 0, 0.42)],
    ];

    for (const [start, end] of armPoints) {
      const direction = end.clone().sub(start);
      const arm = new Mesh(
        new CylinderGeometry(0.025, 0.025, direction.length(), 10),
        dark,
      );
      arm.position.copy(start).add(end).multiplyScalar(0.5);
      arm.quaternion.setFromUnitVectors(
        new Vector3(0, 1, 0),
        direction.normalize(),
      );
      group.add(arm);

      const rotor = new Mesh(new TorusGeometry(0.17, 0.018, 8, 28), shell);
      rotor.position.copy(end);
      rotor.rotation.x = Math.PI / 2;
      group.add(rotor);

      const hub = new Mesh(new CylinderGeometry(0.045, 0.045, 0.055, 12), dark);
      hub.position.copy(end);
      group.add(hub);
    }

    const cameraBody = new Mesh(
      new CylinderGeometry(0.105, 0.13, 0.2, 20),
      dark,
    );
    cameraBody.rotation.x = -Math.PI / 2;
    cameraBody.position.z = -0.29;
    group.add(cameraBody);

    const cameraLens = new Mesh(new CylinderGeometry(0.072, 0.072, 0.015, 24), lens);
    cameraLens.rotation.x = -Math.PI / 2;
    cameraLens.position.z = -0.4;
    group.add(cameraLens);

    const directionGeometry = new BufferGeometry().setFromPoints([
      new Vector3(0, 0, -0.44),
      new Vector3(0, 0, -1.2),
    ]);
    group.add(
      new Line(
        directionGeometry,
        new LineBasicMaterial({
          color: 0x176f8c,
          transparent: true,
          opacity: 0.75,
        }),
      ),
    );

    group.traverse((child) => child.layers.set(1));
    return group;
  }

  private createFocusVisual(
    droneId: string,
    focus: DroneFocusState,
    selected: boolean,
  ): Group {
    const size = new Vector3()
      .fromArray(spatialVolumeHalfExtents(focus.volume))
      .multiplyScalar(2);
    const center = new Vector3().fromArray(
      spatialVolumeCenter(focus.volume),
    );
    const geometry = new BoxGeometry(size.x, size.y, size.z);
    const group = new Group();
    group.name = `focus:${droneId}`;
    group.position.copy(center);
    group.quaternion.setFromRotationMatrix(
      new Matrix4().makeBasis(
        ...spatialVolumeAxes(focus.volume).map((axis) =>
          new Vector3().fromArray(axis),
        ) as [Vector3, Vector3, Vector3],
      ),
    );
    group.userData.focusKey = JSON.stringify({ focus, selected });

    const mesh = new Mesh(
      geometry,
      new MeshStandardMaterial({
        color: selected ? 0x48bfd1 : 0x89a9b3,
        emissive: selected ? 0x082d34 : 0x17252a,
        transparent: true,
        opacity: selected ? 0.055 : 0.025,
        depthWrite: false,
        side: 2,
      }),
    );
    mesh.renderOrder = 1;
    group.add(mesh);
    const edges = new LineSegments(
      new EdgesGeometry(geometry),
      new LineBasicMaterial({
        color: selected ? 0x1595ad : 0x718892,
        transparent: true,
        opacity: selected ? 0.95 : 0.55,
      }),
    );
    edges.renderOrder = 3;
    group.add(edges);
    group.traverse((child) => child.layers.set(1));
    return group;
  }

  private syncDrone(snapshot: CadgroundSnapshot): void {
    const drones =
      snapshot.drones && snapshot.drones.length > 0
        ? snapshot.drones
        : [
            {
              id: "drone-1",
              name: "Drone 01",
              camera: snapshot.camera,
            },
          ];
    const droneIds = new Set(drones.map(({ id }) => id));
    for (const [id, visual] of this.droneVisuals) {
      if (droneIds.has(id)) {
        continue;
      }
      this.scene.remove(visual);
      disposeObject(visual);
      this.droneVisuals.delete(id);
    }
    for (const [id, visual] of this.focusVisuals) {
      if (droneIds.has(id)) {
        continue;
      }
      this.scene.remove(visual);
      disposeObject(visual);
      this.focusVisuals.delete(id);
    }
    for (const drone of drones) {
      let visual = this.droneVisuals.get(drone.id);
      if (!visual) {
        visual = this.createDroneVisual(drone.id);
        visual.scale.setScalar(this.droneHelperScale);
        this.droneVisuals.set(drone.id, visual);
        this.scene.add(visual);
      }
    }

    const selectedDrone =
      drones.find(({ id }) => id === snapshot.selectedDroneId) ?? drones[0]!;
    this.selectedDroneId = selectedDrone.id;
    const overviewControlsEnabled =
      !this.regionBrushInteractionActive &&
      (snapshot.viewportMode ?? "overview") === "overview";
    if (!overviewControlsEnabled) {
      this.cameraLookDrag = undefined;
      this.clearCameraMoveKeys();
    }
    this.controls.enabled = overviewControlsEnabled;

    for (const drone of drones) {
      const existing = this.focusVisuals.get(drone.id);
      const showFocusHelper =
        drone.id === selectedDrone.id &&
        snapshot.selectedObjectId === undefined;
      if (!drone.focus || !showFocusHelper) {
        if (existing) {
          this.scene.remove(existing);
          disposeObject(existing);
          this.focusVisuals.delete(drone.id);
        }
        continue;
      }
      const key = JSON.stringify({
        focus: drone.focus,
        selected: true,
      });
      if (existing?.userData.focusKey === key) {
        continue;
      }
      if (existing) {
        this.scene.remove(existing);
        disposeObject(existing);
      }
      const visual = this.createFocusVisual(
        drone.id,
        drone.focus,
        true,
      );
      this.focusVisuals.set(drone.id, visual);
      this.scene.add(visual);
    }

    for (const drone of drones) {
      if (drone.id === selectedDrone.id) {
        continue;
      }
      const visual = this.droneVisuals.get(drone.id);
      visual?.position.fromArray(drone.camera.position);
      visual?.quaternion.fromArray(drone.camera.orientation).normalize();
      visual?.updateMatrixWorld(true);
    }

    const { position, orientation } = selectedDrone.camera;
    const toPosition = new Vector3().fromArray(position);
    const toOrientation = new Quaternion().fromArray(orientation).normalize();

    if (!this.hasSyncedDrone) {
      this.hasSyncedDrone = true;
      this.applyDronePose(toPosition, toOrientation);
      return;
    }

    const target = this.droneTransition;
    if (
      target &&
      target.toPosition.distanceToSquared(toPosition) < 1e-12 &&
      Math.abs(target.toOrientation.dot(toOrientation)) > 1 - 1e-12
    ) {
      return;
    }

    if (
      this.droneCamera.position.distanceToSquared(toPosition) < 1e-12 &&
      Math.abs(this.droneCamera.quaternion.dot(toOrientation)) > 1 - 1e-12
    ) {
      this.droneTransition = undefined;
      this.applyDronePose(toPosition, toOrientation);
      return;
    }

    this.droneTransition = {
      startedAt: performance.now(),
      fromPosition: this.droneCamera.position.clone(),
      toPosition,
      fromOrientation: this.droneCamera.quaternion.clone(),
      toOrientation,
    };
  }

  private updateDroneTransition(now: number): void {
    const transition = this.droneTransition;
    if (!transition) {
      return;
    }

    const progress = clamp(
      (now - transition.startedAt) / DRONE_TRANSITION_MS,
      0,
      1,
    );
    const eased = easeInOutCubic(progress);
    const position = transition.fromPosition
      .clone()
      .lerp(transition.toPosition, eased);
    const orientation = transition.fromOrientation
      .clone()
      .slerp(transition.toOrientation, eased);
    this.applyDronePose(position, orientation);

    if (progress === 1) {
      this.droneTransition = undefined;
    }
  }

  private finishDroneTransition(): void {
    if (!this.droneTransition) {
      return;
    }
    this.applyDronePose(
      this.droneTransition.toPosition,
      this.droneTransition.toOrientation,
    );
    this.droneTransition = undefined;
  }

  private applyDronePose(
    position: Vector3,
    orientation: Quaternion,
  ): void {
    this.droneCamera.position.copy(position);
    this.droneCamera.quaternion.copy(orientation);
    this.droneCamera.updateMatrixWorld(true);

    const visual = this.droneVisuals.get(this.selectedDroneId);
    visual?.position.copy(position);
    visual?.quaternion.copy(orientation);
    visual?.updateMatrixWorld(true);
  }

  private syncCad(
    shapes: ShapeState[],
    surfaces: SurfaceState[],
    meshes: MeshState[],
    objects: SceneObjectState[],
    regions: PointRegionState[],
  ): void {
    const selectedRegion = regions.find(
      ({ id }) => id === this.latestSnapshot.selectedObjectId,
    );
    const activeRegionId = selectedRegion?.id;
    const renderKey = JSON.stringify({
      modelRevision: this.latestSnapshot.modelRevision,
      selectedObjectId: this.latestSnapshot.selectedObjectId,
      activeRegionId,
      residualHeatmap: this.latestSnapshot.visibility.residualHeatmap,
      fitEvaluation: this.latestSnapshot.fitEvaluation?.evaluatedAt,
      appearance: {
        shapes: shapes.map(({ id, color, visible }) => ({
          id,
          color,
          visible,
        })),
        surfaces: surfaces.map(({ id, color, visible }) => ({
          id,
          color,
          visible,
        })),
        meshes: meshes.map(({ id, color, visible }) => ({
          id,
          color,
          visible,
        })),
        objects,
      },
      regions,
    });
    if (renderKey === this.cadRenderKey) {
      return;
    }
    this.cadRenderKey = renderKey;
    for (const child of [...this.cadGroup.children]) {
      this.cadGroup.remove(child);
      disposeObject(child);
    }

    for (const shape of shapes) {
      if (this.objectIsVisible(shape.id, shape.visible)) {
        this.cadGroup.add(this.createShapeVisual(shape));
      }
    }
    for (const surface of surfaces) {
      if (this.objectIsVisible(surface.id, surface.visible)) {
        this.cadGroup.add(this.createSurfaceVisual(surface));
      }
    }
    for (const mesh of meshes) {
      if (this.objectIsVisible(mesh.id, mesh.visible)) {
        this.cadGroup.add(this.createMeshVisual(mesh));
      }
    }
    const activeRegion = regions.find(({ id }) => id === activeRegionId);
    if (activeRegion) {
      this.cadGroup.add(this.createRegionVisual(activeRegion));
    }
  }

  private createShapeVisual(shape: ShapeState): Group {
    const selected = this.objectIsSelected(shape.id);
    const clippingPlanes = shape.cut ? [this.cutPlane(shape)] : [];
    const group = new Group();
    group.name = shape.id;
    group.position.fromArray(shape.position);
    if (shape.kind === "box" && shape.rotation) {
      group.rotation.set(
        shape.rotation[0] * Math.PI / 180,
        shape.rotation[1] * Math.PI / 180,
        shape.rotation[2] * Math.PI / 180,
        "XYZ",
      );
    }

    let geometry: BufferGeometry;
    if (shape.kind === "sphere") {
      const { radius } = shape.parameters as { radius: number };
      geometry = new SphereGeometry(radius, 48, 32);
    } else if (shape.kind === "box") {
      const { size } = shape.parameters as { size: [number, number, number] };
      geometry = new BoxGeometry(...size);
    } else {
      const { radius, height } = shape.parameters as {
        radius: number;
        height: number;
      };
      geometry = new CylinderGeometry(radius, radius, height, 48);
      geometry.rotateX(Math.PI / 2);
    }

    const fitColor = this.entityFitColor(
      shape.id,
      this.objectColor(shape.id, shape.color),
    );
    const material = new MeshStandardMaterial({
      color: fitColor,
      emissive: selected ? 0x5a2600 : 0x281000,
      roughness: 0.38,
      metalness: 0.18,
      transparent: true,
      opacity: selected ? 0.66 : 0.52,
      depthWrite: false,
      clippingPlanes,
      side: 2,
    });
    const mesh = new Mesh(geometry, material);
    mesh.renderOrder = 2;
    group.add(mesh);

    const edgeMaterial = new LineBasicMaterial({
      color: fitColor,
      transparent: true,
      opacity: selected ? 0.95 : 0.68,
      clippingPlanes,
    });
    const edges = new LineSegments(new EdgesGeometry(geometry, 18), edgeMaterial);
    edges.renderOrder = 3;
    group.add(edges);
    return group;
  }

  private cutPlane(shape: ShapeState): Plane {
    const cut = shape.cut;
    if (!cut) {
      throw new Error("Cannot create a clipping plane without a cut.");
    }

    return cut.keep === "above"
      ? new Plane(new Vector3(0, 0, 1), -cut.z)
      : new Plane(new Vector3(0, 0, -1), cut.z);
  }

  private createSurfaceVisual(surface: SurfaceState): Group {
    const selected = this.objectIsSelected(surface.id);
    const group = new Group();
    group.name = surface.id;
    group.position.fromArray(surface.frame.origin);
    const [rotationX, rotationY, rotationZ] = surface.frame.rotation;
    group.rotation.set(
      rotationX * Math.PI / 180,
      rotationY * Math.PI / 180,
      rotationZ * Math.PI / 180,
    );

    const [uMin, uMax] = surface.domain.u;
    const [vMin, vMax] = surface.domain.v;
    let geometry: BufferGeometry;
    if (surface.kind === "plane") {
      const tessellation = triangulatePlanarSurface(
        planarBoundaryForSurface(surface),
      );
      geometry = new BufferGeometry();
      geometry.setAttribute(
        "position",
        new Float32BufferAttribute(
          tessellation.vertices.flatMap(([u, v]) => [u, v, 0]),
          3,
        ),
      );
      geometry.setIndex(tessellation.triangles.flat());
      geometry.computeVertexNormals();
    } else if (surface.kind === "cylinder") {
      const { radius } = surface.parameters as { radius: number };
      geometry = new CylinderGeometry(
        radius,
        radius,
        vMax - vMin,
        64,
        1,
        true,
        uMin + Math.PI / 2,
        uMax - uMin,
      );
      geometry.translate(0, (vMin + vMax) / 2, 0);
      geometry.rotateX(Math.PI / 2);
    } else if (surface.kind === "sphere") {
      const { radius } = surface.parameters as { radius: number };
      geometry = new SphereGeometry(
        radius,
        64,
        32,
        uMin + Math.PI,
        uMax - uMin,
        Math.PI / 2 - vMax,
        vMax - vMin,
      );
      geometry.rotateX(Math.PI / 2);
    } else {
      const tessellation = tessellateBsplineSurface(surface, 48, 48);
      geometry = new BufferGeometry();
      geometry.setAttribute(
        "position",
        new Float32BufferAttribute(tessellation.vertices.flat(), 3),
      );
      geometry.setIndex(tessellation.faces.flatMap((face) => [
        face[0]!,
        face[1]!,
        face[2]!,
        face[0]!,
        face[2]!,
        face[3]!,
      ]));
      geometry.computeVertexNormals();
    }

    const fitColor = this.entityFitColor(
      surface.id,
      this.objectColor(surface.id, surface.color),
    );
    const material = new MeshStandardMaterial({
      color: fitColor,
      emissive: selected ? 0x0c3b43 : 0x06272d,
      roughness: 0.34,
      metalness: 0.12,
      transparent: true,
      opacity: selected ? 0.58 : 0.4,
      depthWrite: false,
      side: 2,
    });
    const mesh = new Mesh(geometry, material);
    mesh.renderOrder = 2;
    group.add(mesh);

    const edges = new LineSegments(
      new EdgesGeometry(geometry, 14),
      new LineBasicMaterial({
        color: fitColor,
        transparent: true,
        opacity: selected ? 0.95 : 0.78,
      }),
    );
    edges.renderOrder = 3;
    group.add(edges);
    return group;
  }

  private createMeshVisual(meshState: MeshState): Group {
    const selected = this.objectIsSelected(meshState.id);
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(meshState.vertices.flat(), 3),
    );
    const indices: number[] = [];
    const faceIds: number[] = [];
    const hiddenFaces = this.hiddenMeshFaces(meshState);
    for (const [faceId, face] of meshState.faces.entries()) {
      if (hiddenFaces.has(faceId)) {
        continue;
      }
      for (const triangle of meshFaceTriangles(meshState.vertices, face)) {
        indices.push(...triangle);
        faceIds.push(faceId);
      }
    }
    geometry.setIndex(indices);
    geometry.userData.regionMeshFaceIds = faceIds;
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    const fitColor = this.entityFitColor(
      meshState.id,
      this.objectColor(meshState.id, meshState.color),
    );
    const group = new Group();
    group.name = meshState.id;
    const mesh = new Mesh(
      geometry,
      new MeshStandardMaterial({
        color: fitColor,
        emissive: selected ? 0x0c3b43 : 0x06272d,
        roughness: 0.38,
        metalness: 0.08,
        transparent: true,
        opacity: selected ? 0.64 : 0.48,
        depthWrite: false,
        side: 2,
      }),
    );
    mesh.renderOrder = 2;
    group.add(mesh);

    if (meshState.faces.length <= DENSE_MESH_EDGE_FACE_LIMIT) {
      const edges = new LineSegments(
        new EdgesGeometry(geometry, 18),
        new LineBasicMaterial({
          color: fitColor,
          transparent: true,
          opacity: selected ? 1 : 0.78,
        }),
      );
      edges.renderOrder = 3;
      group.add(edges);
    }
    return group;
  }

  private createRegionVisual(region: PointRegionState): Group {
    const selected = region.id === this.latestSnapshot.selectedObjectId;
    const excluded = region.mode === "exclude";
    const size = new Vector3()
      .fromArray(spatialVolumeHalfExtents(region.volume))
      .multiplyScalar(2);
    const center = new Vector3().fromArray(
      spatialVolumeCenter(region.volume),
    );
    const geometry = new BoxGeometry(size.x, size.y, size.z);
    const group = new Group();
    group.name = region.id;
    group.userData.regionHelper = true;
    group.position.copy(center);
    group.quaternion.setFromRotationMatrix(
      new Matrix4().makeBasis(
        ...spatialVolumeAxes(region.volume).map((axis) =>
          new Vector3().fromArray(axis),
        ) as [Vector3, Vector3, Vector3],
      ),
    );

    const mesh = new Mesh(
      geometry,
      new MeshStandardMaterial({
        color: excluded
          ? selected ? 0xf28b82 : 0xd64c45
          : selected ? 0x67d5e5 : 0x1595ad,
        emissive: excluded
          ? selected ? 0x4a1714 : 0x2f0d0b
          : selected ? 0x0c3b43 : 0x031c22,
        transparent: true,
        opacity: excluded
          ? selected ? 0.22 : 0.12
          : selected ? 0.18 : 0.08,
        depthWrite: false,
        side: 2,
      }),
    );
    mesh.renderOrder = 2;
    group.add(mesh);

    const edges = new LineSegments(
      new EdgesGeometry(geometry),
      new LineBasicMaterial({
        color: excluded
          ? selected ? 0xffd6d2 : 0xd64c45
          : selected ? 0xd7f8fc : 0x1595ad,
        transparent: true,
        opacity: selected ? 1 : 0.78,
      }),
    );
    edges.renderOrder = 3;
    group.add(edges);
    return group;
  }

  private syncPointCloudSelection(
    snapshot = this.latestSnapshot,
  ): void {
    if (!this.pointCloudMaterial) {
      return;
    }
    const material = this.pointCloudMaterial;
    const selected = snapshot.selectedObjectId === "point-cloud";
    material.size = this.pointCloudBaseSize * (selected ? 1.35 : 1);
    material.opacity = selected ? 1 : this.pointCloudSourcePointCount < 1_000
      ? 1
      : 0.94;
    material.needsUpdate = true;
  }

  private syncSurfaceEvidence(snapshot: CadgroundSnapshot): void {
    if (!this.hasPointCloud()) {
      return;
    }
    const entries = this.surfaceEvidenceEntries(snapshot);
    const renderKey = JSON.stringify(
      entries.map((entry) => ({
        id: entry.id,
        color: entry.color,
        pointCount: entry.pointIds.length,
        firstPointId: entry.pointIds[0],
        lastPointId: entry.pointIds.at(-1),
      })),
    );
    if (renderKey === this.surfaceEvidenceRenderKey) {
      return;
    }

    this.clearSurfaceEvidenceHighlight();
    this.surfaceEvidenceRenderKey = renderKey;
    if (entries.length === 0) {
      return;
    }

    const highlightedPoints = new Map<number, Color>();
    for (const entry of entries) {
      const color = this.brightSurfaceEvidenceColor(entry.color);
      for (const pointId of entry.pointIds) {
        if (pointId >= this.pointCloudSourcePointCount) {
          throw new Error(
            `Object ${entry.id} surface evidence point ${pointId} exceeds the loaded point cloud.`,
          );
        }
        highlightedPoints.set(pointId, color);
      }
    }

    const positions: number[] = [];
    const colors: number[] = [];
    for (const [pointId, color] of highlightedPoints) {
      const resolved = this.resolvePointCloudPoint(pointId);
      if (!resolved) {
        continue;
      }
      const local = this.cloudGroup.worldToLocal(resolved.worldPoint.clone());
      positions.push(local.x, local.y, local.z);
      colors.push(color.r, color.g, color.b);
    }
    if (positions.length === 0) {
      return;
    }

    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(Float32Array.from(positions), 3),
    );
    geometry.setAttribute(
      "color",
      new Float32BufferAttribute(Float32Array.from(colors), 3),
    );
    const material = new PointsMaterial({
      color: 0xffffff,
      size: this.pointCloudBaseSize * SURFACE_EVIDENCE_POINT_SCALE,
      sizeAttenuation: true,
      transparent: true,
      opacity: 1,
      vertexColors: true,
      depthTest: true,
      depthWrite: false,
    });
    const highlight = new Points(geometry, material);
    highlight.name = "object-surface-evidence";
    highlight.frustumCulled = false;
    highlight.renderOrder = 100;
    highlight.layers.set(SURFACE_EVIDENCE_HIGHLIGHT_LAYER);
    highlight.visible = this.surfaceEvidenceVisible;
    this.cloudGroup.add(highlight);
    this.surfaceEvidenceHighlight = highlight;
  }

  private syncPointRegionMembership(snapshot: CadgroundSnapshot): void {
    const region = snapshot.regions.find(({ id }) => id === snapshot.selectedObjectId);
    this.drawRegionHighlight(this.regionDraftMembership ?? region?.membership);
  }

  private clearRegionMembershipHighlight(): void {
    if (this.regionMembershipHighlight) {
      this.cloudGroup.remove(this.regionMembershipHighlight);
      this.regionMembershipHighlight.geometry.dispose();
      (this.regionMembershipHighlight.material as PointsMaterial).dispose();
    }
    this.regionMembershipHighlight = undefined;
    this.regionMembershipRegionId = undefined;
    this.regionMembershipData = undefined;
  }

  getSurfaceEvidenceVisible(): boolean {
    return this.surfaceEvidenceVisible;
  }

  setSurfaceEvidenceVisible(visible: boolean): void {
    this.surfaceEvidenceVisible = visible;
    if (this.surfaceEvidenceHighlight) {
      this.surfaceEvidenceHighlight.visible = visible;
    }
  }

  private surfaceEvidenceEntries(
    snapshot: CadgroundSnapshot,
  ): SurfaceEvidenceEntry[] {
    const objects = new Map(
      snapshot.objects.map((object) => [object.id, object]),
    );
    const visible = (object: SceneObjectState): boolean => {
      let current: SceneObjectState | undefined = object;
      while (current) {
        if (!current.visible) {
          return false;
        }
        current = current.parentObjectId
          ? objects.get(current.parentObjectId)
          : undefined;
      }
      return true;
    };
    return snapshot.objects.flatMap((object) => {
      const extraction = object.surfaceExtraction;
      if (
        !visible(object) ||
        extraction?.status !== "ready"
      ) {
        return [];
      }
      return [
        {
          id: object.id,
          color: object.color,
          pointIds: extraction.pointIds,
        },
      ];
    });
  }

  private brightSurfaceEvidenceColor(value: string): Color {
    const color = new Color(value);
    const hsl = { h: 0, s: 0, l: 0 };
    color.getHSL(hsl);
    color.setHSL(
      hsl.h,
      Math.max(hsl.s, 0.85),
      Math.max(hsl.l, 0.6),
    );
    return color;
  }

  private clearSurfaceEvidenceHighlight(): void {
    if (!this.surfaceEvidenceHighlight) {
      return;
    }
    this.cloudGroup.remove(this.surfaceEvidenceHighlight);
    this.surfaceEvidenceHighlight.geometry.dispose();
    (
      this.surfaceEvidenceHighlight.material as PointsMaterial
    ).dispose();
    this.surfaceEvidenceHighlight = undefined;
  }

  private syncVisibility(snapshot: CadgroundSnapshot): void {
    this.syncSourceVisibility(snapshot);
    this.sourceMeshGroup.visible = snapshot.visibility.sourceMesh === true;
    this.cloudGroup.visible = snapshot.visibility.pointCloud;
    this.cadGroup.visible = snapshot.visibility.cad;
  }

  private syncFitHeatmap(snapshot: CadgroundSnapshot): void {
    const evaluation = snapshot.fitEvaluation;
    if (!snapshot.visibility.residualHeatmap || !evaluation) {
      this.applyPointExclusionColors(snapshot.regions);
      return;
    }
    const current = this.lastFitAnalysis?.result;
    if (
      current?.evaluatedAt === evaluation.evaluatedAt &&
      current.modelRevision === evaluation.modelRevision
    ) {
      this.applyPointResidualColors(this.lastFitAnalysis!);
      return;
    }
    const key = `${evaluation.evaluatedAt}:${evaluation.modelRevision}`;
    if (this.pendingFitEvaluation === key) {
      return;
    }
    this.pendingFitEvaluation = key;
    queueMicrotask(() => {
      try {
        const latest = this.engine.snapshot();
        if (
          !latest.fitEvaluation ||
          latest.fitEvaluation.evaluatedAt !== evaluation.evaluatedAt ||
          latest.fitEvaluation.modelRevision !== evaluation.modelRevision
        ) {
          return;
        }
        const analysis = evaluateFit(
          this.samplePointCloud(
            latest.fitEvaluation.options.cloudSampleLimit,
            latest.regions,
            latest.fitEvaluation.focus?.volume,
            latest.fitEvaluation.focus?.regionId,
          ),
          latest,
          latest.fitEvaluation.options,
          latest.fitEvaluation.focus,
        );
        this.lastFitAnalysis = {
          ...analysis,
          result: structuredClone(latest.fitEvaluation),
        };
        this.applyPointResidualColors(this.lastFitAnalysis);
        this.syncCad(
          latest.shapes,
          latest.surfaces,
          latest.meshes,
          latest.objects,
          latest.regions,
        );
      } finally {
        if (this.pendingFitEvaluation === key) {
          this.pendingFitEvaluation = undefined;
        }
      }
    });
  }

  private samplePointCloud(
    limit: number,
    regions: PointRegionState[],
    focusVolume?: SpatialVolume,
    focusRegionId?: string,
  ): PointCloudSample {
    const residentPointCount = this.residentPointCount();
    if (residentPointCount === 0) {
      throw new Error("Fit evaluation requires a loaded point cloud.");
    }
    const exclusions = regions.filter(
      (region) => region.mode === "exclude",
    );
    const excludedPointsMask = this.excludedSourcePoints(regions);
    const focusedRegion = regions.find(region => region.id === focusRegionId);
    const focusMask = focusedRegion?.membership && focusedRegion.membership.kind !== "volume" && this.sourceAnalysisGeometry
      ? sourceRegionPoints(focusedRegion.membership, this.sourceAnalysisGeometry) : undefined;
    const excludedFaces = this.sourceAnalysisGeometry ? sourceSelectionMasks(exclusions.flatMap(region => regionElements(region.membership)), this.sourceAnalysisGeometry).faces : undefined;
    const selectedFaces = focusedRegion?.membership && focusedRegion.membership.kind !== "volume" && this.sourceAnalysisGeometry
      ? sourceSelectionMasks(regionElements(focusedRegion.membership), this.sourceAnalysisGeometry).faces : undefined;
    const meshSource = this.sourceMesh ??
      (this.sourceAnalysisGeometry?.getIndex() ? new Mesh(this.sourceAnalysisGeometry) : undefined);
    let supportMesh: ReturnType<typeof sourceMeshSupport> | undefined;
    if (meshSource) {
      const volumes = regionVolumeExclusions(exclusions).map(region => region.volume);
      const scope = JSON.stringify({ focusVolume, exclusions, membership: focusedRegion?.membership });
      if (
        this.fitSourceMesh?.source !== meshSource ||
        this.fitSourceMesh.scope !== scope
      ) {
        this.fitSourceMesh = {
          source: meshSource,
          scope,
          index: sourceMeshSupport(meshSource, focusVolume, volumes, faceId => (!excludedFaces || !pointRegionMaskHas(excludedFaces, faceId)) && (!selectedFaces || pointRegionMaskHas(selectedFaces, faceId))),
        };
      }
      supportMesh = this.fitSourceMesh.index;
    }
    const activePoints: Array<{ pointId: number; world: Vec3 }> = [];
    const minimum = new Vector3(
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    );
    const maximum = new Vector3(
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    );
    let excludedPoints = 0;
    let outsideFocusPoints = 0;
    this.forEachResidentPoint((pointId, point) => {
      if (this.sourcePointExcluded(pointId, point, regions, excludedPointsMask)) {
        excludedPoints += 1;
        return;
      }
      if ((focusVolume && !this.pointInsideVolume(point, focusVolume)) || (focusMask && !pointRegionMaskHas(focusMask, pointId))) {
        outsideFocusPoints += 1;
        return;
      }
      activePoints.push({ pointId, world: point.toArray() as Vec3 });
      minimum.min(point);
      maximum.max(point);
    });
    if (activePoints.length === 0) {
      throw new Error(
        focusVolume
          ? "The drone focus contains no active cloud points."
          : "Point exclusions remove the entire cloud; restore at least one region before evaluating fit.",
      );
    }

    const sampleCount = Math.min(
      activePoints.length,
      Math.max(1, Math.floor(limit)),
    );
    const supportCount = Math.min(
      activePoints.length,
      Math.max(sampleCount, 100_000),
    );
    const span = maximum.clone().sub(minimum);
    const longestSpan = Math.max(span.x, span.y, span.z, 1e-12);
    const gridResolution = 32;
    const cellsPerAxis = [
      Math.max(1, Math.round(gridResolution * span.x / longestSpan)),
      Math.max(1, Math.round(gridResolution * span.y / longestSpan)),
      Math.max(1, Math.round(gridResolution * span.z / longestSpan)),
    ] as const;
    const cellKey = (candidate: Vector3): number => {
      const coordinates = [candidate.x, candidate.y, candidate.z];
      const minima = [minimum.x, minimum.y, minimum.z];
      const spans = [span.x, span.y, span.z];
      const indices = coordinates.map((coordinate, axis) =>
        spans[axis]! <= 1e-12
          ? 0
          : Math.min(
              cellsPerAxis[axis]! - 1,
              Math.floor(
                ((coordinate - minima[axis]!) / spans[axis]!) *
                  cellsPerAxis[axis]!,
              ),
            ),
      );
      return (
        indices[0]! +
        indices[1]! * gridResolution +
        indices[2]! * gridResolution * gridResolution
      );
    };
    interface SamplingCell {
      key: number;
      count: number;
      quota: number;
      seen: number;
      taken: number;
    }
    const cells = new Map<number, SamplingCell>();
    const point = new Vector3();
    for (const active of activePoints) {
      point.fromArray(active.world);
      const key = cellKey(point);
      const cell = cells.get(key) ?? {
        key,
        count: 0,
        quota: 0,
        seen: 0,
        taken: 0,
      };
      cell.count += 1;
      cells.set(key, cell);
    }
    let remaining = sampleCount;
    let eligible = [...cells.values()].sort(
      (left, right) => left.key - right.key,
    );
    while (remaining > 0 && eligible.length > 0) {
      const share = Math.max(1, Math.floor(remaining / eligible.length));
      const next: SamplingCell[] = [];
      for (const cell of eligible) {
        if (remaining === 0) {
          break;
        }
        const available = cell.count - cell.quota;
        const allocation = Math.min(share, available, remaining);
        cell.quota += allocation;
        remaining -= allocation;
        if (cell.quota < cell.count) {
          next.push(cell);
        }
      }
      eligible = next;
    }
    const points: Vec3[] = [];
    const supportPoints: Vec3[] = [];
    const sourceIndices: number[] = [];
    let activeOffset = 0;
    for (const active of activePoints) {
      point.fromArray(active.world);
      activeOffset += 1;
      const expectedSupportPoints = Math.floor(
        activeOffset * supportCount / activePoints.length,
      );
      if (expectedSupportPoints > supportPoints.length) {
        supportPoints.push(point.toArray() as Vec3);
      }
      const cell = cells.get(cellKey(point))!;
      cell.seen += 1;
      const expectedTaken = Math.floor(
        cell.seen * cell.quota / cell.count,
      );
      if (expectedTaken <= cell.taken) {
        continue;
      }
      cell.taken += 1;
      points.push(point.toArray() as Vec3);
      sourceIndices.push(active.pointId);
    }
    return {
      points,
      supportPoints,
      supportMesh,
      sourceIndices,
      totalPoints: residentPointCount,
      samplingStrategy: "voxel-balanced",
      occupiedCells: cells.size,
      activePoints: activePoints.length,
      excludedPoints,
      outsideFocusPoints: focusVolume ? outsideFocusPoints : undefined,
      exclusionRegions: exclusions.map((region) => ({
        id: region.id,
        pointCount: region.sourcePointCount,
        reason: region.reason ?? "No reason recorded",
      })),
    };
  }

  private pointInsideRegion(
    point: Vector3,
    region: PointRegionState,
  ): boolean {
    return this.pointInsideVolume(point, region.volume);
  }

  private pointInsideVolume(
    point: Vector3,
    volume: SpatialVolume,
  ): boolean {
    return pointInsideSpatialVolume(
      point.toArray() as Vec3,
      volume,
    );
  }

  private copyPointColors(geometry: BufferGeometry): Float32Array {
    const colors = geometry.getAttribute("color");
    const copied = new Float32Array(colors.count * 3);
    for (let index = 0; index < colors.count; index += 1) {
      copied[index * 3] = colors.getX(index);
      copied[index * 3 + 1] = colors.getY(index);
      copied[index * 3 + 2] = colors.getZ(index);
    }
    return copied;
  }

  private originalColorsForPoint(point: Points): Float32Array | undefined {
    if (point === this.pointCloud) {
      return this.originalPointColors;
    }
    const key = point.userData.copcNodeKey;
    return typeof key === "string"
      ? this.progressiveOriginalPointColors.get(key)
      : undefined;
  }

  private restorePointColors(): void {
    if (!this.pointCloudMaterial || !this.hasPointCloud()) {
      return;
    }
    if (this.pointColorMode === "original") {
      return;
    }
    let hasOriginalColors = false;
    for (const point of this.pointCloudObjects()) {
      const original = this.originalColorsForPoint(point);
      if (original) {
        point.geometry.setAttribute(
          "color",
          new Float32BufferAttribute(original.slice(), 3),
        );
        hasOriginalColors = true;
      } else {
        point.geometry.deleteAttribute("color");
      }
    }
    this.pointCloudMaterial.vertexColors = hasOriginalColors;
    this.pointCloudMaterial.color.set(
      hasOriginalColors ? 0xffffff : 0x176584,
    );
    this.pointCloudMaterial.needsUpdate = true;
    this.pointColorMode = "original";
  }

  private applyPointExclusionColors(
    regions: PointRegionState[],
  ): void {
    if (!this.pointCloudMaterial || !this.hasPointCloud()) {
      return;
    }
    const exclusions = regions.filter(
      (region) => region.mode === "exclude",
    );
    if (exclusions.length === 0) {
      this.restorePointColors();
      return;
    }
    const mode = `exclude:${JSON.stringify(
      exclusions.map(({ id, volume, reason, membership }) => ({
        membership,
        id,
        volume,
        reason,
      })),
    )}`;
    if (this.pointColorMode === mode) {
      return;
    }

    const excludedMask = this.excludedSourcePoints(regions);
    const active = new Color(0x176584);
    const excluded = new Color(0xb9c1c5);
    for (const cloud of this.pointCloudObjects()) {
      const positions = cloud.geometry.getAttribute("position");
      const original = this.originalColorsForPoint(cloud);
      const colors = original
        ? original.slice()
        : new Float32Array(positions.count * 3);
      cloud.updateMatrixWorld(true);
      const point = new Vector3();
      for (let index = 0; index < positions.count; index += 1) {
        point.fromBufferAttribute(positions, index);
        point.applyMatrix4(cloud.matrixWorld);
        const color = this.sourcePointExcluded(cloud.geometry.getAttribute("point_id")?.getX(index) ?? index, point, regions, excludedMask)
          ? excluded
          : active;
        if (!original || color === excluded) {
          colors[index * 3] = color.r;
          colors[index * 3 + 1] = color.g;
          colors[index * 3 + 2] = color.b;
        }
      }
      cloud.geometry.setAttribute(
        "color",
        new Float32BufferAttribute(colors, 3),
      );
    }
    this.pointCloudMaterial.vertexColors = true;
    this.pointCloudMaterial.color.set(0xffffff);
    this.pointCloudMaterial.needsUpdate = true;
    this.pointColorMode = mode;
  }

  private applyPointResidualColors(analysis: FitAnalysis): void {
    if (!this.pointCloudMaterial || !this.hasPointCloud()) {
      return;
    }
    const mode = `fit:${analysis.result.evaluatedAt}:${analysis.result.modelRevision}`;
    if (this.pointColorMode === mode) {
      return;
    }
    const unmeasured = new Color(0x9baab2);
    const colorArrays = new Map<Points, Float32Array>();
    for (const cloud of this.pointCloudObjects()) {
      const pointCount = cloud.geometry.getAttribute("position").count;
      const colors = new Float32Array(pointCount * 3);
      for (let index = 0; index < pointCount; index += 1) {
        colors[index * 3] = unmeasured.r;
        colors[index * 3 + 1] = unmeasured.g;
        colors[index * 3 + 2] = unmeasured.b;
      }
      colorArrays.set(cloud, colors);
    }
    const tolerance = analysis.result.tolerance;
    const good = new Color(0x35a66f);
    const warning = new Color(0xe0a128);
    const bad = new Color(0xd64c45);
    for (
      let sample = 0;
      sample < analysis.cloudSourceIndices.length;
      sample += 1
    ) {
      const sourceIndex = analysis.cloudSourceIndices[sample]!;
      const resolved = this.resolvePointCloudPoint(sourceIndex);
      if (!resolved) {
        continue;
      }
      const residual = analysis.cloudResiduals[sample]!;
      const ratio = residual / tolerance;
      const color =
        ratio <= 0.5
          ? good.clone().lerp(warning, ratio / 0.5)
          : warning
              .clone()
              .lerp(bad, clamp((ratio - 0.5) / 1.5, 0, 1));
      const colors = colorArrays.get(resolved.point)!;
      colors[resolved.localIndex * 3] = color.r;
      colors[resolved.localIndex * 3 + 1] = color.g;
      colors[resolved.localIndex * 3 + 2] = color.b;
    }
    for (const [cloud, colors] of colorArrays) {
      cloud.geometry.setAttribute(
        "color",
        new Float32BufferAttribute(colors, 3),
      );
    }
    this.pointCloudMaterial.vertexColors = true;
    this.pointCloudMaterial.color.set(0xffffff);
    this.pointCloudMaterial.needsUpdate = true;
    this.pointColorMode = mode;
  }

  private owningObject(id: string): SceneObjectState | undefined {
    return this.latestSnapshot.objects.find(
      (object) => object.componentIds.includes(id),
    );
  }

  private objectIsVisible(id: string, visible: boolean): boolean {
    return componentVisible(id, visible, this.latestSnapshot);
  }

  private objectColor(id: string, color: string): string {
    return componentColor(id, color, this.latestSnapshot.objects);
  }

  private objectIsSelected(id: string): boolean {
    const selectedId = this.latestSnapshot.selectedObjectId;
    if (selectedId === id) {
      return true;
    }
    const selectedObject = this.latestSnapshot.objects.find(
      (object) => object.id === selectedId,
    );
    if (!selectedObject) {
      return false;
    }
    return this.componentIdsForObject(selectedObject.id).includes(id);
  }

  private entityFitColor(
    id: string,
    fallback: number | string,
  ): number | string {
    if (
      !this.latestSnapshot.visibility.residualHeatmap ||
      !this.latestSnapshot.fitEvaluation
    ) {
      return fallback;
    }
    const entity = this.latestSnapshot.fitEvaluation.entities.find(
      (candidate) => candidate.id === id,
    );
    if (!entity || entity.cadToCloud.count === 0) {
      return 0x9baab2;
    }
    const ratio =
      entity.cadToCloud.p95 / this.latestSnapshot.fitEvaluation.tolerance;
    if (ratio <= 0.5) {
      return 0x35a66f;
    }
    if (ratio <= 1) {
      return 0xe0a128;
    }
    return 0xd64c45;
  }

  private resize(): void {
    const mainRect = this.elements.mainViewport.getBoundingClientRect();
    const mainWidth = Math.max(Math.floor(mainRect.width), 1);
    const mainHeight = Math.max(Math.floor(mainRect.height), 1);
    this.mainRenderer.setSize(mainWidth, mainHeight, false);
    this.mainAspect = mainWidth / mainHeight;
    this.mainCamera.aspect = mainWidth / mainHeight;
    this.mainCamera.updateProjectionMatrix();

    const previewRect = this.elements.previewViewport.getBoundingClientRect();
    const previewWidth = Math.max(Math.floor(previewRect.width), 1);
    const previewHeight = Math.max(Math.floor(previewRect.height), 1);
    this.previewRenderer.setSize(previewWidth, previewHeight, false);
    this.previewAspect = previewWidth / previewHeight;
    this.setDroneCameraAspect(this.previewAspect);
  }

  private selectedDroneFocus(): DroneFocusState | undefined {
    const drones = this.latestSnapshot.drones ?? [];
    const selected = drones.find(
      ({ id }) => id === this.selectedDroneId,
    );
    return selected?.focus
      ? structuredClone(selected.focus)
      : undefined;
  }

  private focusedEntityIds(
    focus?: DroneFocusState,
  ): Set<string> | undefined {
    if (focus?.objectIds === undefined) {
      return undefined;
    }
    return new Set(
      focus.objectIds.flatMap((id) =>
        this.latestSnapshot.objects.some((object) => object.id === id)
          ? this.componentIdsForObject(id)
          : [id],
      ),
    );
  }

  private componentIdsForObject(id: string): string[] {
    const object = this.latestSnapshot.objects.find(
      (candidate) => candidate.id === id,
    );
    if (!object) {
      return [];
    }
    return [
      ...object.componentIds,
      ...(object.childObjectIds ?? []).flatMap((childId) =>
        this.componentIdsForObject(childId),
      ),
    ];
  }

  private focusClippingPlanes(focus?: DroneFocusState): Plane[] {
    if (!focus) {
      return [];
    }
    const center = new Vector3().fromArray(
      spatialVolumeCenter(focus.volume),
    );
    const axes = spatialVolumeAxes(focus.volume).map((axis) =>
      new Vector3().fromArray(axis),
    );
    const extents = spatialVolumeHalfExtents(focus.volume);
    return axes.flatMap((axis, index) => {
      const lower = center.clone().addScaledVector(
        axis,
        -extents[index]!,
      );
      const upper = center.clone().addScaledVector(
        axis,
        extents[index]!,
      );
      return [
        new Plane(axis.clone(), -axis.dot(lower)),
        new Plane(
          axis.clone().negate(),
          axis.dot(upper),
        ),
      ];
    });
  }

  private renderWithFocus(
    renderer: WebGLRenderer,
    camera: PictureCamera,
    focus?: DroneFocusState,
    includeRegionHelpers = true,
    includeEnvironmentGrid = true,
  ): void {
    const previousVisibility = new Map<Object3D, boolean>();
    const focusedEntityIds = this.focusedEntityIds(focus);
    if (focus || !includeRegionHelpers) {
      for (const child of this.cadGroup.children) {
        const isRegion = child.userData.regionHelper === true;
        if (!focus && !(isRegion && !includeRegionHelpers)) {
          continue;
        }
        previousVisibility.set(child, child.visible);
        child.visible =
          isRegion && !includeRegionHelpers
            ? false
            : isRegion
              ? false
              : focusedEntityIds
                ? focusedEntityIds.has(child.name)
                : child.visible;
      }
    }
    const previousGridVisibility = this.environmentGrid?.visible;
    if (this.environmentGrid && !includeEnvironmentGrid) {
      this.environmentGrid.visible = false;
    }
    renderer.clippingPlanes = this.focusClippingPlanes(focus);
    try {
      renderer.render(this.scene, camera);
    } finally {
      renderer.clippingPlanes = [];
      if (
        this.environmentGrid &&
        previousGridVisibility !== undefined
      ) {
        this.environmentGrid.visible = previousGridVisibility;
      }
      for (const [object, visible] of previousVisibility) {
        object.visible = visible;
      }
    }
  }

  private animate = (now: number): void => {
    this.animationFrame = requestAnimationFrame(this.animate);
    this.updateOverviewCameraMovement(now);
    this.updateDroneTransition(now);
    this.updatePointHighlights(Date.now());
    const viewportMode = this.latestSnapshot.viewportMode ?? "overview";
    const focus = this.selectedDroneFocus();
    if (viewportMode === "overview") {
      this.controls.update();
      this.requestInteractivePointCloudDetail(
        this.mainCamera,
        Math.max(this.mainRenderer.domElement.height, 1),
      );
      this.renderWithFocus(this.mainRenderer, this.mainCamera);
    } else {
      this.setDroneCameraAspect(this.mainAspect);
      this.requestInteractivePointCloudDetail(
        this.droneCamera,
        Math.max(this.mainRenderer.domElement.height, 1),
      );
      this.droneCamera.layers.enable(POINT_PICK_HIGHLIGHT_LAYER);
      this.droneCamera.layers.enable(SURFACE_EVIDENCE_HIGHLIGHT_LAYER);
      try {
        this.renderWithFocus(this.mainRenderer, this.droneCamera, focus);
      } finally {
        this.droneCamera.layers.disable(POINT_PICK_HIGHLIGHT_LAYER);
        this.droneCamera.layers.disable(
          SURFACE_EVIDENCE_HIGHLIGHT_LAYER,
        );
      }
    }
    this.setDroneCameraAspect(this.previewAspect);
    this.droneCamera.layers.enable(SURFACE_EVIDENCE_HIGHLIGHT_LAYER);
    try {
      this.renderWithFocus(this.previewRenderer, this.droneCamera, focus);
    } finally {
      this.droneCamera.layers.disable(
        SURFACE_EVIDENCE_HIGHLIGHT_LAYER,
      );
    }
  };

  private readonly focusMainCanvas = (): void => {
    this.elements.mainCanvas.focus({ preventScroll: true });
  };

  private leaveDroneView(): void {
    if (
      this.regionBrushInteractionActive ||
      this.latestSnapshot.viewportMode !== "drone"
    ) {
      return;
    }

    // Continue from the visible pose without changing the agent's drone or focus.
    const targetDistance = Math.max(
      this.droneCamera.position.distanceTo(this.controls.target),
      this.controls.minDistance,
    );
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.mainCamera.position.copy(this.droneCamera.position);
    this.mainCamera.quaternion.copy(this.droneCamera.quaternion);
    this.mainCamera.fov = this.droneCamera.fov;
    this.mainCamera.zoom = this.droneCamera.zoom;
    this.mainCamera.updateProjectionMatrix();
    this.controls.target.copy(this.mainCamera.position).addScaledVector(
      this.droneCamera.getWorldDirection(new Vector3()),
      targetDistance,
    );
    this.controls.update();
    this.controls.enableDamping = damping;
    this.viewportPointIdBuffer = undefined;
    this.engine.setViewportMode("overview");
  }

  private readonly handleNavigationPointerDown = (event: PointerEvent): void => {
    if (event.isPrimary && event.button >= 0 && event.button <= 2) {
      this.leaveDroneView();
    }
  };

  private readonly handleNavigationWheel = (event: WheelEvent): void => {
    if (event.deltaY !== 0) {
      this.leaveDroneView();
    }
  };

  private readonly handleCameraLookPointerDown = (
    event: PointerEvent,
  ): void => {
    if (
      !event.isPrimary ||
      event.button !== 0 ||
      event.pointerType === "touch" ||
      this.navigationMode !== "walk" ||
      !this.controls.enabled ||
      (this.latestSnapshot.viewportMode ?? "overview") !== "overview"
    ) {
      return;
    }
    this.cameraLookDrag = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      active: false,
    };
  };

  private readonly handleCameraLookPointerMove = (
    event: PointerEvent,
  ): void => {
    const drag = this.cameraLookDrag;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    if (!this.controls.enabled) {
      this.cameraLookDrag = undefined;
      return;
    }
    if (!drag.active) {
      const distance = Math.hypot(
        event.clientX - drag.startClientX,
        event.clientY - drag.startClientY,
      );
      if (distance <= CAMERA_LOOK_DRAG_THRESHOLD_PIXELS) {
        return;
      }
      drag.active = true;
    }

    const deltaX = event.clientX - drag.lastClientX;
    const deltaY = event.clientY - drag.lastClientY;
    drag.lastClientX = event.clientX;
    drag.lastClientY = event.clientY;
    if (deltaX === 0 && deltaY === 0) {
      return;
    }
    event.preventDefault();
    this.turnOverviewCamera(deltaX, deltaY);
  };

  private readonly finishCameraLookDrag = (event: PointerEvent): void => {
    if (this.cameraLookDrag?.pointerId === event.pointerId) {
      this.cameraLookDrag = undefined;
    }
  };

  private turnOverviewCamera(deltaX: number, deltaY: number): void {
    this.mainCamera.updateMatrixWorld(true);
    const targetDistance = Math.max(
      this.mainCamera.position.distanceTo(this.controls.target),
      this.controls.minDistance,
    );
    const direction = turnedOverviewCameraDirection(
      this.mainCamera.getWorldDirection(new Vector3()),
      new Vector3().setFromMatrixColumn(this.mainCamera.matrixWorld, 0),
      this.mainCamera.up,
      -deltaX * CAMERA_LOOK_RADIANS_PER_PIXEL,
      -deltaY * CAMERA_LOOK_RADIANS_PER_PIXEL,
    );
    this.controls.target
      .copy(this.mainCamera.position)
      .addScaledVector(direction, targetDistance);
    this.controls.update();
    this.viewportPointIdBuffer = undefined;
  }

  private readonly handleCameraKeyDown = (event: KeyboardEvent): void => {
    if (this.navigationMode !== "walk" || this.regionBrushInteractionActive) {
      return;
    }
    if (event.code === "ShiftLeft" || event.code === "ShiftRight") {
      this.cameraMoveFast = true;
      return;
    }
    const key = CAMERA_MOVE_KEYS[event.code as keyof typeof CAMERA_MOVE_KEYS];
    if (!key || event.metaKey || event.altKey) {
      return;
    }
    this.leaveDroneView();
    if (!this.controls.enabled) {
      return;
    }
    event.preventDefault();
    this.cameraMoveFast = event.shiftKey;
    this.cameraMoveKeys.add(key);
  };

  private readonly handleCameraKeyUp = (event: KeyboardEvent): void => {
    if (this.navigationMode !== "walk") {
      return;
    }
    if (event.code === "ShiftLeft" || event.code === "ShiftRight") {
      this.cameraMoveFast = false;
      return;
    }
    const key = CAMERA_MOVE_KEYS[event.code as keyof typeof CAMERA_MOVE_KEYS];
    if (!key) {
      return;
    }
    event.preventDefault();
    this.cameraMoveFast = event.shiftKey;
    if (key === "down" && event.ctrlKey) {
      return;
    }
    this.cameraMoveKeys.delete(key);
  };

  private readonly clearCameraMoveKeys = (): void => {
    this.cameraMoveKeys.clear();
    this.cameraMoveFast = false;
  };

  private updateOverviewCameraMovement(now: number): void {
    const elapsedSeconds = Math.min(
      Math.max((now - this.lastAnimationTime) / 1_000, 0),
      CAMERA_MOVE_MAX_FRAME_SECONDS,
    );
    this.lastAnimationTime = now;
    if (
      this.cameraMoveKeys.size === 0 ||
      this.navigationMode !== "walk" ||
      !this.controls.enabled ||
      (this.latestSnapshot.viewportMode ?? "overview") !== "overview"
    ) {
      return;
    }

    this.mainCamera.updateMatrixWorld(true);
    const speed = clamp(
      this.mainCamera.position.distanceTo(this.controls.target) *
        CAMERA_MOVE_SPEED_SCALE,
      CAMERA_MOVE_MIN_SPEED,
      CAMERA_MOVE_MAX_SPEED,
    );
    const translation = overviewCameraTranslation(
      this.cameraMoveKeys,
      this.mainCamera.getWorldDirection(new Vector3()),
      new Vector3().setFromMatrixColumn(this.mainCamera.matrixWorld, 0),
      this.mainCamera.up,
      speed * elapsedSeconds *
        (this.cameraMoveFast ? CAMERA_MOVE_FAST_MULTIPLIER : 1),
    );
    if (translation.lengthSq() === 0) {
      return;
    }
    this.mainCamera.position.add(translation);
    this.controls.target.add(translation);
    this.viewportPointIdBuffer = undefined;
  }

  private capturePointGeometry(
    pictureId: string,
    camera: PictureCamera,
    width: number,
    height: number,
    focus?: DroneFocusState,
  ): void {
    if (this.pointCloudSourcePointCount === 0 && !this.hasPointCloud()) {
      return;
    }
    if (!this.hasPointCloud() || !this.pointCloudMaterial) {
      throw new Error("The scene's point cloud is not ready for capture.");
    }
    if (this.pointCloudSourcePointCount >= 2 ** 32 - 1) {
      throw new Error(
        "The loaded point cloud exceeds the 32-bit picture point-ID limit.",
      );
    }

    const pointMaterial = this.pointCloudMaterial;
    const pointSize = pointMaterial.size;
    const rgba = this.renderPointIdPass(
      camera,
      width,
      height,
      focus,
      (target) => {
        const pixels = new Uint8Array(width * height * 4);
        this.captureRenderer.readRenderTargetPixels(
          target,
          0,
          0,
          width,
          height,
          pixels,
        );
        return pixels;
      },
    );

    const pointIds = new Uint32Array(width * height);
    const seen = new Set<number>();
    const visiblePointIds: number[] = [];
    const visiblePixels: Vec2[] = [];
    for (let sourceY = 0; sourceY < height; sourceY += 1) {
      const targetY = height - sourceY - 1;
      for (let x = 0; x < width; x += 1) {
        const sourcePixel = (sourceY * width + x) * 4;
        const encoded = this.decodePointId(rgba, sourcePixel);
        if (encoded === 0 || encoded > this.pointCloudSourcePointCount) {
          continue;
        }
        pointIds[targetY * width + x] = encoded;
        const pointId = encoded - 1;
        if (!seen.has(pointId)) {
          seen.add(pointId);
          visiblePointIds.push(pointId);
          visiblePixels.push([x, targetY]);
        }
      }
    }
    this.picturePointIds.set(pictureId, {
      width,
      height,
      pointIds,
      visiblePointIds: Uint32Array.from(visiblePointIds),
      visiblePixels: Uint32Array.from(visiblePixels.flat()),
    });

    const visiblePositions = new Float32Array(visiblePointIds.length * 3);
    const visibleColors = new Float32Array(visiblePointIds.length * 3);
    const stablePointIds = new Uint32Array(visiblePointIds.length);
    for (let index = 0; index < visiblePointIds.length; index += 1) {
      const pointId = visiblePointIds[index]!;
      const resolved = this.resolvePointCloudPoint(pointId);
      if (!resolved) {
        throw new Error(
          `Visible point ${pointId} is missing from the resident point cloud.`,
        );
      }
      const offset = index * 3;
      visiblePositions[offset] = resolved.worldPoint.x;
      visiblePositions[offset + 1] = resolved.worldPoint.y;
      visiblePositions[offset + 2] = resolved.worldPoint.z;
      stablePointIds[index] = pointId;
      const original = this.originalColorsForPoint(resolved.point);
      const current = resolved.point.geometry.getAttribute("color");
      if (original) {
        visibleColors[offset] = original[resolved.localIndex * 3]!;
        visibleColors[offset + 1] = original[resolved.localIndex * 3 + 1]!;
        visibleColors[offset + 2] = original[resolved.localIndex * 3 + 2]!;
      } else if (current) {
        visibleColors[offset] = current.getX(resolved.localIndex);
        visibleColors[offset + 1] = current.getY(resolved.localIndex);
        visibleColors[offset + 2] = current.getZ(resolved.localIndex);
      } else {
        visibleColors[offset] = pointMaterial.color.r;
        visibleColors[offset + 1] = pointMaterial.color.g;
        visibleColors[offset + 2] = pointMaterial.color.b;
      }
    }
    const visibleGeometry = new BufferGeometry();
    visibleGeometry.setAttribute(
      "position",
      new Float32BufferAttribute(visiblePositions, 3),
    );
    visibleGeometry.setAttribute(
      "point_id",
      new Uint32BufferAttribute(stablePointIds, 1),
    );
    const encoded = encodeVisiblePointPly(
      {
        positions: visibleGeometry.getAttribute("position"),
        matrixWorld: new Matrix4(),
        colors: visibleColors,
        pointIds: visibleGeometry.getAttribute("point_id"),
        fallbackColor: [
          Math.round(pointMaterial.color.r * 255),
          Math.round(pointMaterial.color.g * 255),
          Math.round(pointMaterial.color.b * 255),
        ],
      },
      visiblePointIds.map((_pointId, index) => index),
      camera,
      width,
      height,
      1_024,
      visiblePixels,
    );
    visibleGeometry.dispose();
    const payload = {
      bytes: encoded.bytes,
      pointCount: encoded.pointCount,
      pointSize,
      sample: encoded.sample,
    };
    this.picturePointGeometry.set(pictureId, payload);
  }

  private createPointIdMaterial(
    height: number,
    perspectiveProjection: boolean,
    focus?: DroneFocusState,
  ): RawShaderMaterial {
    return new RawShaderMaterial({
      glslVersion: GLSL3,
      uniforms: {
        pointSize: {
          value: this.pointCloudMaterial?.size ?? this.pointCloudBaseSize,
        },
        viewportScale: { value: height / 2 },
        perspectiveProjection: { value: perspectiveProjection },
        useFocus: { value: Boolean(focus) },
        focusCenter: {
          value: new Vector3().fromArray(
            focus ? spatialVolumeCenter(focus.volume) : [0, 0, 0],
          ),
        },
        focusHalfExtents: {
          value: new Vector3().fromArray(
            focus
              ? spatialVolumeHalfExtents(focus.volume)
              : [0, 0, 0],
          ),
        },
        focusAxisX: {
          value: new Vector3().fromArray(
            focus ? spatialVolumeAxes(focus.volume)[0] : [1, 0, 0],
          ),
        },
        focusAxisY: {
          value: new Vector3().fromArray(
            focus ? spatialVolumeAxes(focus.volume)[1] : [0, 1, 0],
          ),
        },
        focusAxisZ: {
          value: new Vector3().fromArray(
            focus ? spatialVolumeAxes(focus.volume)[2] : [0, 0, 1],
          ),
        },
      },
      vertexShader: `
        precision highp float;
        precision highp int;

        in vec3 position;
        in uint point_id;
        uniform mat4 modelMatrix;
        uniform mat4 viewMatrix;
        uniform mat4 projectionMatrix;
        uniform float pointSize;
        uniform float viewportScale;
        uniform bool perspectiveProjection;
        uniform bool useFocus;
        uniform vec3 focusCenter;
        uniform vec3 focusHalfExtents;
        uniform vec3 focusAxisX;
        uniform vec3 focusAxisY;
        uniform vec3 focusAxisZ;
        flat out uint pointId;

        void main() {
          vec4 worldPosition = modelMatrix * vec4(position, 1.0);
          vec3 focusOffset = worldPosition.xyz - focusCenter;
          vec3 focusLocal = vec3(
            dot(focusOffset, focusAxisX),
            dot(focusOffset, focusAxisY),
            dot(focusOffset, focusAxisZ)
          );
          bool outsideFocus =
            useFocus &&
            any(greaterThan(abs(focusLocal), focusHalfExtents));
          vec4 cameraPosition = viewMatrix * worldPosition;
          if (outsideFocus || cameraPosition.z >= -0.0001) {
            pointId = 0u;
            gl_PointSize = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          pointId = point_id + 1u;
          gl_PointSize = perspectiveProjection
            ? pointSize * (viewportScale / -cameraPosition.z)
            : pointSize;
          gl_Position = projectionMatrix * cameraPosition;
        }
      `,
      fragmentShader: `
        precision highp float;
        precision highp int;

        flat in uint pointId;
        out vec4 outputColor;

        void main() {
          outputColor = vec4(
            float(pointId & 255u),
            float((pointId >> 8u) & 255u),
            float((pointId >> 16u) & 255u),
            float((pointId >> 24u) & 255u)
          ) / 255.0;
        }
      `,
      depthTest: true,
      depthWrite: true,
      blending: NoBlending,
      transparent: false,
    });
  }

  private renderPointIdPass<T>(
    camera: PictureCamera,
    width: number,
    height: number,
    focus: DroneFocusState | undefined,
    read: (target: WebGLRenderTarget) => T,
  ): T {
    const residentClouds = this.pointCloudObjects();
    if (residentClouds.length === 0) {
      throw new Error("Load a point cloud before selecting a point.");
    }
    const clouds = residentClouds.filter(({ visible }) => visible);
    for (const cloud of clouds) {
      cloud.updateMatrixWorld(true);
    }
    camera.updateMatrixWorld(true);
    const target = new WebGLRenderTarget(width, height, {
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    const material = this.createPointIdMaterial(
      height,
      camera instanceof PerspectiveCamera,
      focus,
    );
    const idScene = new Scene();
    const occluders = this.regionPickMeshes().map(entry => createRegionIdMesh(entry, () => [0,0,0,0], this.regionFocusPlanes(focus?.volume), height));
    idScene.add(...occluders);
    for (const cloud of clouds) {
      const points = new Points(cloud.geometry, material);
      points.frustumCulled = false;
      points.matrixAutoUpdate = false;
      points.matrix.copy(cloud.matrixWorld);
      idScene.add(points);
    }

    const previousTarget = this.captureRenderer.getRenderTarget();
    const previousClearColor = this.captureRenderer.getClearColor(
      new Color(),
    );
    const previousClearAlpha = this.captureRenderer.getClearAlpha();
    try {
      this.captureRenderer.setRenderTarget(target);
      this.captureRenderer.setClearColor(0x000000, 0);
      this.captureRenderer.clear(true, true, true);
      if (this.cloudGroup.visible && clouds.length > 0) {
        this.captureRenderer.render(idScene, camera);
      }
      return read(target);
    } finally {
      this.captureRenderer.setRenderTarget(previousTarget);
      this.captureRenderer.setClearColor(
        previousClearColor,
        previousClearAlpha,
      );
      material.dispose();
      for (const occluder of occluders) disposeObject(occluder);
      target.dispose();
    }
  }

  private renderPointIdAt(
    camera: PictureCamera,
    width: number,
    height: number,
    pixelX: number,
    pixelY: number,
    focus?: DroneFocusState,
  ): number | undefined {
    const rgba = this.renderPointIdPass(
      camera,
      width,
      height,
      focus,
      (target) => {
        const pixel = new Uint8Array(4);
        this.captureRenderer.readRenderTargetPixels(
          target,
          pixelX,
          height - pixelY - 1,
          1,
          1,
          pixel,
        );
        return pixel;
      },
    );
    const encoded = this.decodePointId(rgba);
    return encoded === 0 ? undefined : encoded - 1;
  }

  private decodePointId(
    rgba: Uint8Array,
    offset = 0,
  ): number {
    return (
      (rgba[offset] ?? 0) +
      (rgba[offset + 1] ?? 0) * 256 +
      (rgba[offset + 2] ?? 0) * 65_536 +
      (rgba[offset + 3] ?? 0) * 16_777_216
    );
  }

  highlightPoints(highlights: PointHighlightEvent[]): void {
    for (const highlight of highlights) {
      if (
        !Number.isInteger(highlight.pointId) ||
        highlight.pointId < 0 ||
        highlight.worldPoint.length !== 3 ||
        !highlight.worldPoint.every(Number.isFinite) ||
        !Number.isFinite(highlight.startedAt) ||
        !Number.isFinite(highlight.durationMs) ||
        highlight.durationMs <= 0 ||
        Date.now() - highlight.startedAt >= highlight.durationMs
      ) {
        continue;
      }
      this.showPointHighlight(highlight);
    }
  }

  dismissPointHighlights(pointIds: readonly number[]): void {
    for (const pointId of pointIds) {
      this.removePointHighlight(pointId);
    }
  }

  setDraftBoundingBox(box?: {
    center: Vec3;
    size: Vec3;
    rotation: Vec3;
  }): void {
    for (const child of [...this.draftGroup.children]) {
      this.draftGroup.remove(child);
      disposeObject(child);
    }
    if (!box) {
      return;
    }
    if (
      !box.size.every(
        (extent) => Number.isFinite(extent) && extent > 0,
      )
    ) {
      return;
    }

    const geometry = new BoxGeometry(...box.size);
    const fill = new Mesh(
      geometry,
      new MeshBasicMaterial({
        color: 0xe62f89,
        transparent: true,
        opacity: 0.1,
        depthTest: true,
        depthWrite: false,
      }),
    );
    const edges = new LineSegments(
      new EdgesGeometry(geometry),
      new LineBasicMaterial({
        color: 0xc41469,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false,
      }),
    );
    const preview = new Group();
    preview.name = "manual-bounding-box-preview";
    preview.position.fromArray(box.center);
    preview.rotation.set(
      box.rotation[0] * Math.PI / 180,
      box.rotation[1] * Math.PI / 180,
      box.rotation[2] * Math.PI / 180,
      "XYZ",
    );
    fill.layers.set(POINT_PICK_HIGHLIGHT_LAYER);
    edges.layers.set(POINT_PICK_HIGHLIGHT_LAYER);
    fill.renderOrder = 9_998;
    edges.renderOrder = 9_999;
    preview.add(fill, edges);
    this.draftGroup.add(preview);
  }

  private showPointHighlight(event: PointHighlightEvent): void {
    if (!this.hasPointCloud()) {
      return;
    }
    this.removePointHighlight(event.pointId);
    const localPoint = new Vector3().fromArray(event.worldPoint);
    this.cloudGroup.updateWorldMatrix(true, false);
    this.cloudGroup.worldToLocal(localPoint);
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(localPoint.toArray(), 3),
    );
    const style = pointHighlightStyle(
      Date.now() - event.startedAt,
      event.durationMs,
    );
    const material = new PointsMaterial({
      color: 0xff2d8d,
      size: this.pointCloudBaseSize * style.sizeScale,
      sizeAttenuation: true,
      transparent: true,
      opacity: style.opacity,
      depthTest: true,
      depthWrite: false,
    });
    const highlight = new Points(geometry, material);
    highlight.name = "selected-point-highlight";
    highlight.frustumCulled = false;
    highlight.renderOrder = 10_000;
    highlight.layers.set(POINT_PICK_HIGHLIGHT_LAYER);
    this.cloudGroup.add(highlight);
    this.pointHighlights.set(event.pointId, {
      point: highlight,
      startedAt: event.startedAt,
      durationMs: event.durationMs,
      baseSize: this.pointCloudBaseSize,
    });
    while (this.pointHighlights.size > MAX_ACTIVE_POINT_HIGHLIGHTS) {
      const oldestId = this.pointHighlights.keys().next().value as
        | number
        | undefined;
      if (oldestId === undefined) {
        break;
      }
      this.removePointHighlight(oldestId);
    }
  }

  private updatePointHighlights(now: number): void {
    for (const [pointId, highlight] of this.pointHighlights) {
      const style = pointHighlightStyle(
        now - highlight.startedAt,
        highlight.durationMs,
      );
      if (style.expired) {
        this.removePointHighlight(pointId);
        continue;
      }
      const material = highlight.point.material as PointsMaterial;
      material.opacity = style.opacity;
      material.size = highlight.baseSize * style.sizeScale;
    }
  }

  private removePointHighlight(pointId: number): void {
    const highlight = this.pointHighlights.get(pointId);
    if (!highlight) {
      return;
    }
    this.pointHighlights.delete(pointId);
    this.cloudGroup.remove(highlight.point);
    highlight.point.geometry.dispose();
    (highlight.point.material as PointsMaterial).dispose();
  }

  private clearPointHighlights(): void {
    for (const pointId of [...this.pointHighlights.keys()]) {
      this.removePointHighlight(pointId);
    }
  }

  private pictureVector(value: Vec3, name: string): Vector3 {
    if (value.length !== 3 || !value.every(Number.isFinite)) {
      throw new Error(`${name} must contain three finite numbers.`);
    }
    return new Vector3().fromArray(value);
  }

  private orthographicFrame(
    origin: Vector3,
    normal: Vector3,
    right: Vector3,
    up: Vector3,
    aspectRatio: number,
    sectionThickness?: number,
  ): OrthographicFrame {
    let minimumRight = Number.POSITIVE_INFINITY;
    let maximumRight = Number.NEGATIVE_INFINITY;
    let minimumUp = Number.POSITIVE_INFINITY;
    let maximumUp = Number.NEGATIVE_INFINITY;
    let minimumDepth = Number.POSITIVE_INFINITY;
    let maximumDepth = Number.NEGATIVE_INFINITY;
    let includedPointCount = 0;
    const offset = new Vector3();

    const includePoint = (point: Vector3): void => {
      offset.copy(point).sub(origin);
      const rightDistance = offset.dot(right);
      const upDistance = offset.dot(up);
      const depth = offset.dot(normal);
      minimumRight = Math.min(minimumRight, rightDistance);
      maximumRight = Math.max(maximumRight, rightDistance);
      minimumUp = Math.min(minimumUp, upDistance);
      maximumUp = Math.max(maximumUp, upDistance);
      minimumDepth = Math.min(minimumDepth, depth);
      maximumDepth = Math.max(maximumDepth, depth);
      includedPointCount += 1;
    };

    const includeObjectBounds = (object: Object3D): void => {
      if (!object.visible) {
        return;
      }
      object.updateWorldMatrix(true, true);
      const bounds = new Box3().setFromObject(object);
      if (bounds.isEmpty()) {
        return;
      }
      const corners = this.boxCorners(bounds);
      if (sectionThickness !== undefined) {
        const halfThickness = sectionThickness / 2;
        const depths = corners.map((corner) =>
          offset.copy(corner).sub(origin).dot(normal),
        );
        if (
          Math.max(...depths) < -halfThickness ||
          Math.min(...depths) > halfThickness
        ) {
          return;
        }
      }
      for (const corner of corners) {
        includePoint(corner);
      }
    };

    if (this.cloudGroup.visible) {
      for (const cloud of this.pointCloudObjects()) {
        if (!cloud.visible) {
          continue;
        }
        if (sectionThickness === undefined) {
          includeObjectBounds(cloud);
          continue;
        }
        cloud.updateWorldMatrix(true, true);
        const positions = cloud.geometry.getAttribute("position");
        const point = new Vector3();
        const halfThickness = sectionThickness / 2;
        for (let index = 0; index < positions.count; index += 1) {
          point
            .fromBufferAttribute(positions, index)
            .applyMatrix4(cloud.matrixWorld);
          const depth = offset.copy(point).sub(origin).dot(normal);
          if (Math.abs(depth) <= halfThickness) {
            includePoint(point);
          }
        }
      }
    }
    if (
      this.sourceMesh &&
      this.sourceMeshGroup.visible &&
      this.sourceMesh.visible
    ) {
      includeObjectBounds(this.sourceMeshGroup);
    }
    if (this.cadGroup.visible) {
      for (const child of this.cadGroup.children) {
        if (child.userData.regionHelper !== true) {
          includeObjectBounds(child);
        }
      }
    }
    if (includedPointCount === 0) {
      throw new Error(
        sectionThickness === undefined
          ? "The selected view contains no visible scene geometry."
          : "The requested section contains no visible scene geometry.",
      );
    }

    const contentWidth = Math.max(maximumRight - minimumRight, 0.01);
    const contentHeight = Math.max(maximumUp - minimumUp, 0.01);
    const verticalSpan =
      Math.max(contentHeight, contentWidth / aspectRatio) *
      ORTHOGRAPHIC_FRAME_PADDING;
    const horizontalSpan = verticalSpan * aspectRatio;
    const centerRight = (minimumRight + maximumRight) / 2;
    const centerUp = (minimumUp + maximumUp) / 2;
    const viewCenter = origin
      .clone()
      .addScaledVector(right, centerRight)
      .addScaledVector(up, centerUp);
    let depthRange: [number, number];
    if (sectionThickness !== undefined) {
      depthRange = [-sectionThickness / 2, sectionThickness / 2];
    } else if (maximumDepth - minimumDepth < 0.001) {
      depthRange = [minimumDepth - 0.0005, maximumDepth + 0.0005];
    } else {
      depthRange = [minimumDepth, maximumDepth];
    }
    return {
      normal: normal.clone(),
      right: right.clone(),
      up: up.clone(),
      viewCenter,
      horizontalSpan,
      verticalSpan,
      depthRange,
    };
  }

  private createSectionContours(
    planeOrigin: Vector3,
    planeNormal: Vector3,
  ): LineSegments | undefined {
    const coordinates: number[] = [];
    const addObject = (object: Object3D): void => {
      if (!object.visible) {
        return;
      }
      object.updateWorldMatrix(true, true);
      object.traverseVisible((child) => {
        if (!(child instanceof Mesh)) {
          return;
        }
        const positions = child.geometry.getAttribute("position");
        if (!positions) {
          return;
        }
        const indices = child.geometry.index;
        const vertexCount = indices?.count ?? positions.count;
        const triangle = [
          new Vector3(),
          new Vector3(),
          new Vector3(),
        ] as [Vector3, Vector3, Vector3];
        for (let offset = 0; offset + 2 < vertexCount; offset += 3) {
          for (let corner = 0; corner < 3; corner += 1) {
            const index = indices
              ? indices.getX(offset + corner)
              : offset + corner;
            triangle[corner]!
              .fromBufferAttribute(positions, index)
              .applyMatrix4(child.matrixWorld);
          }
          const segment = trianglePlaneIntersectionSegment(
            triangle,
            planeOrigin,
            planeNormal,
          );
          if (segment) {
            coordinates.push(
              segment[0].x,
              segment[0].y,
              segment[0].z,
              segment[1].x,
              segment[1].y,
              segment[1].z,
            );
          }
        }
      });
    };

    if (
      this.sourceMesh &&
      this.sourceMeshGroup.visible &&
      this.sourceMesh.visible
    ) {
      addObject(this.sourceMeshGroup);
    }
    if (this.cadGroup.visible) {
      for (const child of this.cadGroup.children) {
        if (child.userData.regionHelper !== true) {
          addObject(child);
        }
      }
    }
    if (coordinates.length === 0) {
      return undefined;
    }

    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(coordinates, 3),
    );
    const contours = new LineSegments(
      geometry,
      new LineBasicMaterial({
        color: 0x102a33,
        depthTest: false,
        depthWrite: false,
      }),
    );
    contours.frustumCulled = false;
    contours.renderOrder = 10_000;
    return contours;
  }

  private pictureCameraSnapshot(camera: PictureCamera): DroneSnapshot {
    camera.updateMatrixWorld(true);
    const forward = camera.getWorldDirection(new Vector3());
    const right = new Vector3()
      .setFromMatrixColumn(camera.matrixWorld, 0)
      .normalize();
    const up = new Vector3()
      .setFromMatrixColumn(camera.matrixWorld, 1)
      .normalize();
    return {
      position: camera.position.toArray() as Vec3,
      orientation: camera.quaternion.toArray(),
      forward: forward.toArray() as Vec3,
      right: right.toArray() as Vec3,
      up: up.toArray() as Vec3,
    };
  }

  private async capture(
    options: CameraPictureOptions = {},
    droneId = this.selectedDroneId,
  ): Promise<RenderedCameraCapture> {
    this.finishDroneTransition();
    const drone = this.engine.getDrone(droneId);
    const focus = drone.focus
      ? structuredClone(drone.focus)
      : undefined;
    const previousPosition = this.droneCamera.position.clone();
    const previousOrientation = this.droneCamera.quaternion.clone();
    const { width, height } = this.pictureSize(options);
    const previousAspect = this.droneCamera.aspect;
    this.captureRenderer.setSize(width, height, false);
    this.droneCamera.position.fromArray(drone.camera.position);
    this.droneCamera.quaternion
      .fromArray(drone.camera.orientation)
      .normalize();
    this.setDroneCameraAspect(width / height);
    this.droneCamera.updateMatrixWorld(true);
    try {
      await this.waitForPointCloudViewDetail(
        this.droneCamera,
        height,
        options.waitForViewDetail ?? true,
      );
      this.renderWithFocus(
        this.captureRenderer,
        this.droneCamera,
        focus,
        false,
      );

      const dataUrl = this.captureRenderer.domElement.toDataURL("image/png");
      const capturedAt = new Date().toISOString();
      const pictureId = `picture-${MathUtils.generateUUID()}`;
      this.capturePointGeometry(
        pictureId,
        this.droneCamera,
        width,
        height,
        focus,
      );
      const visibleObjects = this.visibleObjects(
        this.droneCamera,
        width,
        height,
        focus,
        false,
      );
      const annotatedDataUrl = options.annotate
        ? this.annotateCapture(visibleObjects, width, height)
        : undefined;
      const regionBoundsImage = options.showRegionBounds
        ? this.captureRegionBoundsImage(
            drone.id,
            options.showRegionBounds,
            this.droneCamera,
            width,
            height,
            capturedAt,
          )
        : undefined;

      return {
        pictureId,
        dataUrl,
        annotatedDataUrl,
        capturedAt,
        filename: `cadground-${capturedAt.replaceAll(":", "-")}.png`,
        width,
        height,
        fieldOfViewDegrees: this.droneCamera.fov,
        projection: {
          kind: "perspective",
          verticalFieldOfViewDegrees: this.droneCamera.fov,
          aspectRatio: width / height,
        },
        camera: structuredClone(drone.camera),
        droneId: drone.id,
        droneName: drone.name,
        focus,
        modelRevision: this.latestSnapshot.modelRevision,
        objectGeometrySignatures: focusedObjectGeometrySignatures(
          this.latestSnapshot,
          focus?.objectIds ??
            this.latestSnapshot.objects.map(({ id }) => id),
        ),
        visibility: structuredClone(this.latestSnapshot.visibility),
        fitEvaluation: this.latestSnapshot.fitEvaluation
          ? {
              evaluatedAt:
                this.latestSnapshot.fitEvaluation.evaluatedAt,
              modelRevision:
                this.latestSnapshot.fitEvaluation.modelRevision,
              targetGeometrySignatures: structuredClone(
                this.latestSnapshot.fitEvaluation
                  .targetGeometrySignatures,
              ),
              accepted: this.latestSnapshot.fitEvaluation.accepted,
              tolerance: this.latestSnapshot.fitEvaluation.tolerance,
              focus: this.latestSnapshot.fitEvaluation.focus
                ? structuredClone(this.latestSnapshot.fitEvaluation.focus)
                : undefined,
            }
          : undefined,
        visibleObjects,
        annotationLegend: options.annotate
          ? visibleObjects.map(({ label, id }) => ({ label, id }))
          : undefined,
        regionBoundsImage,
      };
    } finally {
      this.droneCamera.position.copy(previousPosition);
      this.droneCamera.quaternion.copy(previousOrientation);
      this.setDroneCameraAspect(previousAspect);
      this.droneCamera.updateMatrixWorld(true);
    }
  }

  private setDroneCameraAspect(aspect: number): void {
    if (Math.abs(this.droneCamera.aspect - aspect) < 1e-9) {
      return;
    }
    this.droneCamera.aspect = aspect;
    this.droneCamera.updateProjectionMatrix();
  }

  private selectableObjects(
    focus?: DroneFocusState,
    includeRegionHelpers = true,
  ): SelectableSceneObject[] {
    const objects: SelectableSceneObject[] = [];
    if (this.hasPointCloud() && this.cloudGroup.visible) {
      objects.push({
        id: "point-cloud",
        kind: "point-cloud",
        object: this.cloudGroup,
        bounds: focus
          ? (() => {
              const bounds = spatialVolumeBounds(focus.volume);
              return new Box3(
                new Vector3().fromArray(bounds.min),
                new Vector3().fromArray(bounds.max),
              );
            })()
          : undefined,
      });
    }
    if (!this.cadGroup.visible) {
      return objects;
    }
    const focusedEntityIds = this.focusedEntityIds(focus);
    for (const shape of this.latestSnapshot.shapes) {
      if (focusedEntityIds && !focusedEntityIds.has(shape.id)) {
        continue;
      }
      const object = this.cadGroup.getObjectByName(shape.id);
      if (object) {
        objects.push({
          id: shape.id,
          kind: `shape.${shape.kind}`,
          object,
        });
      }
    }
    for (const surface of this.latestSnapshot.surfaces) {
      if (focusedEntityIds && !focusedEntityIds.has(surface.id)) {
        continue;
      }
      const object = this.cadGroup.getObjectByName(surface.id);
      if (object) {
        objects.push({
          id: surface.id,
          kind: `surface.${surface.kind}`,
          object,
        });
      }
    }
    for (const mesh of this.latestSnapshot.meshes) {
      if (focusedEntityIds && !focusedEntityIds.has(mesh.id)) {
        continue;
      }
      const object = this.cadGroup.getObjectByName(mesh.id);
      if (object) {
        objects.push({
          id: mesh.id,
          kind: "mesh",
          object,
        });
      }
    }
    if (includeRegionHelpers) {
      for (const region of this.latestSnapshot.regions) {
        if (focus) {
          continue;
        }
        const object = this.cadGroup.getObjectByName(region.id);
        if (object) {
          objects.push({
            id: region.id,
            kind: "point-region",
            object,
          });
        }
      }
    }
    return objects;
  }

  private visibleObjects(
    camera: PictureCamera,
    width: number,
    height: number,
    focus?: DroneFocusState,
    includeRegionHelpers = true,
  ): VisibleObjectObservation[] {
    const viewProjection = new Matrix4().multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    const frustum = new Frustum().setFromProjectionMatrix(viewProjection);
    const observations = this.selectableObjects(
      focus,
      includeRegionHelpers,
    )
      .map((candidate) =>
        this.observeObject(
          candidate,
          camera,
          frustum,
          width,
          height,
          focus,
        ),
      )
      .filter(
        (
          observation,
        ): observation is Omit<VisibleObjectObservation, "label"> =>
          observation !== undefined,
      )
      .sort((left, right) => {
        if (left.kind === "point-cloud" && right.kind !== "point-cloud") {
          return 1;
        }
        if (right.kind === "point-cloud" && left.kind !== "point-cloud") {
          return -1;
        }
        return left.id.localeCompare(right.id, undefined, { numeric: true });
      });

    return observations.map((observation, index) => ({
      ...observation,
      label: `A${index + 1}`,
    }));
  }

  private observeObject(
    candidate: SelectableSceneObject,
    camera: PictureCamera,
    frustum: Frustum,
    width: number,
    height: number,
    focus?: DroneFocusState,
  ): Omit<VisibleObjectObservation, "label"> | undefined {
    candidate.object.updateWorldMatrix(true, true);
    const bounds =
      candidate.bounds?.clone() ??
      new Box3().setFromObject(candidate.object);
    if (focus && candidate.id !== "point-cloud") {
      const focusBounds = spatialVolumeBounds(focus.volume);
      bounds.intersect(
        new Box3(
          new Vector3().fromArray(focusBounds.min),
          new Vector3().fromArray(focusBounds.max),
        ),
      );
    }
    if (bounds.isEmpty() || !frustum.intersectsBox(bounds)) {
      return undefined;
    }

    const corners = this.boxCorners(bounds);
    const projected = corners.map((corner) => {
      const cameraSpace = corner.clone().applyMatrix4(camera.matrixWorldInverse);
      const ndc = corner.clone().project(camera);
      return { cameraSpace, ndc };
    });
    const inFront = projected.filter(
      ({ cameraSpace }) => cameraSpace.z < -camera.near,
    );
    let minX = 0;
    let maxX = width;
    let minY = 0;
    let maxY = height;
    if (inFront.length > 0) {
      minX = clamp(
        Math.min(...inFront.map(({ ndc }) => (ndc.x + 1) * 0.5 * width)),
        0,
        width,
      );
      maxX = clamp(
        Math.max(...inFront.map(({ ndc }) => (ndc.x + 1) * 0.5 * width)),
        0,
        width,
      );
      minY = clamp(
        Math.min(...inFront.map(({ ndc }) => (1 - ndc.y) * 0.5 * height)),
        0,
        height,
      );
      maxY = clamp(
        Math.max(...inFront.map(({ ndc }) => (1 - ndc.y) * 0.5 * height)),
        0,
        height,
      );
    }

    const center = bounds.getCenter(new Vector3());
    const projectedCenter = center.clone().project(camera);
    const centerPixel: Vec2 =
      Number.isFinite(projectedCenter.x) && Number.isFinite(projectedCenter.y)
        ? [
            clamp((projectedCenter.x + 1) * 0.5 * width, minX, maxX),
            clamp((1 - projectedCenter.y) * 0.5 * height, minY, maxY),
          ]
        : [(minX + maxX) / 2, (minY + maxY) / 2];
    const fullyInside =
      projected.length === 8 &&
      projected.every(
        ({ ndc }) =>
          ndc.x >= -1 &&
          ndc.x <= 1 &&
          ndc.y >= -1 &&
          ndc.y <= 1 &&
          ndc.z >= -1 &&
          ndc.z <= 1,
      );

    return {
      id: candidate.id,
      kind: candidate.kind,
      screenBounds: {
        min: [Math.round(minX), Math.round(minY)],
        max: [Math.round(maxX), Math.round(maxY)],
      },
      screenCenter: [
        Math.round(centerPixel[0]),
        Math.round(centerPixel[1]),
      ],
      distance: Number(camera.position.distanceTo(center).toFixed(6)),
      visibility: fullyInside ? "full" : "partial",
    };
  }

  private boxCorners(bounds: Box3): Vector3[] {
    const { min, max } = bounds;
    return [
      new Vector3(min.x, min.y, min.z),
      new Vector3(min.x, min.y, max.z),
      new Vector3(min.x, max.y, min.z),
      new Vector3(min.x, max.y, max.z),
      new Vector3(max.x, min.y, min.z),
      new Vector3(max.x, min.y, max.z),
      new Vector3(max.x, max.y, min.z),
      new Vector3(max.x, max.y, max.z),
    ];
  }

  private annotateCapture(
    observations: VisibleObjectObservation[],
    width: number,
    height: number,
  ): string {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not create the annotated picture.");
    }
    context.drawImage(this.captureRenderer.domElement, 0, 0, width, height);
    context.font = "600 18px system-ui, sans-serif";
    context.textBaseline = "middle";
    context.lineWidth = 2;
    const occupiedLabels: Array<{
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    }> = [];

    for (const observation of observations) {
      const [minX, minY] = observation.screenBounds.min;
      const [maxX, maxY] = observation.screenBounds.max;
      context.strokeStyle = "rgba(9, 94, 116, 0.9)";
      context.strokeRect(
        minX + 1,
        minY + 1,
        Math.max(maxX - minX - 2, 1),
        Math.max(maxY - minY - 2, 1),
      );

      const textWidth = context.measureText(observation.label).width;
      const [centerX, centerY] = observation.screenCenter;
      const candidates: Vec2[] = [
        [centerX + 8, centerY - 18],
        [centerX + 8, centerY + 18],
        [centerX - textWidth - 8, centerY - 18],
        [centerX - textWidth - 8, centerY + 18],
        [minX + 7, minY + 16],
        [maxX - textWidth - 7, minY + 16],
        [minX + 7, maxY - 16],
        [maxX - textWidth - 7, maxY - 16],
      ];
      let labelX = 4;
      let labelY = 15;
      for (let row = 0; row < 12; row += 1) {
        candidates.push([centerX + 8, centerY + 18 + row * 27]);
      }
      for (const [candidateX, candidateY] of candidates) {
        const x = clamp(candidateX, 6, width - textWidth - 6);
        const y = clamp(candidateY, 14, height - 14);
        const rectangle = {
          minX: x - 6,
          minY: y - 12,
          maxX: x + textWidth + 6,
          maxY: y + 12,
        };
        const overlaps = occupiedLabels.some(
          (occupied) =>
            rectangle.minX < occupied.maxX + 4 &&
            rectangle.maxX > occupied.minX - 4 &&
            rectangle.minY < occupied.maxY + 4 &&
            rectangle.maxY > occupied.minY - 4,
        );
        if (!overlaps) {
          labelX = x;
          labelY = y;
          occupiedLabels.push(rectangle);
          break;
        }
      }
      context.fillStyle = "rgba(255, 255, 255, 0.94)";
      context.fillRect(labelX - 6, labelY - 12, textWidth + 12, 24);
      context.fillStyle = "#095e74";
      context.fillText(observation.label, labelX, labelY);
    }
    return canvas.toDataURL("image/png");
  }

  private captureRegionBoundsImage(
    droneId: string,
    request: NonNullable<CameraPictureOptions["showRegionBounds"]>,
    camera: PerspectiveCamera,
    width: number,
    height: number,
    capturedAt: string,
  ): RegionBoundsImage {
    const drone = this.engine.getDrone(droneId);
    const requestedIds = [...new Set(request.regionIds)];
    const targets: Array<{
      id: string;
      volume: SpatialVolume;
      requested: boolean;
      focused: boolean;
    }> = [];
    for (const id of requestedIds) {
      const region = this.latestSnapshot.regions.find(
        (candidate) => candidate.id === id,
      );
      if (!region) {
        throw new Error(`Unknown point region for bounds overlay: ${id}`);
      }
      targets.push({
        id,
        volume: structuredClone(region.volume),
        requested: true,
        focused: drone.focus?.regionId === id,
      });
    }
    if (request.includeActiveFocus && drone.focus) {
      const focusId = drone.focus.regionId ?? `focus:${drone.id}`;
      const existing = targets.find(({ id }) => id === focusId);
      if (existing) {
        existing.focused = true;
      } else {
        targets.push({
          id: focusId,
          volume: structuredClone(drone.focus.volume),
          requested: false,
          focused: true,
        });
      }
    }
    if (targets.length === 0) {
      throw new Error(
        "show_region_bounds requires at least one region ID or an active focus.",
      );
    }

    if (!this.hasPointCloud() || !this.pointCloudMaterial) {
      throw new Error("Load a point cloud before showing region bounds.");
    }
    const exclusions = this.latestSnapshot.regions
      .filter(({ mode }) => mode === "exclude")
      .map(({ volume }) => volume);
    const broadBounds = targets.map(({ volume }) => {
      const bounds = spatialVolumeBounds(volume);
      return {
        min: bounds.min.map((value) => value - 0.05) as Vec3,
        max: bounds.max.map((value) => value + 0.05) as Vec3,
      };
    });
    const sourceCounts = targets.map(() => 0);
    const eligibleCounts = targets.map(() => 0);
    const boundaryPoints = targets.map(() => [] as IdentifiedPoint[]);
    this.forEachResidentPoint((pointId, point) => {
      const world = point.toArray() as Vec3;
      const excluded = exclusions.some((volume) =>
        pointInsideSpatialVolume(world, volume),
      );
      targets.forEach(({ volume }, targetIndex) => {
        if (pointInsideSpatialVolume(world, volume)) {
          sourceCounts[targetIndex]! += 1;
          if (!excluded) {
            eligibleCounts[targetIndex]! += 1;
          }
        }
        const bounds = broadBounds[targetIndex]!;
        if (
          !excluded &&
          world.every(
            (coordinate, axis) =>
              coordinate >= bounds.min[axis]! &&
              coordinate <= bounds.max[axis]!,
          )
        ) {
          boundaryPoints[targetIndex]!.push({ id: pointId, world });
        }
      });
    });
    const edges: Array<[number, number]> = [
      [0, 1],
      [0, 2],
      [0, 4],
      [1, 3],
      [1, 5],
      [2, 3],
      [2, 6],
      [3, 7],
      [4, 5],
      [4, 6],
      [5, 7],
      [6, 7],
    ];
    camera.updateMatrixWorld(true);
    const observations: RegionBoundsObservation[] = targets.map(
      (target, targetIndex) => {
        const estimatedPointSpacing = estimatePointSpacing(
          boundaryPoints[targetIndex]!.map(({ world }) => world),
          25_000,
        );
        const corners = spatialVolumeCorners(target.volume).map(
          (world): RegionBoundsObservation["corners"][number] => {
            const worldVector = new Vector3().fromArray(world);
            const cameraPoint = worldVector
              .clone()
              .applyMatrix4(camera.matrixWorldInverse);
            const projected = worldVector.clone().project(camera);
            const cameraDepth = -cameraPoint.z;
            return {
              world,
              pixel: [
                ((projected.x + 1) / 2) * width,
                ((1 - projected.y) / 2) * height,
              ],
              cameraDepth,
              inFrontOfCamera: cameraDepth > 0,
              insideImage:
                cameraDepth > 0 &&
                projected.x >= -1 &&
                projected.x <= 1 &&
                projected.y >= -1 &&
                projected.y <= 1,
            };
          },
        );
        return {
          id: target.id,
          kind: target.volume.kind,
          volume: structuredClone(target.volume),
          requested: target.requested,
          focused: target.focused,
          sourcePointCount: sourceCounts[targetIndex]!,
          eligiblePointCount: eligibleCounts[targetIndex]!,
          estimatedPointSpacing,
          corners,
          edges: structuredClone(edges),
          boundaryCrossing: analyzeBoundaryCrossing(
            boundaryPoints[targetIndex]!,
            target.volume,
            estimatedPointSpacing,
          ),
        };
      },
    );

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not create the region-bounds picture.");
    }
    this.renderWithFocus(
      this.captureRenderer,
      camera,
      undefined,
      false,
    );
    const pointMaterial = this.pointCloudMaterial;
    const previousPointStyle = {
      color: pointMaterial.color.clone(),
      depthTest: pointMaterial.depthTest,
      depthWrite: pointMaterial.depthWrite,
      opacity: pointMaterial.opacity,
      size: pointMaterial.size,
      transparent: pointMaterial.transparent,
      vertexColors: pointMaterial.vertexColors,
    };
    const previousAutoClear = this.captureRenderer.autoClear;
    this.captureRenderer.autoClear = false;
    pointMaterial.color.set(0x24e3ff);
    pointMaterial.depthTest = false;
    pointMaterial.depthWrite = false;
    pointMaterial.opacity = 1;
    pointMaterial.size = this.pointCloudBaseSize * 1.6;
    pointMaterial.transparent = true;
    pointMaterial.vertexColors = false;
    pointMaterial.needsUpdate = true;
    try {
      for (const target of targets) {
        this.renderWithFocus(
          this.captureRenderer,
          camera,
          {
            volume: target.volume,
          },
          false,
        );
      }
    } finally {
      this.captureRenderer.autoClear = previousAutoClear;
      pointMaterial.color.copy(previousPointStyle.color);
      pointMaterial.depthTest = previousPointStyle.depthTest;
      pointMaterial.depthWrite = previousPointStyle.depthWrite;
      pointMaterial.opacity = previousPointStyle.opacity;
      pointMaterial.size = previousPointStyle.size;
      pointMaterial.transparent = previousPointStyle.transparent;
      pointMaterial.vertexColors = previousPointStyle.vertexColors;
      pointMaterial.needsUpdate = true;
    }
    context.drawImage(this.captureRenderer.domElement, 0, 0, width, height);
    context.font = "600 16px system-ui, sans-serif";
    context.textBaseline = "bottom";
    observations.forEach((observation, index) => {
      const color =
        observation.requested && observation.focused
          ? "#7b3fc6"
          : observation.focused
            ? "#d66a1f"
            : "#008aa3";
      context.strokeStyle = color;
      context.fillStyle = color;
      context.lineWidth = observation.focused ? 4 : 2.5;
      context.setLineDash(
        observation.focused && !observation.requested ? [10, 6] : [],
      );
      for (const [left, right] of observation.edges) {
        const start = observation.corners[left]!;
        const end = observation.corners[right]!;
        if (!start.inFrontOfCamera && !end.inFrontOfCamera) {
          continue;
        }
        context.beginPath();
        context.moveTo(start.pixel[0], start.pixel[1]);
        context.lineTo(end.pixel[0], end.pixel[1]);
        context.stroke();
      }
      const visibleCorners = observation.corners.filter(
        ({ inFrontOfCamera }) => inFrontOfCamera,
      );
      if (visibleCorners.length > 0) {
        const anchor = visibleCorners.reduce((best, candidate) =>
          candidate.pixel[1] < best.pixel[1] ? candidate : best,
        );
        context.fillText(
          `${index + 1}. ${observation.id} · ${observation.kind.toUpperCase()}`,
          anchor.pixel[0] + 6,
          anchor.pixel[1] - 6,
        );
      }
    });
    context.fillStyle = "#ff3b30";
    for (const observation of observations) {
      for (const crossing of observation.boundaryCrossing) {
        for (const cluster of crossing.crossingClusters ?? []) {
          for (const pointId of cluster.outsidePointIds) {
            const resolved = this.resolvePointCloudPoint(pointId);
            if (!resolved) {
              throw new Error(
                `Boundary crossing point ${pointId} is not resident in the loaded point cloud.`,
              );
            }
            const worldPoint = resolved.worldPoint;
            const cameraPoint = worldPoint
              .clone()
              .applyMatrix4(camera.matrixWorldInverse);
            const projected = worldPoint.clone().project(camera);
            if (
              cameraPoint.z >= 0 ||
              projected.x < -1 ||
              projected.x > 1 ||
              projected.y < -1 ||
              projected.y > 1
            ) {
              continue;
            }
            context.beginPath();
            context.arc(
              ((projected.x + 1) / 2) * width,
              ((1 - projected.y) / 2) * height,
              3,
              0,
              2 * Math.PI,
            );
            context.fill();
          }
        }
      }
    }
    context.setLineDash([]);
    return {
      dataUrl: canvas.toDataURL("image/png"),
      filename: `cadground-${capturedAt.replaceAll(":", "-")}-region-bounds.png`,
      regionBounds: observations,
      contextUnclipped: true,
    };
  }

  private cameraFromCapture(
    capture: RenderedCameraCapture,
  ): PictureCamera {
    if (capture.projection?.kind === "orthographic") {
      const projection = capture.projection;
      const normal = new Vector3().fromArray(projection.planeNormal);
      const position = new Vector3().fromArray(capture.camera.position);
      const planeOrigin = new Vector3().fromArray(projection.planeOrigin);
      const cameraDepth = position.sub(planeOrigin).dot(normal);
      const camera = new OrthographicCamera(
        -projection.horizontalSpan / 2,
        projection.horizontalSpan / 2,
        projection.verticalSpan / 2,
        -projection.verticalSpan / 2,
        cameraDepth - projection.depthRange[1],
        cameraDepth - projection.depthRange[0],
      );
      camera.up.fromArray(capture.camera.up);
      camera.position.fromArray(capture.camera.position);
      camera.quaternion.fromArray(capture.camera.orientation);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      return camera;
    }
    const fieldOfViewDegrees =
      capture.projection?.kind === "perspective"
        ? capture.projection.verticalFieldOfViewDegrees
        : capture.fieldOfViewDegrees;
    if (!fieldOfViewDegrees) {
      throw new Error(
        `Picture ${capture.pictureId} has no perspective field of view.`,
      );
    }
    const aspectRatio =
      capture.projection?.kind === "perspective"
        ? capture.projection.aspectRatio
        : capture.width / capture.height;
    const camera = new PerspectiveCamera(
      fieldOfViewDegrees,
      aspectRatio,
      0.02,
      10_000,
    );
    camera.up.set(0, 0, 1);
    camera.position.fromArray(capture.camera.position);
    camera.quaternion.fromArray(capture.camera.orientation);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    return camera;
  }

  private sceneObjectId(object: Object3D): string | undefined {
    let candidate: Object3D | null = object;
    while (candidate && candidate !== this.scene) {
      if (
        candidate.name === "point-cloud" ||
        /^(shape|surface|mesh|region)-\d+$/.test(candidate.name)
      ) {
        return candidate.name;
      }
      candidate = candidate.parent;
    }
    return undefined;
  }
}
