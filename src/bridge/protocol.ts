import type {
  CadgroundCommand,
  CadgroundSnapshot,
  CameraCapture,
  CoordinateConvention,
  DroneFocusState,
  DroneSnapshot,
  FitEvaluationOptions,
  ImportedModelAnchor,
  ImportedModelUnit,
  MeshState,
  ObjectSurfacePolicy,
  OrthographicPictureOptions,
  PointHighlightEvent,
  SceneSourceIdentity,
  SpatialVolume,
  Vec2,
  Vec3,
  UserViewpoint,
} from "../core/types";
import type {
  PotentialRelationship,
  RelationshipAnalysis,
} from "../validation/relationships";
import type { PoissonReconstructionControls } from "../poisson/types";

export const BROWSER_PROTOCOL_VERSION = 42;
export const MAX_BROWSER_MESSAGE_BYTES = 64 * 1024 * 1024;

export interface PointCloudSummary {
  name: string;
  pointCount: number;
  topology?: {
    kind: "points" | "triangle-mesh";
    faceCount: number;
    topologyKey?: string;
  };
  sourceKey?: string;
  sourceTransform?: number[];
  geometryAsset?: { projectFilePath?: string; url: string };
  volume: SpatialVolume;
  centroid: Vec3;
}

export interface SharedSceneState extends CadgroundSnapshot {
  coordinates: CoordinateConvention;
  pointCloud: PointCloudSummary;
}

export type BrowserSceneSource = SceneSourceIdentity;

export interface BrowserSceneDocument {
  source: BrowserSceneSource;
  scene: SharedSceneState;
}

export interface SharedMeshPatch
  extends Omit<MeshState, "vertices" | "faces"> {
  vertexCount: number;
  faceCount: number;
}

export interface SharedMeshSummary extends SharedMeshPatch {
  volume: SpatialVolume;
}

export interface PotentialSurfaceExtractionResult {
  id: string;
  classification: "potential";
  pictureId: string;
  objectDescription: string;
  coloredImagePath: string;
  pointIds: number[];
  pointCount: number;
  volume: SpatialVolume;
}

export interface SceneAtlasSummary {
  key: string;
  status: "empty" | "in-progress" | "complete";
  pictureIds: string[];
  significantPatchCount: number;
  coveredPatchCount: number;
  uncoveredPatchIds: string[];
  coverageFraction: number;
  contactSheetPath?: string;
  updatedAt: string;
}

export interface CompactSharedSceneState
  extends Omit<SharedSceneState, "meshes"> {
  meshes: SharedMeshSummary[];
}

export interface SharedScenePatch
  extends Omit<SharedSceneState, "meshes"> {
  meshes: SharedMeshPatch[];
}

export interface BrowserScenePatchDocument {
  source: BrowserSceneSource;
  scene: SharedScenePatch;
}

export type RegistrationCaptureRole =
  | "empty"
  | "cloud-only"
  | "cad-only"
  | "overlay";

export interface RegistrationCaptureSet {
  captures: Array<{
    role: RegistrationCaptureRole;
    picture: CameraCapture;
  }>;
}

export interface McpToolTraceEntry {
  id: string;
  tool: string;
  phase: "started" | "completed" | "failed";
  timestamp: string;
  workspaceId?: string;
  runId?: string;
  stageId?: string;
  agentRole?: "builder" | "qa";
  arguments?: Record<string, unknown>;
  result?: unknown;
  durationMs?: number;
  error?: string;
}

export interface RegistrationAgreement {
  silhouette: boolean;
  boundaries: boolean;
  orientation: boolean;
  position: boolean;
}

export interface RegistrationImageMetrics {
  differenceThreshold: number;
  dilationRadius: number;
  cloudPixelCount: number;
  cadPixelCount: number;
  cadSupport: number;
  cloudCoverage: number;
  silhouetteIou: number;
  centroidOffset: number;
  areaRatio: number;
  passed: boolean;
  reasons: string[];
}

export interface RegistrationReviewInput {
  targetId: string;
  emptyPictureId: string;
  cloudOnlyPictureId: string;
  cadOnlyPictureId: string;
  overlayPictureId: string;
  agreement: RegistrationAgreement;
  notes: string;
}

export interface RegistrationReviewRecord extends RegistrationReviewInput {
  id: string;
  reviewedAt: string;
  modelRevision: number;
  sceneSource: SceneSourceIdentity;
  camera: DroneSnapshot;
  focus: DroneFocusState;
  visibleTargetIds: string[];
  imageMetrics: RegistrationImageMetrics;
  passed: boolean;
}

export type RelationshipReviewKind =
  | "supported-by"
  | "attached-to"
  | "intentional-contact"
  | "intentional-penetration"
  | "false-positive";

