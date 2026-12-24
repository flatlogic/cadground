export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type QuaternionTuple = [number, number, number, number];

export interface CameraMove {
  forward?: number;
  right?: number;
  up?: number;
}

export interface CameraRotation {
  yaw?: number;
  pitch?: number;
  roll?: number;
}

export interface DroneSnapshot {
  position: Vec3;
  orientation: QuaternionTuple;
  forward: Vec3;
  right: Vec3;
  up: Vec3;
}

/** Internal world-axis-aligned broad-phase bounds. Never persist or expose it as CAD geometry. */
export interface AxisAlignedBounds {
  min: Vec3;
  max: Vec3;
}

/** @deprecated Use AxisAlignedBounds only for private broad-phase calculations. */
export type FocusBounds = AxisAlignedBounds;

export interface ObbVolume {
  kind: "obb";
  center: Vec3;
  /**
   * Right-handed orthonormal local +X, +Y, +Z axes expressed in world space.
   */
  axes: [Vec3, Vec3, Vec3];
  halfExtents: Vec3;
}

export type SpatialVolume = ObbVolume;

export interface DroneFocusState {
  volume: SpatialVolume;
  regionId?: string;
  objectIds?: string[];
}

export interface DroneState {
  id: string;
  name: string;
  camera: DroneSnapshot;
  focus?: DroneFocusState;
}

export type ViewportMode = "overview" | "drone";

export interface CoordinateConvention {
  units: "meters";
  handedness: "right";
  upAxis: "Z";
}

export type SceneSourceIdentity =
  | {
      kind: "builtin";
      id: string;
    }
  | {
      kind: "shared-file";
      id: string;
      name: string;
    }
  | {
      kind: "model";
      id: string;
      name: string;
    };

export interface ActiveSceneIdentity {
  source: SceneSourceIdentity;
  pointCloud: {
    name: string;
    pointCount: number;
  };
}

export type SceneObjectKind =
  | "point-cloud"
  | "point-region"
  | "mesh"
  | "shape.box"
  | "shape.cylinder"
  | "shape.sphere"
  | "surface.plane"
  | "surface.cylinder"
  | "surface.sphere"
  | "surface.bspline";

export interface VisibleObjectObservation {
  id: string;
  label: string;
  kind: SceneObjectKind;
  screenBounds: {
    min: Vec2;
    max: Vec2;
  };
  screenCenter: Vec2;
  distance: number;
  visibility: "full" | "partial";
}

export interface ObjectPickResult {
  pictureId: string;
  pixel: Vec2;
  objectId: string;
  kind: SceneObjectKind;
  worldPoint: Vec3;
  pointId?: number;
  cameraPoint?: Vec3;
  depth?: number;
  distance: number;
}

export const POINT_HIGHLIGHT_DURATION_MS = 2 * 60 * 1_000;

export interface PointHighlightEvent {
  pointId: number;
  worldPoint: Vec3;
  startedAt: number;
  durationMs: number;
}

export type CameraPictureView =
  | "current"
  | "mesh"
  | "points"
  | "mesh-points"
  | "cad"
  | "mesh-cad"
  | "points-cad"
  | "all";

export interface CameraPictureOptions {
  view?: CameraPictureView;
  width?: number;
  height?: number;
  waitForViewDetail?: boolean;
  annotate?: boolean;
  showRegionBounds?: {
    regionIds: string[];
    includeActiveFocus: boolean;
  };
}

export interface OrthographicPictureOptions {
  view?: CameraPictureView;
  width?: number;
  height?: number;
  waitForViewDetail?: boolean;
  planeOrigin: Vec3;
  /** Unit length is not required. The normalized normal points toward the viewer. */
  planeNormal: Vec3;
  /** Direction that should point toward the top of the image. */
  imageUp?: Vec3;
  /** Omit to project the complete scene depth. */
  sectionThickness?: number;
}

export interface PerspectivePictureProjection {
  kind: "perspective";
  verticalFieldOfViewDegrees: number;
  aspectRatio: number;
}

export interface OrthographicPictureProjection {
  kind: "orthographic";
  planeOrigin: Vec3;
  planeNormal: Vec3;
  imageRight: Vec3;
  imageUp: Vec3;
  /** Auto-fitted center of the rendered rectangle on the requested plane. */
  viewCenter: Vec3;
  horizontalSpan: number;
  verticalSpan: number;
  /** Signed scene-meter distances along planeNormal from planeOrigin. */
  depthRange: [number, number];
  metersPerPixel: number;
  sectionThickness?: number;
}

export type PictureProjection =
  | PerspectivePictureProjection
  | OrthographicPictureProjection;

export interface PicturePointSample {
  pointId: number;
  pixel: Vec2;
  depth: number;
  cameraDistance: number;
  cameraPoint: Vec3;
  worldPoint: Vec3;
  color?: [number, number, number];
}

export type PointGeometryScope =
  | "complete-active-scene"
  | "picture-visible-subset"
  | "spatial-query";

export interface PointGeometryAsset {
  id: string;
  kind: "scene-points" | "visible-points";
  path: string;
  uri: string;
  mimeType: "application/octet-stream";
  format: "binary-little-endian-ply" | "copc";
  bytes: number;
  pointCount: number;
  coordinateSpace: "scene";
  scope: PointGeometryScope;
  subsetOf?: string;
  sourceOrigin?: Vec3;
  /** Internal bridge-to-worker source IDs; never included in ordinary MCP results. */
  selectedPointIds?: number[];
  query?: {
    volume?: SpatialVolume;
    exclusions?: SpatialVolume[];
    pointIdCount?: number;
    sourcePointCount: number;
  };
}

export interface ProjectedVolumeCorner {
  world: Vec3;
  pixel: Vec2;
  cameraDepth: number;
  inFrontOfCamera: boolean;
  insideImage: boolean;
}

export interface RegionBoundaryCrossingFace {
  face: "-x" | "+x" | "-y" | "+y" | "-z" | "+z";
  insidePointCount: number;
  outsidePointCount: number;
  crossingMatchCount: number;
  crossingCellCount: number;
  bandWidth: number;
  likelyClipped: boolean;
  crossingClusters?: RegionBoundaryCrossingCluster[];
}

export interface RegionBoundaryCrossingCluster {
  id: string;
  crossingMatchCount: number;
  crossingCellCount: number;
  outsidePointIds: number[];
  tangentialBounds: {
    min: Vec2;
    max: Vec2;
  };
}

export interface RegionBoundsObservation {
  id: string;
  kind: SpatialVolume["kind"];
  volume: SpatialVolume;
  requested: boolean;
  focused: boolean;
  sourcePointCount: number;
  eligiblePointCount: number;
  estimatedPointSpacing: number;
  corners: ProjectedVolumeCorner[];
  edges: Array<[number, number]>;
  boundaryCrossing: RegionBoundaryCrossingFace[];
}

export interface RegionBoundsImage {
  dataUrl: string;
  filename: string;
  regionBounds: RegionBoundsObservation[];
  contextUnclipped?: boolean;
}

export interface MeshGeometryAsset {
  id: string;
  meshId: string;
  method: "screened-poisson";
  path?: string;
  uri?: string;
  url: string;
  mimeType: "application/json";
  bytes?: number;
  vertexCount: number;
  faceCount: number;
  coordinateSpace: "scene";
}

export type PictureGeometrySnapshot = {
  sample: PicturePointSample[];
  poissonMeshes?: MeshGeometryAsset[];
} & (
  | { pointSize: number; scenePoints: PointGeometryAsset; visiblePoints: PointGeometryAsset }
  | { pointSize?: never; scenePoints?: never; visiblePoints?: never }
);

export interface RenderedCameraCapture {
  pictureId: string;
  dataUrl: string;
  annotatedDataUrl?: string;
  filename: string;
  capturedAt: string;
  width: number;
  height: number;
  /** Kept for compatibility with perspective pictures recorded before projection metadata. */
  fieldOfViewDegrees?: number;
  projection?: PictureProjection;
  camera: DroneSnapshot;
  droneId?: string;
  droneName?: string;
  focus?: DroneFocusState;
  modelRevision: number;
  /** Geometry-only signatures for focused scene objects at capture time. */
  objectGeometrySignatures?: Record<string, string>;
  visibility: SceneVisibilityState;
  fitEvaluation?: FitCaptureSummary;
  heatmap?: {
    onModel: boolean;
    outsideOnly: boolean;
    tolerance: number;
    focus?: FitFocusScope;
    pending: boolean;
  };
  visibleObjects: VisibleObjectObservation[];
  annotationLegend?: Array<{
    label: string;
    id: string;
  }>;
  regionBoundsImage?: RegionBoundsImage;
}