export interface RelationshipReviewInput {
  leftId: string;
  rightId: string;
  relationship: RelationshipReviewKind;
  pictureIds: [string, string];
  notes: string;
}

export interface RelationshipReviewRecord extends RelationshipReviewInput {
  id: string;
  reviewedAt: string;
  modelRevision: number;
  sceneSource: SceneSourceIdentity;
  pairId: string;
  cameras: [DroneSnapshot, DroneSnapshot];
}

export interface RegistrationTargetStatus {
  id: string;
  componentIds: string[];
  qualifyingReviewIds: string[];
  coveredComponentIds: string[];
  passed: boolean;
}

export interface ObjectReconstructionGateStatus {
  id: string;
  status: string;
  componentIds: string[];
  measurementEvidencePassed: boolean;
  finalEvidencePassed: boolean;
  passed: boolean;
  reasons: string[];
}

export interface SurfaceIntegrityStatus {
  objectId: string;
  policy: ObjectSurfacePolicy;
  componentIds: string[];
  passed: boolean;
  reasons: string[];
}

export interface ReconstructionGateState {
  modelRevision: number;
  objects: ObjectReconstructionGateStatus[];
  unownedComponentIds: string[];
  surfaceIntegrity: SurfaceIntegrityStatus[];
  registrationTargets: RegistrationTargetStatus[];
  relationshipAnalysis: RelationshipAnalysis;
  unresolvedRelationships: PotentialRelationship[];
  registrationReviews: RegistrationReviewRecord[];
  relationshipReviews: RelationshipReviewRecord[];
}

export interface ReconstructionTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ReconstructionToolStat {
  callCount: number;
  failedCallCount: number;
  durationMs: number;
}

export interface ReconstructionToolUsage extends ReconstructionToolStat {
  byTool: Record<string, ReconstructionToolStat>;
}

export interface ReconstructionStageState {
  id: string;
  kind: "builder" | "qa";
  round: number;
  status: "running" | "paused" | "completed" | "failed" | "stopped";
  model: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationMs?: number;
  sessionId?: string;
  modelRevisionBefore: number;
  modelRevisionAfter?: number;
  tokenUsage?: ReconstructionTokenUsage;
  toolUsage: ReconstructionToolUsage;
}

export interface ReconstructionQaInventoryItem {
  name: string;
  kind: string;
  evidencePictureIds: string[];
}

export interface ReconstructionQaFinding {
  severity: "blocker" | "major" | "minor";
  category:
    | "missing-object"
    | "wrong-identity"
    | "unsupported-object"
    | "position"
    | "orientation"
    | "dimensions"
    | "boundary"
    | "coverage"
    | "topology"
    | "intersection"
    | "relationship"
    | "other";
  objectIds: string[];
  componentIds: string[];
  description: string;
  evidencePictureIds: string[];
  requiredAction: string;
}

export interface ReconstructionQaReport {
  round: number;
  verdict: "pass" | "fail";
  auditedModelRevision: number;
  summary: string;
  pictureIds: string[];
  observedInventory: ReconstructionQaInventoryItem[];
  findings: ReconstructionQaFinding[];
}

export interface ReconstructionRunState {
  id: string;
  status:
    | "running"
    | "paused"
    | "stopping"
    | "stopped"
    | "completed"
    | "partial"
    | "failed";
  model: string;
  instructions?: string;
  maxQaDepth: number;
  completedQaDepth: number;
  currentStageId?: string;
  stages: ReconstructionStageState[];
  qaReports: ReconstructionQaReport[];
  artifactDirectory?: string;
  sceneExportPath?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  message: string;
  finalMessage?: string;
  error?: string;
  qualityGate?: {
    passed: boolean;
    reasons: string[];
    qualifyingPictureIds: string[];
    qualifyingRegistrationReviewIds: string[];
    unresolvedRelationshipPairIds: string[];
    unresolvedObjectIds: string[];
  };
}