export interface CameraCapture extends RenderedCameraCapture {
  coordinates: CoordinateConvention;
  scene: ActiveSceneIdentity;
  geometry: PictureGeometrySnapshot;
}

export interface SceneVisibilityState {
  /** Optional only so older persisted scenes remain loadable. */
  sourceMesh?: boolean;
  pointCloud: boolean;
  cad: boolean;
  residualHeatmap: boolean;
}

export interface TaskViewpoint {
  sceneKey: string;
  viewpoint: UserViewpoint;
}

export interface UserViewpoint {
  source?: "live" | "task-start" | "saved-scene";
  capturedAt?: string;
  focus?: DroneFocusState;
  renderer?: "user" | "managed";
  viewportMode: ViewportMode;
  camera: DroneSnapshot;
  projection: PerspectivePictureProjection;
  visibility: SceneVisibilityState;
  modelRevision: number;
  picture?: CameraCapture;
}

export type ShapeKind = "sphere" | "box" | "cylinder";

export interface SphereParameters {
  radius: number;
}

export interface BoxParameters {
  size: Vec3;
}

export interface CylinderParameters {
  radius: number;
  height: number;
}

export type ShapeParameters =
  | SphereParameters
  | BoxParameters
  | CylinderParameters;

export interface ShapeCut {
  z: number;
  keep: "above" | "below";
}

export interface ShapePointConstruction {
  method: "manual-point-fit";
  pointIds: number[];
  points: Vec3[];
  pictureIds?: string[];
}

export interface ShapeState {
  id: string;
  name: string;
  kind: ShapeKind;
  position: Vec3;
  /** XYZ Euler rotation in degrees. Omitted values are treated as zero. */
  rotation?: Vec3;
  parameters: ShapeParameters;
  color: string;
  visible: boolean;
  cut?: ShapeCut;
  construction?: ShapePointConstruction;
}

export type SurfaceKind = "plane" | "cylinder" | "sphere" | "bspline";

export interface SurfaceFrame {
  origin: Vec3;
  rotation: Vec3;
}

export interface BsplineSurfaceParameters {
  degreeU: number;
  degreeV: number;
  knotsU: number[];
  knotsV: number[];
  /** Surface-local control grid indexed as [u][v]. */
  controlPoints: Vec3[][];
}

export type SurfaceParameters =
  | Record<string, never>
  | {
      radius: number;
    }
  | BsplineSurfaceParameters;

export interface BsplineSurfaceResiduals {
  count: number;
  rms: number;
  mean: number;
  median: number;
  p95: number;
  max: number;
  withinToleranceCount: number;
  withinToleranceFraction: number;
}

export interface BsplineSurfaceConstruction {
  method: "bspline-fit";
  objectId: string;
  regionId: string;
  pointSource: "region" | "potential-object-surface";
  sourcePointIds: number[];
  tolerance: number;
  residuals: BsplineSurfaceResiduals;
}

export interface SurfaceDomain {
  u: Vec2;
  v: Vec2;
}

export interface PlanarSurfaceBoundary {
  /** Outer boundary in the plane's local [u, v] coordinates. Closure is implicit. */
  outer: Vec2[];
  /** Inner boundary loops in local [u, v] coordinates. Closure is implicit. */
  holes: Vec2[][];
}

export interface SurfaceState {
  id: string;
  name: string;
  kind: SurfaceKind;
  frame: SurfaceFrame;
  parameters: SurfaceParameters;
  domain: SurfaceDomain;
  boundary?: PlanarSurfaceBoundary;
  color: string;
  visible: boolean;
  construction?: ShapePointConstruction;
  reconstruction?: BsplineSurfaceConstruction;
}

export interface ReconstructionSupportReport {
  accepted: boolean;
  confidence: number;
  supportedFaceFraction: number;
  escapedVertexFraction: number;
  retainedFaceFraction: number;
  componentCount: number;
  retainedComponentCount: number;
  reasons: string[];
}

export interface MeshReconstructionProvenance {
  method:
    | "manual"
    | "imported"
    | "source-topology"
    | "screened-poisson"
    | "minimum-obb"
    | "fixed-topology"
    | "polyfit";
  scope: "local" | "near-global" | "global";
  regionId?: string;
  scopeFraction?: number;
  support?: ReconstructionSupportReport;
  sourcePointIds?: number[];
  sourceFaceIds?: number[];
  sourceKey?: string;
  sourceTopologyKey?: string;
  pictureIds?: string[];
  asset?: {
    id: string;
    url: string;
    path?: string;
    uri?: string;
    bytes?: number;
    vertexCount: number;
    faceCount: number;
  };
}

export interface MeshState {
  topologyKey?: string;
  geometryAsset?: { projectFilePath: string; url: string };
  ifc?: IfcElement;
  id: string;
  name: string;
  vertices: Vec3[];
  faces: number[][];
  color: string;
  visible: boolean;
  reference?: boolean;
  reconstruction?: MeshReconstructionProvenance;
}

export type PointRegionMode = "inspect" | "exclude";

export interface PointRegionPointMaskMembership {
  kind: "point-mask";
  encoding: "base64-bitset-lsb0-v1";
  sourceKey: string;
  pointCloudPointCount: number;
  data: string;
}

export interface RegionFaceMaskMembership {
  kind: "face-mask";
  encoding: "base64-bitset-lsb0-v1";
  sourceKey: string;
  topologyKey: string;
  faceCount: number;
  data: string;
}

export interface RegionMeshMaskMembership {
  kind: "mesh-face-mask";
  encoding: "base64-bitset-lsb0-v1";
  meshId: string;
  topologyKey: string;
  faceCount: number;
  data: string;
}

export type RegionElementMembership =
  | PointRegionPointMaskMembership
  | RegionFaceMaskMembership
  | RegionMeshMaskMembership
  | { kind: "components"; ids: string[] };

export type PointRegionMembership =
  | { kind: "volume" }
  | PointRegionPointMaskMembership
  | { kind: "selection"; items: RegionElementMembership[] };

export type ExactRegionSelection =
  | { kind: "points" | "faces"; source_key: string; ids: number[] }
  | { kind: "mesh_faces"; mesh_id: string; topology_key: string; ids: number[] }
  | { kind: "components"; ids: string[] };

export type RegionSelection =
  | ExactRegionSelection
  | { items: ExactRegionSelection[] }
  | { kind: "unassigned" }
  | { project_file_path: string }
  | { membership: PointRegionMembership };

export interface PointRegionPatch {
  name?: string;
  mode?: PointRegionMode;
  reason?: string;
  volume?: SpatialVolume;
  membership?: PointRegionMembership;
  sourcePointCount?: number;
  eligiblePointCount?: number;
}

export interface PointRegionState {
  membershipAsset?: { projectFilePath: string; url: string };
  id: string;
  name: string;
  volume: SpatialVolume;
  sourcePointCount: number;
  eligiblePointCount: number;
  mode: PointRegionMode;
  reason?: string;
  membership?: PointRegionMembership;
}

export type SceneObjectClass =
  | "structure"
  | "opening"
  | "fixture"
  | "manufactured"
  | "freeform"
  | "context"
  | "noise"
  | "unresolved";

export type ObjectRepresentation =
  | "analytic"
  | "composed"
  | "source-topology"
  | "regional-poisson"
  | "exclude"
  | "unresolved";

export type SceneObjectStatus =
  | "planned"
  | "in-progress"
  | "modeled"
  | "validated"
  | "excluded"
  | "unresolved";

export type ObjectEvidence =
  | "observed"
  | "partially-observed"
  | "inferred-continuation"
  | "external-design";

export type ImportedModelFormat =
  | "glb"
  | "ply"
  | "stl"
  | "obj"
  | "step"
  | "ifc";

export type ImportedModelUnit =
  | "meters"
  | "millimeters"
  | "centimeters"
  | "inches"
  | "feet";

export type ImportedModelAnchor = "origin" | "bottom-center";