export type BrowserCommand =
  | CadgroundCommand
  | { type: "chat.askQuestion"; args: { conversationId: string; question: string; options?: string[] } }
  | { type: "scene.export"; args: { format: "glb" | "step" | "stl"; scope?: "visible" | "all"; projectFilePath?: string } }
  | {
      type: "model.import";
      args: {
        projectFilePath: string;
        name?: string;
        unit?: ImportedModelUnit;
        scaleMultiplier?: number;
        sourceUpAxis?: "Y" | "Z";
        anchor?: ImportedModelAnchor;
        rotation?: Vec3;
        position?: Vec3;
      };
    }
  | {
      type: "viewport.getUserViewpoint";
      args: {
        /** Server-owned task snapshot, accepted only by the managed renderer. */
        viewpoint?: UserViewpoint;
        includePicture: boolean;
        width?: number;
        height?: number;
        waitForViewDetail?: boolean;
      };
    }
  | {
      type: "scene.get";
      args?: { meshTopology?: "full" | "summary" };
    }
  | {
      type: "pointCloud.getAsset";
      args?: {
        regionId?: string;
        applyExclusions?: boolean;
        volume?: SpatialVolume;
        exclusions?: SpatialVolume[];
        pointIds?: number[];
      };
    }
  | {
      type: "picture.takeOrthographic";
      args: OrthographicPictureOptions;
    }
  | {
      type: "registration.captureSet";
      args?: { droneId?: string };
    }
  | {
      type: "fit.evaluate";
      args?: FitEvaluationOptions & { droneId?: string };
    }
  | {
      type: "poisson.reconstruct";
      args?: {
        regionId?: string;
        name?: string;
        controls?: PoissonReconstructionControls;
      };
    }
  | {
      type: "region.reconstruct";
      args: {
        regionId: string;
        name?: string;
        controls?: PoissonReconstructionControls;
      };
    }
  | {
      type: "picture.pick";
      args: {
        pictureId: string;
        x: number;
        y: number;
      };
    }
  | {
      type: "picture.get";
      args: {
        pictureId: string;
      };
    }
  | {
      type: "picture.pickMany";
      args: {
        pictureId: string;
        pixels: Vec2[];
        searchRadius?: number;
      };
    }
  | {
      type: "picture.pickNearestVisible";
      args: {
        pictureId: string;
      };
    }
  | {
      type: "trace.record";
      args: {
        entry: McpToolTraceEntry;
      };
    }
  | {
      type: "registration.review";
      args: RegistrationReviewInput;
    }
  | {
      type: "relationship.review";
      args: RelationshipReviewInput;
    }
  | {
      type: "reconstructionGate.get";
    }
  | {
      type: "sceneAtlas.get";
    }
  | {
      type: "sceneAtlas.observe";
      args: { pictureId: string };
    }
  | {
      type: "surface.extractPotential";
      args: {
        pictureId: string;
        objectDescription: string;
      };
    };

export interface BridgeRequest {
  kind: "request";
  id: string;
  command: BrowserCommand;
}

export interface BrowserHello {
  kind: "hello";
  pageId: string;
  protocolVersion: number;
  sceneId?: string;
  managedToken?: string;
  document: BrowserSceneDocument;
}

export interface BrowserScenePublish {
  kind: "scene.publish";
  pageId: string;
  baseRevision: number;
  document: BrowserSceneDocument;
}

export interface BrowserScenePatch {
  kind: "scene.patch";
  pageId: string;
  baseRevision: number;
  document: BrowserScenePatchDocument;
}

export interface BrowserPicturePublish {
  kind: "picture.publish";
  pageId: string;
  picture: CameraCapture;
}

export type BrowserClientMessage =
  | BrowserHello
  | BrowserScenePublish
  | BrowserScenePatch
  | BrowserPicturePublish
  | BridgeResponse;

export interface SharedSessionSnapshot {
  revision: number;
  document: BrowserSceneDocument;
}

export interface SessionBootstrap {
  kind: "session.bootstrap";
  session: SharedSessionSnapshot;
  traces: McpToolTraceEntry[];
  pictures: CameraCapture[];
  reconstruction?: ReconstructionRunState;
}

export interface BrowserProtocolAccepted {
  kind: "protocol.accepted";
  protocolVersion: number;
}

export interface SessionApply {
  kind: "session.apply";
  session: SharedSessionSnapshot;
  sourcePageId?: string;
}

export interface SceneSaved {
  kind: "scene.saved";
  revision: number;
}

export interface SceneConflict {
  kind: "scene.conflict";
  session: SharedSessionSnapshot;
  error: string;
}

export interface SessionPatch {
  kind: "session.patch";
  revision: number;
  document: BrowserScenePatchDocument;
  sourcePageId?: string;
}

export interface TraceRecord {
  kind: "trace.record";
  entry: McpToolTraceEntry;
}

export interface PictureRecord {
  kind: "picture.record";
  picture: CameraCapture;
}

export interface PointHighlightRecord {
  kind: "point.highlight";
  highlights: PointHighlightEvent[];
}

export interface ReconstructionRecord {
  kind: "reconstruction.record";
  run: ReconstructionRunState;
}

export interface WorkspaceReset {
  kind: "workspace.reset";
}

export type HubBrowserMessage =
  | BridgeRequest
  | BrowserProtocolAccepted
  | SessionBootstrap
  | SessionApply
  | SessionPatch
  | SceneSaved
  | { kind: "scene.saveFailed"; revision: number; error: string }
  | SceneConflict
  | TraceRecord
  | PictureRecord
  | PointHighlightRecord
  | ReconstructionRecord
  | WorkspaceReset;

export type BridgeResponse =
  | {
      kind: "response";
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      kind: "response";
      id: string;
      ok: false;
      error: string;
    };