export interface ImportedModelSource {
  format: ImportedModelFormat;
  originalName: string;
  projectFilePath: string;
  unit: ImportedModelUnit;
  scaleMultiplier: number;
  scaleToMeters: number;
  sourceUpAxis: "Y" | "Z";
  anchor: ImportedModelAnchor;
  /** Applied about the selected anchor, in world X, then Y, then Z degrees. */
  rotation?: Vec3;
  /** Digest of the original STEP file used to generate this object's display mesh. */
  sha256?: string;
  /** Surface area evaluated on the imported STEP faces, in square meters. */
  stepSurfaceAreaM2?: number;
  importWarnings?: string[];
  /** World-space position of the selected model anchor, in meters. */
  position: Vec3;
}

export interface IfcElement {
  expressId: number;
  globalId: string;
  type: string;
  properties: Record<string, Record<string, string | number | boolean>>;
}

export interface ImportedModelPart {
  ifc?: IfcElement;
  name: string;
  vertices: Vec3[];
  faces: number[][];
  color?: string;
}

export type ObjectSurfacePolicy =
  | "watertight"
  | "continuous"
  | "open"
  | "not-applicable";

export type ObjectPlacementAnchorLabel =
  | "base"
  | "top"
  | "front"
  | "back";

export interface ObjectPlacementAnchor {
  label: ObjectPlacementAnchorLabel;
  point: Vec3;
  pictureId: string;
}

export interface ObjectPlacementEvidence {
  sourcePictureIds: string[];
  anchors: ObjectPlacementAnchor[];
  principalAxis: Vec3;
  proxyComponentId: string;
  proxyPictureIds: string[];
  verified: boolean;
  notes?: string;
}

export interface OrthogonalPictureIds {
  positiveX: string;
  negativeX: string;
  positiveY: string;
  negativeY: string;
  positiveZ: string;
  negativeZ: string;
}

export interface ObjectMeasurementEvidence {
  regionId: string;
  regionVolume: SpatialVolume;
  unfocusedCloudPictureIds: OrthogonalPictureIds;
  regionBoundsPictureIds: OrthogonalPictureIds;
  boundaryReviews?: Array<{
    face: RegionBoundaryCrossingFace["face"];
    clusterId?: string;
    classification:
      | "attachment-interface"
      | "other-object"
      | "target-continuation"
      | "unrelated-crossing";
    evidencePictureIds?: [string, string];
    crossingPointIds?: number[];
    relatedObjectId?: string;
    notes: string;
  }>;
}

export interface ObjectOrthogonalFinalEvidence {
  regionId: string;
  modelRevision: number;
  overlayPictureIds: OrthogonalPictureIds;
}

export interface ObjectSharedFinalEvidence {
  modelRevision: number;
  sharedOverlayPictureIds: string[];
}

export type ObjectFinalEvidence =
  | ObjectOrthogonalFinalEvidence
  | ObjectSharedFinalEvidence;

export interface ObjectReconstructionEvidence {
  /**
   * Present only after the detailed per-object OBB workflow was required.
   * Clean atlas pictures and mapped source point IDs are the default evidence.
   */
  measurement?: ObjectMeasurementEvidence;
  final?: ObjectFinalEvidence;
}

export type ObjectSurfaceExtractionStatus =
  | "queued"
  | "running"
  | "ready"
  | "failed";

export interface ObjectSurfaceExtractionState {
  status: ObjectSurfaceExtractionStatus;
  pictures: Array<{
    pictureId: string;
    maskImagePath: string;
    coloredImagePath: string;
    pointIds: number[];
  }>;
  pointIds: number[];
  error?: string;
}

export interface SceneObjectState {
  id: string;
  name: string;
  objectDescription?: string;
  discoveryPictureIds?: string[];
  surfaceExtraction?: ObjectSurfaceExtractionState;
  class: SceneObjectClass;
  /** Approximate atlas-derived OBB; absent until potential-surface mapping finishes. */
  planningVolume?: SpatialVolume;
  visibility: "clear" | "partial" | "occluded";
  evidence: ObjectEvidence;
  confidence: number;
  representation: ObjectRepresentation;
  surfacePolicy: ObjectSurfacePolicy;
  validationRule: string;
  relationships: string[];
  status: SceneObjectStatus;
  componentIds: string[];
  sourceRegionIds?: string[];
  inferredComponentIds?: string[];
  childObjectIds?: string[];
  parentObjectId?: string;
  assignedDroneId?: string;
  regionId?: string;
  inferenceReason?: string;
  placement?: ObjectPlacementEvidence;
  reconstructionEvidence?: ObjectReconstructionEvidence;
  importedModel?: ImportedModelSource;
  notes?: string;
  color: string;
  visible: boolean;
}

export interface FitStatistics {
  count: number;
  mean: number;
  median: number;
  p95: number;
  max: number;
  rmse: number;
  withinTolerance: number;
  coverage: number;
}

export interface SpatialFitStatistics {
  cellSize: number;
  cellCount: number;
  passingCells: number;
  requiredCellCoverage: number;
  coverage: number;
  meanCellCoverage: number;
  p10CellCoverage: number;
  worstCellCoverage: number;
}

export interface FitScaleResult {
  label: "fine" | "target" | "coarse";
  tolerance: number;
  cloudToCad: FitStatistics;
  cadToCloud: FitStatistics;
  cloudSpatial: SpatialFitStatistics;
  cadSpatial: SpatialFitStatistics;
}

export interface EntityFitResult {
  id: string;
  kind: SceneObjectKind;
  cloudAssignments: number;
  cadSamples: number;
  cloudToCad: FitStatistics;
  cadToCloud: FitStatistics;
  accepted: boolean;
}

export interface ResidualRegion {
  center: Vec3;
  volume: SpatialVolume;
  pointCount: number;
  mean: number;
  max: number;
}

export interface FitEvaluationOptions {
  tolerance?: number;
  minCoverage?: number;
  minEntityCoverage?: number;
  minSpatialCoverage?: number;
  minCellCoverage?: number;
  cloudSampleLimit?: number;
  cadSampleLimit?: number;
  showHeatmap?: boolean;
}

export interface FitFocusScope extends DroneFocusState {
  droneId: string;
}

export interface ResolvedFitEvaluationOptions {
  tolerance: number;
  minCoverage: number;
  minEntityCoverage: number;
  minSpatialCoverage: number;
  minCellCoverage: number;
  cloudSampleLimit: number;
  cadSampleLimit: number;
  showHeatmap: boolean;
}

export interface FitEvaluationResult {
  evaluationVersion: 2;
  evaluatedAt: string;
  modelRevision: number;
  /** Geometry-only signatures for focused scene objects at evaluation time. */
  targetGeometrySignatures?: Record<string, string>;
  accepted: boolean;
  tolerance: number;
  toleranceSource: "default" | "explicit";
  estimatedPointSpacing: number;
  cloudToCad: FitStatistics;
  cadToCloud: FitStatistics;
  scales: FitScaleResult[];
  spatial: {
    cloudToCad: SpatialFitStatistics;
    cadToCloud: SpatialFitStatistics;
  };
  distanceMethod: {
    /** Source point samples to supported CAD geometry using hybrid exact distances. */
    cloudToCad: "hybrid-exact";
    /** CAD surface samples to source triangles when available, otherwise source points. */
    cadToCloud: "surface-sampled" | "source-triangles";
  };
  entities: EntityFitResult[];
  worstRegions: ResidualRegion[];
  reasons: string[];
  warnings: string[];
  focus?: FitFocusScope;
  sampling: {
    cloudPoints: number;
    totalCloudPoints: number;
    activeCloudPoints: number;
    excludedCloudPoints: number;
    excludedFraction: number;
    outsideFocusPoints?: number;
    exclusionRegions: Array<{
      id: string;
      pointCount: number;
      reason: string;
    }>;
    supportCloudPoints: number;
    supportMeshTriangles?: number;
    cadPoints: number;
    inferredCadEntityIds?: string[];
    strategy: "voxel-balanced" | "provided";
    occupiedCloudCells: number;
    approximate: boolean;
  };
  options: ResolvedFitEvaluationOptions;
}

export interface FitCaptureSummary {
  evaluatedAt: string;
  modelRevision: number;
  targetGeometrySignatures?: Record<string, string>;
  accepted: boolean;
  tolerance: number;
  focus?: FitFocusScope;
}

export interface CadgroundSnapshot {
  /** Compatibility alias for the currently selected drone camera. */
  camera: DroneSnapshot;
  drones?: DroneState[];
  selectedDroneId?: string;
  viewportMode?: ViewportMode;
  modelRevision: number;
  visibility: SceneVisibilityState;
  shapes: ShapeState[];
  surfaces: SurfaceState[];
  meshes: MeshState[];
  objects: SceneObjectState[];
  regions: PointRegionState[];
  fitEvaluation?: FitEvaluationResult;
  selectedObjectId?: string;
}

export type CadgroundCommand =
  | { type: "camera.move"; args: CameraMove & { droneId?: string } }
  | {
      type: "camera.rotate";
      args: CameraRotation & { droneId?: string };
    }
  | {
      type: "camera.lookAt";
      args: { target: Vec3; droneId?: string };
    }
  | { type: "camera.reset"; args?: { droneId?: string } }
  | {
      type: "camera.takePicture";
      args?: CameraPictureOptions & { droneId?: string };
    }
  | { type: "drone.spawn"; args?: { name?: string } }
  | { type: "drone.select"; args: { id: string } }
  | { type: "drone.delete"; args: { id: string } }
  | {
      type: "focus.set";
      args: {
        droneId?: string;
        regionId?: string;
        volume?: SpatialVolume;
        objectIds?: string[];
      };
    }
  | { type: "focus.clear"; args?: { droneId?: string } }
  | { type: "viewport.set"; args: { mode: ViewportMode } }
  | {
      type: "shape.add";
      args: {
        kind: ShapeKind;
        position?: Vec3;
        rotation?: Vec3;
        parameters?: ShapeParameters;
        construction?: ShapePointConstruction;
      };
    }
  | {
      type: "shape.update";
      args: {
        id: string;
        position?: Vec3;
        rotation?: Vec3;
        parameters?: ShapeParameters;
      };
    }
  | { type: "shape.delete"; args: { id: string } }
  | { type: "shape.cut"; args: { id: string; cut: ShapeCut } }
  | { type: "shape.clearCut"; args: { id: string } }
  | {
      type: "surface.add";
      args: {
        kind: SurfaceKind;
        name?: string;
        frame?: Partial<SurfaceFrame>;
        parameters?: SurfaceParameters;
        domain?: SurfaceDomain;
        boundary?: PlanarSurfaceBoundary;
        construction?: ShapePointConstruction;
        reconstruction?: BsplineSurfaceConstruction;
      };
    }
  | {
      type: "surface.update";
      args: {
        id: string;
        frame?: Partial<SurfaceFrame>;
        parameters?: SurfaceParameters;
      };
    }
  | { type: "surface.delete"; args: { id: string } }
  | {
      type: "surface.trim";
      args: {
        id: string;
        domain?: SurfaceDomain;
        boundary?: PlanarSurfaceBoundary;
      };
    }
  | {
      type: "mesh.add";
      args: {
        name?: string;
        vertices: Vec3[];
        faces: number[][];
        reference?: boolean;
        reconstruction?: MeshReconstructionProvenance;
      };
    }
  | {
      type: "mesh.update";
      args: {
        id: string;
        name?: string;
        vertices?: Vec3[];
        faces?: number[][];
      };
    }
  | { type: "mesh.delete"; args: { id: string } }
  | {
      type: "component.update";
      args: {
        id: string;
        name?: string;
        color?: string;
        visible?: boolean;
      };
    }
  | { type: "component.delete"; args: { id: string } }
  | {
      type: "object.create";
      args: {
        object: SceneObjectState;
      };
    }
  | {
      type: "object.update";
      args: {
        id: string;
        patch: Partial<Omit<SceneObjectState, "id">>;
      };
    }
  | { type: "object.delete"; args: { id: string } }
  | {
      type: "object.merge";
      args: {
        ids: string[];
        name?: string;
        color?: string;
      };
    }
  | { type: "object.unmerge"; args: { id: string } }
  | {
      type: "object.move";
      args: {
        id: string;
        translation: Vec3;
        rotation?: Vec3;
      };
    }
  | {
      type: "region.add";
      args: {
        volume?: SpatialVolume;
        selection?: RegionSelection;
        sourcePointCount?: number;
        eligiblePointCount?: number;
        mode?: PointRegionMode;
        reason?: string;
        name?: string;
        membership?: PointRegionMembership;
      };
    }
  | {
      type: "region.update";
      args: PointRegionPatch & { id: string; selection?: RegionSelection };
    }
  | { type: "region.delete"; args: { id: string } }
  | {
      type: "selection.set";
      args: {
        id?: string;
      };
    }
  | {
      type: "visibility.set";
      args: Partial<SceneVisibilityState>;
    }
  ;
