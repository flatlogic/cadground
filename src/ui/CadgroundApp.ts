import type { PointRegionPatch, RegionSelection } from "../core/types";
import { regionElements, regionMembershipCounts, regionMaskCount, meshTopologyKey, regionVolumeExclusions, validateRegionMembership } from "../geometry/regionMembership";
import { regionHitKey, type RegionHit, type RegionBrushTargets } from "../viewer/regionPicking";
import { sourceTopologyKey } from "../geometry/sourceGeometry";
import { mm as millimetres } from "../fit/heatmap";
import { heatmapPanel, renderHeatmapPanel } from "./heatmapPanel";
import { documentationLink } from "./documentationLink";
import brandMark from "../design-system/assets/cadground-mark.svg";
import { meshGeometryBounds, unionGeometryBounds } from "../geometry/bounds";
import { isProjectModelPath, uploadRejection } from "../uploadPolicy";
import { applyUploadAccept, loadUploadPolicy } from "./uploadPolicy";
import "./editor-simplification.scss";
import { ModelUploadProgress } from "./ModelUploadProgress";
import { createDemoPointCloud } from "../clouds/demoCloud";
import {
  loadSceneAssetUrl,
  type LoadedPointCloud,
} from "../clouds/loadPointCloud";
import { summarizePointCloud } from "../clouds/summarizePointCloud";
import {
  CopcPointCloudStream,
  type CopcStreamState,
} from "../clouds/CopcPointCloudStream";
import type {
  BrowserSceneDocument,
  BrowserSceneSource,
  McpToolTraceEntry,
  PointCloudSummary,
  RegistrationCaptureSet,
  ReconstructionRunState,
  SharedSceneState,
} from "../bridge/protocol";
import type { CadgroundEngine } from "../core/CadgroundEngine";
import type {
  CadgroundSnapshot,
  BsplineSurfaceParameters,
  CameraCapture,
  CameraPictureOptions,
  CameraPictureView,
  CoordinateConvention,
  FitEvaluationOptions,
  FitEvaluationResult,
  FitFocusScope,
  ImportedModelAnchor,
  ImportedModelUnit,
  MeshGeometryAsset,
  MeshState,
  ObjectEvidence,
  ObjectPickResult,
  ObjectRepresentation,
  ObjectSurfacePolicy,
  OrthographicPictureOptions,
  PointRegionMode,
  PointRegionMembership,
  PointRegionState,
  PointGeometryAsset,
  PointHighlightEvent,
  RenderedCameraCapture,
  SceneObjectClass,
  SceneObjectState,
  SceneObjectStatus,
  SceneVisibilityState,
  ShapeKind,
  ShapeParameters,
  ShapeState,
  SpatialVolume,
  SurfaceDomain,
  SurfaceKind,
  SurfaceParameters,
  SurfaceState,
  UserViewpoint,
  TaskViewpoint,
  Vec2,
  Vec3,
} from "../core/types";
import {
  MODEL_IMPORT_EXTENSIONS,
  MODEL_UNIT_SCALE_TO_METERS,
  modelDimensions,
  parseModelFile,
  prepareImportedModel,
  type ModelImportOptions,
  type ParsedModel,
} from "../import/modelImport";
import type {
  PoissonMeshAsset,
  PoissonReconstructionControls,
  PoissonReconstructionResult,
} from "../poisson/types";
import type {
  IndexedMeshExtractionStatistics,
} from "../reconstruction/extractIndexedMesh";
import { DEFAULT_TOLERANCE, type PointCloudSample } from "../fit/evaluateFit";
import {
  isUsableBoundingBox,
  orientedBoundingBoxFromPoints,
} from "../geometry/manualBoundingBox";
import {
  createPointRegionMask,
  decodePointRegionMask,
  encodePointRegionMask,
  POINT_REGION_MASK_ENCODING,
  setPointRegionMaskPoint,
} from "../geometry/pointRegionMask";
import {
  parseSceneExport,
  serializeSceneExport,
} from "../persistence/sceneExchange";
import { portableCadScene } from "../persistence/portableCadScene";
import {
  MAX_POINT_CLOUD_UPLOAD_BYTES,
  type PointCloudConversionCatalogEntry,
} from "../conversion/types";
import { appAssetUrl, sessionHubUrl } from "../runtimeUrls";
import { sceneSourceKey, sceneUrlValue } from "../sceneIdentity";
import {
  demoSceneById,
  type DemoSceneDefinition,
} from "../demoScenes";
import {
  CadgroundViewer,
  type OverviewNavigationMode,
  type ViewportPointPick,
} from "../viewer/CadgroundViewer";
import {
  normalizeWorkspaceId,
  urlForWorkspace,
} from "../workspaces";
import { Box3, Euler, Matrix4, Vector3, type BufferGeometry } from "three";

const MAX_PICTURE_CARDS = 20;
const MAX_RETAINED_PICTURES = 300;
const NEAR_GLOBAL_POISSON_POINT_FRACTION = 0.65;
const COORDINATES: CoordinateConvention = {
  units: "meters",
  handedness: "right",
  upAxis: "Z",
};

const formatByteCount = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
};

type CadComponent =
  | ShapeState
  | SurfaceState
  | MeshState;

type SceneListEntry = CadComponent | SceneObjectState;

interface ManualBoundingBoxDraft {
  name: string;
  points: ViewportPointPick[];
}

type RegionBrushOperation = "add" | "remove" | "navigate";

interface RegionBrushStroke {
  selected: boolean;
  hits: RegionHit[];
}

interface RegionBrushDraft {
  name: string;
  hits: Map<string, RegionHit>;
  targets: RegionBrushTargets;
  operation: RegionBrushOperation;
  radius: number;
  strokes: RegionBrushStroke[];
  activeStroke?: {
    pointerId: number;
    lastClientX: number;
    lastClientY: number;
    selected: boolean;
    changedHits: RegionHit[];
  };
}

class ProjectFileUploadError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ProjectFileUploadError";
    this.status = status;
  }
}

export interface PoissonReconstructionRequest {
  regionId?: string;
  name?: string;
  controls?: PoissonReconstructionControls;
}

export interface PoissonReconstructionSummary {
  scope: "scene-reference" | "region-cad" | "region-reference";
  regionId?: string;
  asset?: {
    id: string;
    url: string;
  };
  mesh: {
    id: string;
    name: string;
    reference: boolean;
  };
  statistics: PoissonReconstructionResult["statistics"];
  warnings: string[];
  supportReport: PoissonReconstructionResult["supportReport"];
}

export interface RegionReconstructionRequest {
  regionId: string;
  name?: string;
  controls?: PoissonReconstructionControls;
}

export interface CadgroundAppOptions {
  workspaceId: string;
  startScreen?: boolean;
}

export interface PointCloudUploadProgress {
  phase: "uploading" | "processing" | "loading";
  message: string;
  loadedBytes?: number;
  totalBytes?: number;
  percent?: number;
}

export interface PointCloudUploadResult {
  id: string;
  name: string;
  pointCount: number;
  sourcePointCount?: number;
  sampled: boolean;
}

interface CopcPointSampleResponse {
  points: Vec3[];
  sourcePointIds: number[];
  supportPoints: Vec3[];
  sourcePointCount: number;
  insideScopePointCount: number;
  eligiblePointCount: number;
  excludedPointCount: number;
}

export interface RegionReconstructionSummary {
  scope: "region-cad" | "region-reference";
  regionId: string;
  method: "source-topology" | "screened-poisson";
  asset?: {
    id: string;
    url: string;
  };
  mesh: {
    id: string;
    name: string;
    reference: boolean;
  };
  statistics:
    | IndexedMeshExtractionStatistics
    | PoissonReconstructionResult["statistics"];
  warnings: string[];
  supportReport?: PoissonReconstructionResult["supportReport"];
}

const objectUrlFromDataUrl = (dataUrl: string): string => {
  const match = /^data:([^;,]+);base64,(.+)$/.exec(dataUrl);
  if (!match?.[1] || !match[2]) {
    throw new Error("The camera returned an invalid image.");
  }

  const binary = window.atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return URL.createObjectURL(new Blob([bytes], { type: match[1] }));
};

const filenameSegment = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "scene";

export const resolvePictureVisibility = (
  view: CameraPictureView | undefined,
  sourceMeshAvailable: boolean,
  pointCloudAvailable = true,
): SceneVisibilityState | undefined => {
  if (view === undefined || view === "current") {
    return undefined;
  }
  if (view === "mesh" && !sourceMeshAvailable) {
    throw new Error(
      "This scene has no textured source mesh. Choose points, CAD, or current.",
    );
  }
  switch (view) {
    case "mesh":
      return {
        sourceMesh: true,
        pointCloud: false,
        cad: false,
        residualHeatmap: false,
      };
    case "points":
      if (!pointCloudAvailable) {
        throw new Error("This scene has no point cloud. Choose CAD or current.");
      }
      return {
        sourceMesh: false,
        pointCloud: true,
        cad: false,
        residualHeatmap: false,
      };
    case "mesh-points":
      return {
        sourceMesh: sourceMeshAvailable,
        pointCloud: pointCloudAvailable,
        cad: !sourceMeshAvailable && !pointCloudAvailable,
        residualHeatmap: false,
      };
    case "cad":
      return {
        sourceMesh: false,
        pointCloud: false,
        cad: true,
        residualHeatmap: false,
      };
    case "mesh-cad":
      return {
        sourceMesh: sourceMeshAvailable,
        pointCloud: false,
        cad: true,
        residualHeatmap: false,
      };
    case "points-cad":
      return {
        sourceMesh: false,
        pointCloud: pointCloudAvailable,
        cad: true,
        residualHeatmap: false,
      };
    case "all":
      return {
        sourceMesh: sourceMeshAvailable,
        pointCloud: pointCloudAvailable,
        cad: true,
        residualHeatmap: false,
      };
    default:
      throw new Error(`Unsupported picture view: ${String(view)}`);
  }
};

export class CadgroundApp {
  private readonly root: HTMLElement;
  private readonly engine: CadgroundEngine;
  private readonly viewer: CadgroundViewer;
  private readonly workspaceId: string;
  private readonly startScreen: boolean;
  private selectedShapeId?: string;
  private selectedSurfaceId?: string;
  private selectedMeshId?: string;
  private selectedRegionId?: string;
  private selectedSceneObjectId?: string;
  private sceneObjectEditorMode: "closed" | "create" | "edit" =
    "closed";
  private readonly mergeSelection = new Set<string>();
  private lastInspectorState = "";
  private lastSurfaceInspectorState = "";
  private lastMeshInspectorState = "";
  private lastRegionInspectorState = "";
  private lastObjectInspectorState = "";
  private lastSceneObjectEditorState = "";
  private beforeHeatmap?: SceneVisibilityState;
  private beforeIsolation?: SceneVisibilityState;
  private savedHeatmapKey = "";
  private heatmapError?: string;
  private copcFitSample?: { key: string; cloud: PointCloudSample };
  private lastScanLayers = { pointCloud: true, sourceMesh: false };
  private poissonRunning = false;
  private noticeTimer?: number;
  private pointCloud!: PointCloudSummary;
  private readonly traceRows = new Map<string, HTMLElement>();
  private readonly pictureKeys = new Set<string>();
  private readonly pictures = new Map<string, CameraCapture>();
  private readonly scenePointAssets = new Map<
    string,
    PointGeometryAsset
  >();
  private readonly scenePointAssetPreparations = new Map<
    string,
    Promise<PointGeometryAsset | undefined>
  >();
  private sceneSource: BrowserSceneSource = {
    kind: "builtin",
    id: "demo",
  };
  private readonly emptySceneSnapshot: CadgroundSnapshot;
  private readonly sceneModels = new Map<string, CadgroundSnapshot>();
  private readonly scenePointCounts = new Map<string, number>();
  private readonly userUploads = new Map<
    string,
    PointCloudConversionCatalogEntry
  >();
  private pointCloudUploadRunning = false;
  private readonly uploadProgress: ModelUploadProgress;
  private sceneSourceLoading = false;
  private initialBuiltinScene?: { value: string; name: string };
  private readonly savedSceneSources = new Map<string, string>();
  private copcStream?: CopcPointCloudStream;
  private copcStreamState?: CopcStreamState;
  private copcStreamGeneration = 0;
  private suppressSessionPublish = false;
  private sessionChangeListener?: (
    document: BrowserSceneDocument,
  ) => void;
  private pictureListener?: (picture: CameraCapture) => void;
  private reconstructionRun?: ReconstructionRunState;
  private objectHoverTimer?: number;
  private pointPickStart?: {
    pointerId: number;
    clientX: number;
    clientY: number;
  };
  private boundingBoxDraft?: ManualBoundingBoxDraft;
  private regionBrushDraft?: RegionBrushDraft;
  private pendingModelImport?: {
    file: File;
    model: ParsedModel;
  };
  private modelImportRunning = false;

  constructor(
    root: HTMLElement,
    engine: CadgroundEngine,
    options: CadgroundAppOptions,
  ) {
    this.root = root;
    this.engine = engine;
    this.workspaceId = normalizeWorkspaceId(options.workspaceId);
    this.startScreen = options.startScreen === true;
    this.emptySceneSnapshot = engine.snapshot();
    this.root.innerHTML = this.template();
    this.uploadProgress = new ModelUploadProgress(this.element("#main-viewport"));

    this.viewer = new CadgroundViewer(
      {
        mainCanvas: this.element<HTMLCanvasElement>("#main-canvas"),
        mainViewport: this.element("#main-viewport"),
        previewCanvas: this.element<HTMLCanvasElement>("#drone-preview"),
        previewViewport: this.element("#preview-viewport"),
      },
      engine,
    );

    this.bindControls();
    this.engine.subscribe((snapshot) => {
      this.renderState(snapshot);
      this.notifySessionChange(snapshot);
    });
    window.setInterval(() => {
      if (
        this.reconstructionRun &&
        ["running", "paused", "stopping"].includes(
          this.reconstructionRun.status,
        )
      ) {
        this.renderReconstructionMetrics(this.reconstructionRun);
      }
    }, 1_000);
    this.showDemoCloud(false, undefined, false);
  }

  private template(): string {
    return `
      <div class="app-shell">
        <nav id="application-menu" class="application-menu" aria-label="Application menu">
          <details class="application-menu-group">
            <summary>File</summary>
            <div class="application-menu-popup" role="menu">
              ${this.startScreen ? `
              <button
                id="open-demo-project"
                class="application-menu-item"
                type="button"
                role="menuitem"
              ><span>Open Demo Scene</span></button>
              <button
                id="upload-project-files"
                class="application-menu-item"
                type="button"
                role="menuitem"
              ><span>Upload Your Files…</span></button>
              <div class="application-menu-separator" role="separator"></div>
              ` : ""}
              <button
                id="cloud-file-button"
                class="application-menu-item"
                type="button"
                role="menuitem"
              ><span>Open / convert…</span></button>
              <input
                id="cloud-file"
                type="file"
                accept=".glb,.pcd,.ply,.e57,.las,.laz,.rwp,.rwcx,.db1,.dmt,.lay,.zip"
              />
              <button
                id="model-import-button"
                class="application-menu-item"
                type="button"
                role="menuitem"
              ><span>Import 3D Model…</span></button>
              <input
                id="model-import-file"
                type="file"
                accept="${MODEL_IMPORT_EXTENSIONS.join(",")}"
                hidden
              />
              <div class="application-menu-separator" role="separator"></div>
              <button
                class="application-menu-item"
                type="button"
                role="menuitem"
                data-menu-target="import-scene"
              ><span>Import scene JSON…</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitem"
                id="download-cadground"
                data-menu-export="json"
                title="All editable CAD and objects. The source scan and project files are not included."
              ><span>Download CADground (.json)</span></button>
              <div class="application-menu-separator" role="separator"></div>
              <button
                class="application-menu-item is-danger"
                type="button"
                role="menuitem"
                data-menu-target="clear-cad"
              ><span>Reset scene…</span></button>
            </div>
          </details>

          <details class="application-menu-group">
            <summary>View</summary>
            <div class="application-menu-popup" role="menu">
              <button id="fit-scene" class="application-menu-item" type="button" role="menuitem">
                <span>Fit scene</span>
              </button>
              <div class="application-menu-separator" role="separator"></div>
              <span class="application-menu-section">Display</span>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="view-mesh"
              ><span>Textured mesh</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="true"
                data-menu-target="view-points"
              ><span>Point cloud</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="view-cad"
              ><span>Model</span></button>
              <div class="application-menu-separator" role="separator"></div>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="toggle-residuals"
              ><span>Heatmap</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="true"
                data-menu-target="toggle-surface-evidence"
              ><span>Highlights</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="toggle-pov"
              ><span>Drone POV</span></button>
              <div class="application-menu-separator" role="separator"></div>
              <span class="application-menu-section">Navigation</span>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemradio"
                aria-checked="false"
                data-menu-target="navigation-orbit"
              ><span>Orbit</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemradio"
                aria-checked="true"
                data-menu-target="navigation-walk"
              ><span>Walk</span></button>
              <div class="application-menu-separator" role="separator"></div>
              <span class="application-menu-section">Tool windows</span>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="toggle-agent-dock"
              ><span>Chat</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="toggle-files-dock"
              ><span>Files</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="toggle-scene-dock"
              ><span>Objects</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="toggle-control-dock"
              ><span>Tools</span></button>
            </div>
          </details>

          <details class="application-menu-group">
            <summary>Tools</summary>
            <div class="application-menu-popup" role="menu">
              <button
                class="application-menu-item"
                type="button"
                role="menuitem"
                data-menu-target="evaluate-fit"
              ><span>Evaluate fit</span></button>
              <button
                class="application-menu-item"
                type="button"
                role="menuitem"
                data-menu-target="take-picture"
              ><span>Take picture</span></button>
              <div class="application-menu-separator" role="separator"></div>
              <button
                class="application-menu-item"
                type="button"
                role="menuitemcheckbox"
                aria-checked="false"
                data-menu-target="start-region-brush"
              ><span>Mark region</span></button>
            </div>
          </details>
          ${documentationLink("index.html", "CADground documentation")}
        </nav>

        <header class="topbar">
          <div class="brand">
            <img class="brand-mark" src="${brandMark}" alt="" width="32" height="32" />
            <div>
              <strong>CADground</strong>
              ${import.meta.env.CADGROUND_CLOUD_LOCAL === "1" ? '<span>Local Cloud project</span>' : import.meta.env.CADGROUND_LOCAL_MODE === "1" ? '<a href="/">Local projects</a>' : '<span>3D workspace</span>'}
            </div>
          </div>

          <div class="scene-tools">
            <label for="scene-select" class="scene-source-label">Scene source</label>
            <select id="scene-select" class="scene-source-name">
              <option value="demo">Demo sphere + pedestal</option>
            </select>
          </div>

          <div class="coordinate-badge">
            <span class="status-dot" aria-hidden="true"></span>
            <span>meters · Z-up</span>
            <span aria-hidden="true">·</span>
            <span id="bridge-status">MCP offline</span>
          </div>
        </header>

        <main class="workspace">
          <nav class="tool-rail tool-rail-left" aria-label="Left tool windows">
            <div id="codex-chat-launcher-host" class="tool-rail-slot"></div>
            <div id="files-launcher-host" class="tool-rail-slot"></div>
            <button
              id="toggle-scene-dock"
              class="tool-rail-button"
              type="button"
              aria-label="Objects"
              aria-controls="scene-dock"
              aria-expanded="false"
              title="Objects"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3.5 6.5h6l2 2h9v10h-17z" />
              </svg>
              <span>Objects</span>
            </button>
          </nav>

          <aside id="scene-dock" class="scene-dock" aria-label="Objects" hidden>
            <section class="panel inventory-panel">
              <div class="panel-heading">
                <div>
                  <span class="eyebrow">Scene source of truth</span>
                  <h2>Objects</h2>
                </div>
                <span id="inventory-count" class="inventory-count">0 objects</span>
              </div>

              <div class="inventory-toolbar">
                <button id="add-inventory-item" class="primary-button" type="button">
                  + Object
                </button>
                <button id="add-bounding-box" type="button">
                  + Bounding box
                </button>
              </div>
              <input
                id="inventory-search"
                class="inventory-search"
                type="search"
                placeholder="Filter objects, IDs, methods…"
                aria-label="Filter objects"
              />
              <div class="unified-list-summary">
                <span id="object-count">0 objects</span>
                <code id="selected-object-id" class="selection-badge">No selection</code>
              </div>
              <div id="object-list" class="object-list unified-object-list">
                <p class="object-list-empty">Survey the scan and add each object before creating CAD.</p>
              </div>
              <div class="object-merge-controls">
                <input
                  id="group-name"
                  type="text"
                  maxlength="120"
                  placeholder="Optional parent object name"
                />
                <button id="merge-objects" type="button" disabled>
                  Merge selected
                </button>
              </div>

              <div id="inventory-editor" class="inventory-editor" hidden>
                <div class="inventory-editor-heading">
                  <strong id="inventory-editor-title">New object</strong>
                  <button id="cancel-inventory-item" class="quiet-button" type="button">
                    Close
                  </button>
                </div>

                <div class="inventory-primary-fields">
                  <label>Name
                    <input id="inventory-name" type="text" maxlength="160" />
                  </label>
                  <label>Stable ID
                    <input id="inventory-id" type="text" maxlength="80" />
                  </label>
                </div>
                <div class="two-fields inventory-method-fields">
                  <label>Class
                    <select id="inventory-class">
                      <option value="structure">Structure</option>
                      <option value="opening">Opening</option>
                      <option value="fixture">Fixture</option>
                      <option value="manufactured">Manufactured</option>
                      <option value="freeform">Free-form</option>
                      <option value="context">Context</option>
                      <option value="noise">Noise</option>
                      <option value="unresolved">Unresolved</option>
                    </select>
                  </label>
                  <label>Method
                    <select id="inventory-representation">
                      <option value="analytic">Analytic</option>
                      <option value="composed">Composed</option>
                      <option value="source-topology">Source topology</option>
                      <option value="regional-poisson">Regional Poisson</option>
                      <option value="exclude">Exclude</option>
                      <option value="unresolved">Unresolved</option>
                    </select>
                  </label>
                  <label>Object status
                    <select id="inventory-item-status">
                      <option value="planned">To vectorize</option>
                      <option value="in-progress">In progress</option>
                      <option value="modeled">Modeled</option>
                      <option value="validated">Validated</option>
                      <option value="excluded">Excluded</option>
                      <option value="unresolved">Unresolved</option>
                    </select>
                  </label>
                  <label>Confidence
                    <input id="inventory-confidence" type="number" min="0" max="1" step="0.05" />
                  </label>
                </div>

                <div class="control-label">Planning OBB in scene meters</div>
                <div class="three-fields">
                  <label>Center X<input id="inventory-center-x" type="number" step="0.1" /></label>
                  <label>Center Y<input id="inventory-center-y" type="number" step="0.1" /></label>
                  <label>Center Z<input id="inventory-center-z" type="number" step="0.1" /></label>
                </div>
                <div class="three-fields inventory-max-fields">
                  <label>Half X<input id="inventory-half-x" type="number" min="0.001" step="0.1" /></label>
                  <label>Half Y<input id="inventory-half-y" type="number" min="0.001" step="0.1" /></label>
                  <label>Half Z<input id="inventory-half-z" type="number" min="0.001" step="0.1" /></label>
                </div>
                <div class="control-label">OBB XYZ rotation</div>
                <div class="three-fields">
                  <label>X°<input id="inventory-rx" type="number" step="1" /></label>
                  <label>Y°<input id="inventory-ry" type="number" step="1" /></label>
                  <label>Z°<input id="inventory-rz" type="number" step="1" /></label>
                </div>
                <button id="inventory-use-region" class="quiet-button inventory-inline-action" type="button">
                  Use selected point region
                </button>

                <details class="inventory-advanced">
                  <summary>Evidence, ownership, and links</summary>
                  <div class="two-fields">
                    <label>Visibility
                      <select id="inventory-visibility">
                        <option value="clear">Clear</option>
                        <option value="partial">Partial</option>
                        <option value="occluded">Occluded</option>
                      </select>
                    </label>
                    <label>Evidence
                      <select id="inventory-evidence">
                        <option value="observed">Observed</option>
                        <option value="partially-observed">Partially observed</option>
                        <option value="inferred-continuation">Inferred continuation</option>
                        <option value="external-design">External design</option>
                      </select>
                    </label>
                    <label>Surface policy
                      <select id="inventory-surface-policy">
                        <option value="watertight">Watertight</option>
                        <option value="continuous">Continuous</option>
                        <option value="open">Open</option>
                        <option value="not-applicable">Not applicable</option>
                      </select>
                    </label>
                    <label>Owner drone
                      <select id="inventory-drone">
                        <option value="">Unassigned</option>
                      </select>
                    </label>
                    <label>Point region
                      <select id="inventory-region">
                        <option value="">No region</option>
                      </select>
                    </label>
                  </div>
                  <label>Relationships
                    <textarea id="inventory-relationships" rows="2" placeholder="supported-by:floor-01"></textarea>
                  </label>
                  <label>Validation rule
                    <textarea id="inventory-validation-rule" rows="2"></textarea>
                  </label>
                  <label>Inference reason
                    <textarea id="inventory-inference-reason" rows="2"></textarea>
                  </label>
                  <label>Notes
                    <textarea id="inventory-notes" rows="2"></textarea>
                  </label>
                </details>

                <div class="inventory-editor-actions">
                  <button id="save-inventory-item" class="primary-button" type="button">
                    Save object
                  </button>
                  <button id="delete-inventory-item" class="danger-button" type="button">
                    Delete
                  </button>
                </div>
              </div>

              <div id="object-inspector" class="object-inspector" hidden>
                <p id="object-inspector-summary"></p>
                <details id="ifc-element-properties" hidden>
                  <summary>IFC properties</summary>
                  <pre id="ifc-property-values"></pre>
                </details>
                <div class="object-appearance-fields">
                  <label>Name
                    <input id="object-name" type="text" maxlength="120" />
                  </label>
                  <label>Color
                    <input id="object-color" type="color" value="#1595ad" />
                  </label>
                  <label class="object-visible-field">
                    <input id="object-visible" type="checkbox" checked />
                    Visible
                  </label>
                </div>
                <button id="save-object" type="button">Save appearance</button>
                <div id="group-inspector-actions" class="group-inspector-actions" hidden>
                  <div id="object-move-label" class="control-label">Move object by (meters)</div>
                  <div class="three-fields">
                    <label>ΔX<input id="group-move-x" type="number" step="0.1" value="0" /></label>
                    <label>ΔY<input id="group-move-y" type="number" step="0.1" value="0" /></label>
                    <label>ΔZ<input id="group-move-z" type="number" step="0.1" value="0" /></label>
                  </div>
                  <div id="imported-rotation" hidden>
                    <div class="control-label">Model rotation about its anchor (degrees)</div>
                    <div class="three-fields">
                      <label>X<input id="group-rotate-x" type="number" step="any" value="0" /></label>
                      <label>Y<input id="group-rotate-y" type="number" step="any" value="0" /></label>
                      <label>Z<input id="group-rotate-z" type="number" step="any" value="0" /></label>
                    </div>
                  </div>
                  <div class="action-row">
                    <button id="move-group" class="primary-button" type="button">Move object</button>
                    <button id="unmerge-group" type="button">Unmerge</button>
                  </div>
                </div>
              </div>
            </section>

            <section class="panel agent-panel">
              <div class="panel-heading">
                <div>
                  <span class="eyebrow">MCP trace</span>
                  <h2>Agent activity</h2>
                </div>
                <span class="agent-live">Live</span>
              </div>
              <div id="reconstruction-run" class="reconstruction-run" hidden>
                <div>
                  <strong id="reconstruction-status">AI reconstruction</strong>
                  <span id="reconstruction-model"></span>
                </div>
                <p id="reconstruction-message"></p>
                <div
                  id="reconstruction-metrics"
                  class="reconstruction-metrics"
                >
                  <span id="reconstruction-phase"></span>
                  <span id="reconstruction-statistics"></span>
                </div>
                <div
                  id="reconstruction-stage-list"
                  class="reconstruction-stage-list"
                ></div>
                <code
                  id="reconstruction-artifact-directory"
                  class="reconstruction-artifact-directory"
                  hidden
                ></code>
                <pre id="reconstruction-detail" hidden></pre>
              </div>
              <div id="agent-log" class="agent-log" aria-live="polite">
                <p id="agent-log-empty">Tool calls, arguments, and results will appear here.</p>
              </div>
            </section>
          </aside>

          <div id="codex-chat-panel-host" class="codex-chat-panel-host" hidden></div>
          <aside id="files-panel-host" hidden></aside>

          <section class="stage" aria-label="CADground 3D workspace">
            <div id="main-viewport" class="main-viewport">
              <canvas
                id="main-canvas"
                aria-label="Interactive overview of the scan, model, and drone camera. Left-drag to look, use W A S D to fly, Space to rise, and Control to descend."
              ></canvas>
              ${this.startScreen ? `<div id="project-launcher-host" class="project-launcher-host"></div>` : ""}
              <div class="viewport-controls">
              <div class="layer-controls" aria-label="Scene and navigation controls">
                <div class="scan-control">
                  <button id="view-scan" type="button" aria-pressed="true" title="Show or hide the scan">
                    <span aria-hidden="true">●</span> Scan
                  </button>
                  <button id="scan-options" type="button" aria-label="Scan layers" aria-expanded="false" aria-controls="scan-layers" title="Choose scan layers">▾</button>
                </div>
                <button id="view-cad" type="button" aria-pressed="false" title="Show or hide the reconstructed model">
                  <span aria-hidden="true">◆</span> Model
                </button>
                <span class="layer-controls-divider" aria-hidden="true"></span>
                <button id="toggle-residuals" type="button" aria-pressed="false" aria-controls="heatmap-panel" title="Measure distances between the scan and the model">
                  <span aria-hidden="true">◐</span> Heatmap
                </button>
                <button
                  id="toggle-surface-evidence"
                  type="button"
                  aria-pressed="true"
                  title="Show or hide extracted surface-point highlights"
                >
                  <span aria-hidden="true">✦</span> Highlights
                </button>
                <button
                  id="start-region-brush"
                  type="button"
                  aria-pressed="false"
                  title="Mark points, mesh faces and model components"
                >
                  <span aria-hidden="true">◌</span> Mark region
                </button>
                <button id="toggle-pov" type="button" aria-pressed="false">
                  <span aria-hidden="true">◉</span> Drone POV
                </button>
                <span class="layer-controls-divider" aria-hidden="true"></span>
                <button
                  id="navigation-orbit"
                  type="button"
                  aria-pressed="false"
                  title="Original CADground navigation: drag around a fixed point"
                >
                  <span aria-hidden="true">↻</span> Orbit
                </button>
                <button
                  id="navigation-walk"
                  type="button"
                  aria-pressed="true"
                  title="Free-fly navigation: left-drag to look, W A S D to fly, Space up, Control down"
                >
                  <span aria-hidden="true">⌖</span> Walk
                </button>
              </div>
              <fieldset id="scan-layers" class="viewport-panel" hidden>
                <legend class="visually-hidden">Scan layers</legend>
                <label><input id="view-points" type="checkbox" checked aria-describedby="scan-points-hint" /> Point cloud</label>
                <small id="scan-points-hint" hidden>No point cloud in this scene.</small>
                <label><input id="view-mesh" type="checkbox" aria-describedby="scan-mesh-hint" /> Textured mesh</label>
                <small id="scan-mesh-hint" hidden>No textured mesh in this scan.</small>
              </fieldset>
              ${heatmapPanel}
              </div>
              <div class="stage-overlay stage-overlay-top">
                <span id="cloud-name">Demo sphere + pedestal</span>
                <span id="point-count">17,500 points</span>
              </div>
              <div id="viewport-help" class="stage-overlay stage-overlay-bottom">
                Click a point for coordinates · left-drag to look · WASD fly · Space up · Ctrl down · wheel to zoom
              </div>
              <div id="object-hover-tooltip" class="object-hover-tooltip" role="tooltip" hidden>
                <strong id="object-hover-name"></strong>
                <span id="object-hover-component" hidden></span>
              </div>
              <div
                id="point-pick-popover"
                class="point-pick-popover"
                role="status"
                aria-live="polite"
                hidden
              >
                <button
                  id="close-point-pick"
                  class="point-pick-close"
                  type="button"
                  aria-label="Close point coordinates"
                >×</button>
                <span class="point-pick-heading">
                  <span aria-hidden="true"></span>
                  Point <strong id="point-pick-id"></strong>
                </span>
                <strong id="point-deviation" hidden></strong>
                <span class="point-pick-units">CADground coordinates · m</span>
                <dl>
                  <div><dt>X</dt><dd id="point-pick-x"></dd></div>
                  <div><dt>Y</dt><dd id="point-pick-y"></dd></div>
                  <div><dt>Z</dt><dd id="point-pick-z"></dd></div>
                </dl>
                ${documentationLink("measure.html#step-by-step", "Measure from the scan", true)}
              </div>
              <div
                id="bounding-box-draft"
                class="bounding-box-draft"
                aria-live="polite"
                hidden
              >
                <div class="bounding-box-draft-heading">
                  <div>
                    <span>Manual CAD</span>
                    <strong>Bounding box</strong>
                  </div>
                  <strong id="bounding-box-point-count">0 points</strong>
                </div>
                <label for="bounding-box-name">
                  Object name
                  <input
                    id="bounding-box-name"
                    type="text"
                    maxlength="160"
                    value="Bounding box"
                  />
                </label>
                <code id="bounding-box-bounds">
                  Pick at least four non-coplanar points; eight corners are ideal.
                </code>
                <div class="bounding-box-draft-actions">
                  <button id="undo-bounding-box-point" type="button">
                    Undo point
                  </button>
                  <button
                    id="cancel-bounding-box"
                    class="quiet-button"
                    type="button"
                  >
                    Cancel
                  </button>
                  <button
                    id="finish-bounding-box"
                    class="primary-button"
                    type="button"
                    disabled
                  >
                    Finish box
                  </button>
                </div>
              </div>
              <div
                id="region-brush-cursor"
                class="region-brush-cursor"
                aria-hidden="true"
                hidden
              ></div>
              <div
                id="region-brush-draft"
                class="bounding-box-draft region-brush-draft"
                aria-live="polite"
                hidden
              >
                <div class="bounding-box-draft-heading">
                  <div>
                    <span>Exact geometry selection</span>
                    <strong>Brush region</strong>
                  </div>
                  <strong id="region-brush-point-count">0 points</strong>
                </div>
                <label for="region-brush-name">
                  Region name
                  <input
                    id="region-brush-name"
                    type="text"
                    maxlength="160"
                    value="Point region"
                  />
                </label>
                <div class="region-brush-modes" role="group" aria-label="Brush operation">
                  <button type="button" data-region-brush-operation="add" aria-pressed="true">
                    Add
                  </button>
                  <button type="button" data-region-brush-operation="remove" aria-pressed="false">
                    Remove
                  </button>
                  <button type="button" data-region-brush-operation="navigate" aria-pressed="false">
                    Navigate
                  </button>
                </div>
                <div class="region-brush-modes" role="group" aria-label="Selection targets">
                  <label><input type="checkbox" data-region-target="points" /> Points</label>
                  <label><input type="checkbox" data-region-target="faces" /> Mesh faces</label>
                  <label><input type="checkbox" data-region-target="components" /> CAD components</label>
                </div>
                <label><input id="region-brush-through" type="checkbox" /> Select through</label>
                <label for="region-brush-radius">
                  Brush radius · <span id="region-brush-radius-value">18 px</span>
                  <input
                    id="region-brush-radius"
                    type="range"
                    min="4"
                    max="80"
                    step="1"
                    value="18"
                  />
                </label>
                <code id="region-brush-help">
                  Drag over visible points. Switch to Navigate, rotate the scene, then continue painting.
                </code>
                <div class="bounding-box-draft-actions region-brush-actions">
                  <button id="undo-region-brush-stroke" type="button" disabled>
                    Undo stroke
                  </button>
                  <button id="clear-region-brush" type="button" disabled>
                    Clear
                  </button>
                  <button id="cancel-region-brush" class="quiet-button" type="button">
                    Cancel
                  </button>
                  <button id="finish-region-brush" class="primary-button" type="button" disabled>
                    Save region
                  </button>
                </div>
              </div>
              <div id="notice" class="notice" role="status" aria-live="polite"></div>
            </div>
          </section>

          <aside id="control-dock" class="control-dock" aria-label="Camera and CAD controls" hidden>
            <section class="panel drone-panel">
              <div class="panel-heading">
                <div>
                  <span class="eyebrow">Virtual camera</span>
                  <h2 id="drone-name">Drone 01</h2>
                </div>
                ${documentationLink("workspace.html#camera", "Use the virtual camera")}
                <button id="reset-camera" class="quiet-button" type="button">Reset</button>
              </div>

              <div class="drone-switcher">
                <select id="drone-select" aria-label="Selected drone"></select>
                <button id="add-drone" class="quiet-button" type="button">+ Drone</button>
                <button id="delete-drone" class="quiet-button" type="button">Delete</button>
              </div>

              <div class="drone-focus-control">
                <div class="control-label">Focus volume ${documentationLink("workspace.html#focus", "Focus on part of the scan")}</div>
                <div class="drone-focus-row">
                  <select id="drone-focus-region" aria-label="Point region used as drone focus">
                    <option value="">Choose an inspect region</option>
                  </select>
                  <button id="set-drone-focus" type="button">Focus</button>
                  <button id="clear-drone-focus" class="quiet-button" type="button">Clear</button>
                </div>
                <p id="drone-focus-summary">Full scene</p>
              </div>

              <div id="preview-viewport" class="preview-viewport">
                <canvas
                  id="drone-preview"
                  aria-label="Live view from Drone 01"
                ></canvas>
                <span>LIVE</span>
              </div>

              <div class="telemetry" aria-label="Drone position and direction">
                <div><span>X</span><strong id="camera-x">0.00</strong></div>
                <div><span>Y</span><strong id="camera-y">0.00</strong></div>
                <div><span>Z</span><strong id="camera-z">0.00</strong></div>
                <div><span>FX</span><strong id="camera-fx">0.00</strong></div>
                <div><span>FY</span><strong id="camera-fy">0.00</strong></div>
                <div><span>FZ</span><strong id="camera-fz">0.00</strong></div>
              </div>

              <div class="step-row">
                <label for="move-step">Move step</label>
                <div><input id="move-step" type="number" min="0.01" step="0.1" value="0.5" /><span>m</span></div>
                <label for="rotate-step">Rotate step</label>
                <div><input id="rotate-step" type="number" min="1" step="1" value="10" /><span>°</span></div>
              </div>

              <div class="control-label">Move relative to the drone</div>
              <div class="move-pad">
                <button type="button" data-move="up" data-sign="1">Up</button>
                <button type="button" data-move="forward" data-sign="1">↑ Forward</button>
                <button type="button" data-move="right" data-sign="1">Right</button>
                <button type="button" data-move="right" data-sign="-1">← Left</button>
                <button type="button" data-look-origin="true">Look at center</button>
                <button type="button" data-move="forward" data-sign="-1">Back ↓</button>
                <span></span>
                <button type="button" data-move="up" data-sign="-1">Down</button>
                <span></span>
              </div>

              <div class="control-label">Rotate from the current orientation</div>
              <div class="rotate-pad">
                <button type="button" data-rotate="yaw" data-sign="-1">Yaw −</button>
                <button type="button" data-rotate="yaw" data-sign="1">Yaw +</button>
                <button type="button" data-rotate="pitch" data-sign="1">Pitch +</button>
                <button type="button" data-rotate="pitch" data-sign="-1">Pitch −</button>
                <button type="button" data-rotate="roll" data-sign="-1">Roll −</button>
                <button type="button" data-rotate="roll" data-sign="1">Roll +</button>
              </div>

              <button id="take-picture" class="primary-button" type="button">
                Take picture
              </button>
            </section>

            <section class="panel cad-panel">
              <div class="panel-heading">
                <div>
                  <span class="eyebrow">Model layer</span>
                  <h2>Geometry tools ${documentationLink("reconstruct.html", "Reconstruct CAD from a scan")}</h2>
                </div>
                <div class="panel-heading-tools">
                  ${documentationLink("files-and-exports.html#geometry", "Export CAD geometry")}
                  <select
                    id="export-format"
                    aria-label="Export format"
                    title="CADground preserves editable CAD. GLB, STEP and STL exchange geometry."
                  >
                    <option value="json">CADground editable CAD (.json)</option>
                    <option value="glb-cad">CAD only (.glb)</option>
                    <option value="glb">Scan + CAD (.glb)</option>
                    <option value="step">STEP (.step)</option>
                    <option value="stl">STL (.stl)</option>
                    <option value="json-snapshot">Scene snapshot · scan required (.json)</option>
                  </select>
                  <select id="export-scope" aria-label="Export scope" disabled
                    title="CADground JSON includes all editable CAD; geometry formats use the selected scope.">
                    <option value="visible">Visible geometry</option>
                    <option value="all">All eligible geometry</option>
                  </select>
                  <button
                    id="export-scene"
                    class="quiet-button"
                    type="button"
                    title="Download the reconstructed geometry"
                  >Download</button>
                  <button
                    id="import-scene"
                    class="quiet-button"
                    type="button"
                    title="Import a CADground scene JSON, including a run folder scene/latest.json"
                  >Import</button>
                  <input
                    id="scene-import-file"
                    type="file"
                    accept=".json,application/json"
                    hidden
                  />
                  <button
                    id="clear-cad"
                    class="quiet-button danger-button"
                    type="button"
                    title="Clear the model, regions, heatmap, pictures, and the agent trace for this point cloud"
                  >Reset scene</button>
                </div>
              </div>

              <div class="fit-block">
                <div class="control-label">Fit quality ${documentationLink("review.html#fit-results", "Check geometry against the scan")}</div>
                <div class="fit-controls">
                  <label>Tolerance (mm)
                    <input id="fit-tolerance" type="number" min="0.1" step="any" placeholder="30 default" />
                  </label>
                  <button id="evaluate-fit" type="button">Evaluate fit</button>
                </div>
                <p id="fit-summary" class="fit-summary">
                  Add model geometry, then evaluate the fit.
                </p>
              </div>

              <details class="tool-section" hidden>
                <summary>Basic primitives</summary>
                <div class="tool-section-body">
                  <div class="shape-buttons">
                    <button type="button" data-add-shape="sphere">+ Sphere</button>
                    <button type="button" data-add-shape="box">+ Box</button>
                    <button type="button" data-add-shape="cylinder">+ Cylinder</button>
                  </div>

                  <label for="shape-select">Selected shape</label>
                  <select id="shape-select">
                    <option value="">No shapes yet</option>
                  </select>

                  <div id="shape-inspector" class="shape-inspector" hidden>
                    <div class="control-label">Center position</div>
                    <div class="three-fields">
                      <label>X<input id="shape-x" type="number" step="0.1" /></label>
                      <label>Y<input id="shape-y" type="number" step="0.1" /></label>
                      <label>Z<input id="shape-z" type="number" step="0.1" /></label>
                    </div>
                    <div id="shape-parameters"></div>
                    <div class="action-row">
                      <button id="update-shape" class="primary-button" type="button">Update</button>
                      <button id="delete-shape" class="danger-button" type="button">Delete</button>
                    </div>

                    <details>
                      <summary>Simple Z slice</summary>
                      <div class="slice-fields">
                        <label for="slice-z">Plane Z</label>
                        <input id="slice-z" type="number" step="0.1" value="0" />
                        <label for="slice-side">Keep</label>
                        <select id="slice-side">
                          <option value="above">Above</option>
                          <option value="below">Below</option>
                        </select>
                      </div>
                      <div class="action-row">
                        <button id="apply-slice" type="button">Apply slice</button>
                        <button id="clear-slice" type="button">Clear</button>
                      </div>
                      <p>This first slice is visual and intentionally uncapped.</p>
                    </details>
                  </div>
                </div>
              </details>

              <details class="tool-section" hidden>
                <summary>Polygon mesh</summary>
                <div class="tool-section-body">
                  <p class="surface-note">
                    Vertices use scene meters; convex faces reference zero-based vertex indices.
                  </p>
                  <label for="mesh-select">Selected mesh</label>
                  <select id="mesh-select">
                    <option value="">No meshes yet</option>
                  </select>
                  <div class="mesh-editor">
                    <label>Name<input id="mesh-name" type="text" value="Mesh" /></label>
                    <label>Vertices
                      <textarea id="mesh-vertices" rows="4">[[-1,-1,0],[1,-1,0],[1,1,0],[-1,1,0]]</textarea>
                    </label>
                    <label>Faces
                      <textarea id="mesh-faces" rows="2">[[0,1,2,3]]</textarea>
                    </label>
                    <div class="action-row">
                      <button id="save-mesh" class="primary-button" type="button">Add mesh</button>
                      <button id="delete-mesh" class="danger-button" type="button" disabled>Delete</button>
                    </div>
                    <p id="mesh-summary" class="surface-note"></p>
                    <p
                      id="mesh-reconstruction-summary"
                      class="fit-summary"
                      hidden
                    ></p>
                  </div>
                </div>
              </details>

              <details class="tool-section" hidden>
                <summary>Analytic surface patches</summary>
                <div class="tool-section-body">
                <div class="shape-buttons">
                  <button type="button" data-add-surface="plane">+ Plane</button>
                  <button type="button" data-add-surface="cylinder">+ Cylinder</button>
                  <button type="button" data-add-surface="sphere">+ Sphere</button>
                </div>

                <label for="surface-select">Selected surface</label>
                <select id="surface-select">
                  <option value="">No surfaces yet</option>
                </select>

                <div id="surface-inspector" class="shape-inspector" hidden>
                  <div class="control-label">Local frame origin</div>
                  <div class="three-fields">
                    <label>X<input id="surface-x" type="number" step="0.1" /></label>
                    <label>Y<input id="surface-y" type="number" step="0.1" /></label>
                    <label>Z<input id="surface-z" type="number" step="0.1" /></label>
                  </div>
                  <div class="control-label">XYZ rotation</div>
                  <div class="three-fields">
                    <label>X°<input id="surface-rx" type="number" step="1" /></label>
                    <label>Y°<input id="surface-ry" type="number" step="1" /></label>
                    <label>Z°<input id="surface-rz" type="number" step="1" /></label>
                  </div>
                  <div id="surface-parameters"></div>
                  <div class="action-row">
                    <button id="update-surface" class="primary-button" type="button">Update</button>
                    <button id="delete-surface" class="danger-button" type="button">Delete</button>
                  </div>

                  <div class="control-label">Bounded (u, v) domain</div>
                  <div class="two-fields">
                    <label>U min<input id="surface-u-min" type="number" step="0.1" /></label>
                    <label>U max<input id="surface-u-max" type="number" step="0.1" /></label>
                    <label>V min<input id="surface-v-min" type="number" step="0.1" /></label>
                    <label>V max<input id="surface-v-max" type="number" step="0.1" /></label>
                  </div>
                  <button id="trim-surface" class="surface-domain-button" type="button">
                    Apply domain
                  </button>
                  <p id="surface-domain-note" class="surface-note"></p>
                </div>
                </div>
              </details>

              <details class="tool-section">
                <summary>Point-cloud regions</summary>
                <div class="tool-section-body">
                <p class="surface-note">
                  Paint exact visible points or give points inside one oriented box a stable scene ID.
                </p>
                <label>Name
                  <input id="region-name" type="text" maxlength="160" placeholder="Point region" />
                </label>
                <div class="three-fields">
                  <label>Center X<input id="region-center-x" type="number" step="0.1" value="0" /></label>
                  <label>Center Y<input id="region-center-y" type="number" step="0.1" value="0" /></label>
                  <label>Center Z<input id="region-center-z" type="number" step="0.1" value="0" /></label>
                </div>
                <div class="three-fields region-volume-fields">
                  <label>Half X<input id="region-half-x" type="number" min="0.001" step="0.1" value="1" /></label>
                  <label>Half Y<input id="region-half-y" type="number" min="0.001" step="0.1" value="1" /></label>
                  <label>Half Z<input id="region-half-z" type="number" min="0.001" step="0.1" value="1" /></label>
                </div>
                <div class="control-label region-volume-fields">XYZ rotation</div>
                <div class="three-fields">
                  <label>X°<input id="region-rx" type="number" step="1" value="0" /></label>
                  <label>Y°<input id="region-ry" type="number" step="1" value="0" /></label>
                  <label>Z°<input id="region-rz" type="number" step="1" value="0" /></label>
                </div>
                <div class="region-mode-fields">
                  <label>Purpose
                    <select id="region-mode">
                      <option value="inspect">Reference / inspect</option>
                      <option value="exclude">Exclude from fitting</option>
                    </select>
                  </label>
                  <label>Reason
                    <input id="region-reason" type="text" maxlength="500" placeholder="Required for exclusion" />
                  </label>
                </div>
                <button id="add-region" class="surface-domain-button" type="button">
                  Create point region
                </button>

                <label class="region-select-label" for="region-select">Selected region</label>
                <select id="region-select">
                  <option value="">No regions yet</option>
                </select>
                <div id="region-inspector" class="shape-inspector" hidden>
                  <p id="region-summary" class="surface-note"></p>
                  <label>Name
                    <input id="selected-region-name" type="text" maxlength="160" />
                  </label>
                  <div class="region-mode-fields">
                    <label>Purpose
                      <select id="selected-region-mode">
                        <option value="inspect">Reference / inspect</option>
                        <option value="exclude">Exclude from fitting</option>
                      </select>
                    </label>
                    <label>Reason
                      <input id="selected-region-reason" type="text" maxlength="500" />
                    </label>
                  </div>
                  <label>Assign selected geometry to
                    <select id="region-owner"><option value="">New object</option></select>
                  </label>
                  <div class="action-row">
                    <button id="assign-region" type="button">Assign to object</button>
                    <button id="unassign-region" type="button">Unassign</button>
                  </div>
                  <div class="action-row">
                    <button id="update-region" type="button">Save region</button>
                    <button id="delete-region" class="danger-button" type="button">
                      Delete region
                    </button>
                  </div>
                </div>
                </div>
              </details>
            </section>

            <section class="panel photos-panel">
              <div class="panel-heading">
                <div>
                  <span class="eyebrow">Drone output</span>
                  <h2>Pictures ${documentationLink("workspace.html#camera", "Capture views of the scene")}</h2>
                </div>
              </div>
              <div id="photo-list" class="photo-list">
                <p id="photo-empty">Pictures taken by the drone will appear here.</p>
              </div>
            </section>
          </aside>

          <nav class="tool-rail tool-rail-right" aria-label="Right tool windows">
            <button
              id="toggle-control-dock"
              class="tool-rail-button"
              type="button"
              aria-label="Camera and geometry tools"
              aria-controls="control-dock"
              aria-expanded="false"
              title="Camera and geometry tools"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M7 14v6" />
              </svg>
              <span>Tools</span>
            </button>
          </nav>
        </main>

        <dialog id="model-import-dialog" class="model-import-dialog" aria-labelledby="model-import-title">
          <form id="model-import-form">
            <header class="model-import-header">
              <div>
                <span class="eyebrow">CAD layer</span>
                <h2 id="model-import-title">Import 3D model ${documentationLink("prepare-files.html#units", "Model formats, units, and scale")}</h2>
              </div>
              <button id="model-import-close" class="model-import-close" type="button" aria-label="Close">×</button>
            </header>
            <p id="model-import-summary" class="model-import-summary"></p>
            <label>Object name
              <input id="model-import-name" type="text" maxlength="120" required />
            </label>
            <div class="model-import-grid">
              <label>Source units
                <select id="model-import-unit">
                  <option value="meters">Meters</option>
                  <option value="millimeters">Millimeters</option>
                  <option value="centimeters">Centimeters</option>
                  <option value="inches">Inches</option>
                  <option value="feet">Feet</option>
                </select>
              </label>
              <label>Scale multiplier
                <input id="model-import-scale" type="number" min="0.000001" step="any" value="1" required />
              </label>
              <label>Source up axis
                <select id="model-import-up-axis">
                  <option value="Z">Z up</option>
                  <option value="Y">Y up</option>
                </select>
              </label>
              <label>Placement anchor
                <select id="model-import-anchor">
                  <option value="bottom-center">Bottom center</option>
                  <option value="origin">Model origin</option>
                </select>
              </label>
            </div>
            <div class="model-import-placement-heading">
                <span>Anchor position in scene meters</span>
              <button id="model-import-use-view-target" type="button">Use viewport center</button>
            </div>
            <div class="three-fields">
              <label>X<input id="model-import-x" type="number" step="any" value="0" required /></label>
              <label>Y<input id="model-import-y" type="number" step="any" value="0" required /></label>
              <label>Z<input id="model-import-z" type="number" step="any" value="0" required /></label>
            </div>
            <div class="model-import-placement-heading"><strong>Rotation (degrees)</strong></div>
            <div class="three-fields">
              <label>X<input id="model-import-rx" type="number" step="any" value="0" required /></label>
              <label>Y<input id="model-import-ry" type="number" step="any" value="0" required /></label>
              <label>Z<input id="model-import-rz" type="number" step="any" value="0" required /></label>
            </div>
            <p id="model-import-dimensions" class="model-import-dimensions"></p>
            <p id="model-import-error" class="model-import-error" role="alert" hidden></p>
            <footer class="model-import-actions">
              <button id="model-import-cancel" type="button">Cancel</button>
              <button id="model-import-confirm" class="primary-button" type="submit">Import model</button>
            </footer>
          </form>
        </dialog>
      </div>
    `;
  }

  private bindControls(): void {
    this.bindApplicationMenu();
    this.element<HTMLSelectElement>("#scene-select").addEventListener("change", () => {
      void this.selectProjectScene(this.element<HTMLSelectElement>("#scene-select").value);
    });
    this.element("#cloud-file-button").addEventListener("click", () => {
      void this.chooseCloudFile();
    });
    this.element("#model-import-button").addEventListener("click", () => {
      this.element<HTMLInputElement>("#model-import-file").click();
    });
    this.element<HTMLInputElement>("#model-import-file").addEventListener(
      "change",
      (event) => {
        const input = event.currentTarget as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (file) {
          void this.openModelImport(file);
        }
      },
    );
    this.element("#model-import-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.confirmModelImport();
    });
    for (const selector of [
      "#model-import-unit",
      "#model-import-scale",
      "#model-import-up-axis",
    ]) {
      this.element(selector).addEventListener("input", () => {
        this.renderModelImportDimensions();
      });
    }
    this.element("#model-import-use-view-target").addEventListener(
      "click",
      () => {
        const viewport = this.element("#main-viewport").getBoundingClientRect();
        const picked = this.viewer.pickViewportPoint(
          viewport.left + viewport.width / 2,
          viewport.top + viewport.height / 2,
        );
        if (!picked) {
          this.setModelImportError(
            "No source point is visible at the center of the viewport. Enter coordinates or center the view on a source surface.",
          );
          return;
        }
        this.inputValue("#model-import-x", picked.worldPoint[0]);
        this.inputValue("#model-import-y", picked.worldPoint[1]);
        this.inputValue("#model-import-z", picked.worldPoint[2]);
        this.setModelImportError();
        this.renderModelImportDimensions();
      },
    );
    this.element("#model-import-close").addEventListener("click", () => {
      this.closeModelImport();
    });
    this.element("#model-import-cancel").addEventListener("click", () => {
      this.closeModelImport();
    });
    const modelImportDialog =
      this.element<HTMLDialogElement>("#model-import-dialog");
    modelImportDialog.addEventListener("cancel", (event) => {
      if (this.modelImportRunning) {
        event.preventDefault();
      }
    });
    modelImportDialog.addEventListener("close", () => {
      if (!this.modelImportRunning) {
        this.pendingModelImport = undefined;
      }
    });
    const mainCanvas =
      this.element<HTMLCanvasElement>("#main-canvas");
    mainCanvas.addEventListener("pointerdown", (event) => {
      this.hideObjectTooltip();
      if (this.regionBrushDraft) {
        this.pointPickStart = undefined;
        if (
          this.regionBrushDraft.operation !== "navigate" &&
          event.isPrimary &&
          event.button === 0
        ) {
          event.preventDefault();
          mainCanvas.setPointerCapture(event.pointerId);
          this.startRegionBrushStroke(event);
        }
        return;
      }
      if (event.isPrimary && event.button === 0) {
        this.pointPickStart = {
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
        };
      }
    });
    mainCanvas.addEventListener("pointermove", (event) => {
      if (!this.regionBrushDraft) {
        this.hideObjectTooltip();
        if (event.buttons === 0 && event.pointerType !== "touch" && !this.boundingBoxDraft) {
          this.objectHoverTimer = window.setTimeout(() => {
            this.objectHoverTimer = undefined;
            this.showObjectTooltip(event.clientX, event.clientY);
          }, 150);
        }
        return;
      }
      this.positionRegionBrushCursor(event.clientX, event.clientY);
      const stroke = this.regionBrushDraft.activeStroke;
      if (!stroke || stroke.pointerId !== event.pointerId) {
        return;
      }
      event.preventDefault();
      this.continueRegionBrushStroke(event.clientX, event.clientY);
    });
    mainCanvas.addEventListener("pointerup", (event) => {
      if (this.regionBrushDraft) {
        if (
          this.regionBrushDraft.activeStroke?.pointerId === event.pointerId
        ) {
          event.preventDefault();
          this.finishRegionBrushStroke();
          if (mainCanvas.hasPointerCapture(event.pointerId)) {
            mainCanvas.releasePointerCapture(event.pointerId);
          }
        }
        return;
      }
      const start = this.pointPickStart;
      this.pointPickStart = undefined;
      if (
        !start ||
        start.pointerId !== event.pointerId ||
        Math.hypot(
          event.clientX - start.clientX,
          event.clientY - start.clientY,
        ) > 5
      ) {
        return;
      }
      const picked = this.showPointPick(
        event.clientX,
        event.clientY,
      );
      if (picked && this.boundingBoxDraft) {
        this.addBoundingBoxDraftPoint(picked);
      }
    });
    mainCanvas.addEventListener("pointercancel", (event) => {
      if (
        this.regionBrushDraft?.activeStroke?.pointerId === event.pointerId
      ) {
        this.finishRegionBrushStroke();
      }
      this.pointPickStart = undefined;
    });
    mainCanvas.addEventListener("pointerleave", () => {
      this.hideObjectTooltip();
      if (!this.regionBrushDraft?.activeStroke) {
        this.hideRegionBrushCursor();
      }
    });
    mainCanvas.addEventListener("wheel", () => this.hideObjectTooltip(), { passive: true });
    mainCanvas.addEventListener("keydown", () => this.hideObjectTooltip());
    this.element("#close-point-pick").addEventListener("click", () => {
      this.hidePointPick();
    });
    for (const button of this.root.querySelectorAll<HTMLButtonElement>("[data-move]")) {
      button.addEventListener("click", () => {
        const axis = button.dataset.move as "forward" | "right" | "up";
        const sign = Number(button.dataset.sign);
        const step = this.numberValue("#move-step");
        this.engine.camera.move({ [axis]: step * sign });
      });
    }

    for (const button of this.root.querySelectorAll<HTMLButtonElement>("[data-rotate]")) {
      button.addEventListener("click", () => {
        const axis = button.dataset.rotate as "yaw" | "pitch" | "roll";
        const sign = Number(button.dataset.sign);
        const step = this.numberValue("#rotate-step");
        this.engine.camera.rotate({ [axis]: step * sign });
      });
    }

    this.element("[data-look-origin]").addEventListener("click", () => {
      this.engine.camera.lookAt([0, 0, 2]);
    });
    this.element("#reset-camera").addEventListener("click", () => {
      this.engine.resetCamera();
      this.showNotice("Camera reset · full scene restored.");
    });
    this.element<HTMLSelectElement>("#drone-select").addEventListener(
      "change",
      (event) => {
        this.engine.selectDrone(
          (event.currentTarget as HTMLSelectElement).value,
        );
      },
    );
    this.element("#add-drone").addEventListener("click", () => {
      const drone = this.engine.spawnDrone();
      this.showNotice(`${drone.name} added.`);
    });
    this.element("#delete-drone").addEventListener("click", () => {
      try {
        const selected = this.engine.getDrone();
        this.engine.deleteDrone(selected.id);
        this.showNotice(`${selected.name} removed.`);
      } catch (error) {
        this.showNotice(
          error instanceof Error ? error.message : "Could not remove drone.",
          true,
        );
      }
    });
    this.element("#set-drone-focus").addEventListener("click", () => {
      const regionId =
        this.element<HTMLSelectElement>("#drone-focus-region").value;
      if (!regionId) {
        this.showNotice("Choose an inspection region first.", true);
        return;
      }
      try {
        const drone = this.engine.setDroneFocus(undefined, { regionId });
        this.showNotice(`${drone.name} focused on ${regionId}.`);
      } catch (error) {
        this.showNotice(
          error instanceof Error ? error.message : "Could not set focus.",
          true,
        );
      }
    });
    this.element("#clear-drone-focus").addEventListener("click", () => {
      const drone = this.engine.clearDroneFocus();
      this.showNotice(`${drone.name} returned to the full scene.`);
    });
    this.element("#fit-scene").addEventListener("click", () => {
      this.viewer.fitScene();
    });
    const options = this.element("#scan-options");
    const layers = this.element("#scan-layers");
    const closeLayers = () => {
      options.setAttribute("aria-expanded", "false");
      layers.hidden = true;
    };
    options.addEventListener("click", () => {
      layers.hidden = !layers.hidden;
      options.setAttribute("aria-expanded", String(!layers.hidden));
    });
    this.root.addEventListener("click", (event) => {
      if (event.target instanceof Element && !event.target.closest("#scan-layers, .scan-control")) {
        closeLayers();
      }
    });
    this.root.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !layers.hidden) {
        closeLayers();
        options.focus();
      }
    });
    this.element("#view-scan").addEventListener("click", () => {
      const { pointCloud, sourceMesh } = this.engine.snapshot().visibility;
      if (pointCloud || sourceMesh) {
        this.changeLayer({ pointCloud: false, sourceMesh: false });
        return;
      }
      const mesh = this.viewer.hasSourceMesh();
      const points = this.viewer.getPointCloudPointCount() > 0;
      this.changeLayer({
        pointCloud: points && (this.lastScanLayers.pointCloud || !mesh),
        sourceMesh: mesh && (this.lastScanLayers.sourceMesh || !points),
      });
    });
    for (const [id, key] of [["view-points", "pointCloud"], ["view-mesh", "sourceMesh"]] as const) {
      const input = this.element<HTMLInputElement>(`#${id}`);
      input.addEventListener("change", () => {
        this.changeLayer({ [key]: input.checked });
      });
    }
    this.element("#view-cad").addEventListener("click", () => {
      const { cad } = this.engine.snapshot().visibility;
      this.changeLayer({ cad: !cad });
    });
    this.element("#toggle-residuals").addEventListener("click", () => {
      if (!this.element("#heatmap-panel").hidden) {
        this.closeHeatmap();
        return;
      }
      const drone = this.engine.getDrone();
      this.openHeatmap(drone.focus ? { droneId: drone.id, ...drone.focus } : undefined);
    });
    this.element("#heatmap-close").addEventListener("click", () => this.closeHeatmap());
    this.element("#heatmap-retry").addEventListener("click", () => {
      const drone = this.engine.getDrone();
      this.openHeatmap(drone.focus && this.element<HTMLInputElement>("#heatmap-focus").checked
        ? { droneId: drone.id, ...drone.focus } : undefined);
    });
    this.element("#heatmap-focus").addEventListener("change", () => this.element("#heatmap-retry").click());
    const mm = this.element<HTMLInputElement>("#heatmap-mm");
    const applyTolerance = () => {
      if (!mm.reportValidity()) {
        return;
      }
      const fit = this.viewer.heatmap;
      if (fit) {
        fit.tolerance.value = mm.valueAsNumber / 1000;
        this.viewer.updateHeatmapDisplay();
      }
    };
    mm.addEventListener("change", applyTolerance);
    for (const button of this.root.querySelectorAll<HTMLButtonElement>("[data-mm]")) {
      button.addEventListener("click", () => {
        mm.value = button.dataset.mm!;
        applyTolerance();
      });
    }
    this.element("#heatmap-outliers").addEventListener("change", () => {
      const fit = this.viewer.heatmap!;
      fit.outsideOnly.value = this.element<HTMLInputElement>("#heatmap-outliers").checked;
      if (fit.outsideOnly.value) {
        this.beforeIsolation = this.engine.snapshot().visibility;
        this.engine.setVisibility({ sourceMesh: false, pointCloud: !fit.onModel, cad: fit.onModel });
      } else if (this.beforeIsolation) {
        this.engine.setVisibility(this.beforeIsolation);
        this.beforeIsolation = undefined;
      }
      this.viewer.updateHeatmapDisplay();
    });
    this.element("#heatmap-model").addEventListener("change", () => {
      const fit = this.viewer.heatmap!;
      fit.onModel = this.element<HTMLInputElement>("#heatmap-model").checked;
      this.beforeIsolation = undefined;
      this.engine.setVisibility({ pointCloud: !fit.onModel, sourceMesh: false, cad: fit.onModel });
      this.viewer.updateHeatmapDisplay();
    });
    this.element("#toggle-surface-evidence").addEventListener("click", () => {
      const visible = !this.viewer.getSurfaceEvidenceVisible();
      this.viewer.setSurfaceEvidenceVisible(visible);
      this.renderLayerButton("#toggle-surface-evidence", visible);
    });
    this.element("#start-region-brush").addEventListener("click", () => {
      if (this.regionBrushDraft) {
        this.cancelRegionBrushDraft();
        return;
      }
      this.startRegionBrushDraft();
    });
    this.element("#toggle-pov").addEventListener("click", () => {
      const mode = this.engine.snapshot().viewportMode ?? "overview";
      this.engine.setViewportMode(
        mode === "overview" ? "drone" : "overview",
      );
    });
    this.element("#navigation-orbit").addEventListener("click", () => {
      this.setNavigationMode("orbit");
    });
    this.element("#navigation-walk").addEventListener("click", () => {
      this.setNavigationMode("walk");
    });
    this.element("#evaluate-fit").addEventListener("click", async () => {
      const input = this.element<HTMLInputElement>("#fit-tolerance");
      if (!input.reportValidity()) {
        return;
      }
      const tolerance = input.value.trim()
        ? Number(input.value) / 1000
        : undefined;
      try {
        const selectedDrone = this.engine.getDrone();
        const result = await this.runFit(
          { tolerance, showHeatmap: true },
          selectedDrone.focus ? { droneId: selectedDrone.id, ...selectedDrone.focus } : undefined,
          "inspector",
        );
        this.showNotice(
          result.accepted
            ? result.focus
              ? "Focused fit passed locally."
              : "Fit gate passed."
            : `Fit remains partial: ${result.reasons[0] ?? "thresholds not met"}`,
          !result.accepted,
        );
      } catch (error) {
        this.showNotice(
          error instanceof Error
            ? error.message
            : "Could not evaluate the fit.",
          true,
        );
      }
    });
    this.element("#take-picture").addEventListener("click", () => {
      void this.captureFromButton();
    });
    this.element("#clear-cad").addEventListener("click", () => {
      void this.resetCurrentScene();
    });
    this.element("#export-scene").addEventListener("click", () => {
      void this.exportCurrentScene();
    });
    this.element("#export-format").addEventListener("change", () => {
      const format = this.element<HTMLSelectElement>("#export-format").value;
      this.element<HTMLSelectElement>("#export-scope").disabled =
        format === "json" || format === "json-snapshot";
    });
    this.element("#import-scene").addEventListener("click", () => {
      this.element<HTMLInputElement>("#scene-import-file").click();
    });
    this.element("#scene-import-file").addEventListener("change", () => {
      const input =
        this.element<HTMLInputElement>("#scene-import-file");
      const file = input.files?.[0];
      input.value = "";
      if (file) {
        void this.importSceneFile(file);
      }
    });
    this.element("#inventory-search").addEventListener("input", () => {
      const snapshot = this.engine.snapshot();
      this.renderSceneObjects(snapshot);
      this.renderObjectList(snapshot);
    });
    this.element("#add-inventory-item").addEventListener("click", () => {
      this.startNewSceneObject();
    });
    this.element("#add-bounding-box").addEventListener("click", () => {
      this.startBoundingBoxDraft();
    });
    this.element<HTMLInputElement>("#bounding-box-name").addEventListener(
      "input",
      (event) => {
        if (this.boundingBoxDraft) {
          this.boundingBoxDraft.name = (
            event.currentTarget as HTMLInputElement
          ).value;
        }
      },
    );
    this.element("#undo-bounding-box-point").addEventListener(
      "click",
      () => {
        this.undoBoundingBoxDraftPoint();
      },
    );
    this.element("#cancel-bounding-box").addEventListener("click", () => {
      this.cancelBoundingBoxDraft();
    });
    this.element("#finish-bounding-box").addEventListener("click", () => {
      this.finishBoundingBoxDraft();
    });
    this.element<HTMLInputElement>("#region-brush-name").addEventListener(
      "input",
      (event) => {
        if (this.regionBrushDraft) {
          this.regionBrushDraft.name = (
            event.currentTarget as HTMLInputElement
          ).value;
        }
      },
    );
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      "[data-region-brush-operation]",
    )) {
      button.addEventListener("click", () => {
        this.setRegionBrushOperation(
          button.dataset.regionBrushOperation as RegionBrushOperation,
        );
      });
    }
    this.element<HTMLInputElement>("#region-brush-radius").addEventListener(
      "input",
      (event) => {
        if (!this.regionBrushDraft) {
          return;
        }
        this.regionBrushDraft.radius = Number(
          (event.currentTarget as HTMLInputElement).value,
        );
        this.renderRegionBrushDraft();
      },
    );
    for (const input of this.root.querySelectorAll<HTMLInputElement>("[data-region-target], #region-brush-through")) {
      input.addEventListener("change", () => {
        if (!this.regionBrushDraft) {
          return;
        }
        this.finishRegionBrushStroke();
        const target = input.dataset.regionTarget as "points" | "faces" | "components" | undefined;
        this.regionBrushDraft.targets[target ?? "through"] = input.checked;
        this.renderRegionBrushDraft();
      });
    }
    this.element("#undo-region-brush-stroke").addEventListener(
      "click",
      () => this.undoRegionBrushStroke(),
    );
    this.element("#clear-region-brush").addEventListener("click", () => {
      this.clearRegionBrushDraft();
    });
    this.element("#cancel-region-brush").addEventListener("click", () => {
      this.cancelRegionBrushDraft();
    });
    this.element("#finish-region-brush").addEventListener("click", () => {
      this.finishRegionBrushDraft();
    });
    this.element("#object-list").addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        "[data-scene-object-select]",
      );
      if (!button?.dataset.sceneObjectSelect) {
        return;
      }
      this.selectedSceneObjectId = button.dataset.sceneObjectSelect;
      this.sceneObjectEditorMode = "edit";
      this.lastSceneObjectEditorState = "";
      this.engine.selectObject(this.selectedSceneObjectId);
      this.renderSceneObjects(this.engine.snapshot());
    });
    this.element("#cancel-inventory-item").addEventListener("click", () => {
      this.closeSceneObjectEditor();
    });
    this.element("#save-inventory-item").addEventListener("click", () => {
      this.saveSceneObject();
    });
    this.element("#delete-inventory-item").addEventListener("click", () => {
      this.deleteSelectedSceneObject();
    });
    this.element("#inventory-use-region").addEventListener("click", () => {
      const regionId =
        this.element<HTMLSelectElement>("#inventory-region").value ||
        this.selectedRegionId;
      const region = this.engine
        .snapshot()
        .regions.find(({ id }) => id === regionId);
      if (!region) {
        this.showNotice("Select a point region first.", true);
        return;
      }
      this.setSceneObjectVolume(region.volume);
      this.element<HTMLSelectElement>("#inventory-region").value =
        region.id;
    });
    this.element<HTMLSelectElement>("#inventory-class").addEventListener(
      "change",
      (event) => {
        const objectClass = (event.currentTarget as HTMLSelectElement)
          .value as SceneObjectClass;
        if (objectClass === "noise") {
          this.element<HTMLSelectElement>(
            "#inventory-representation",
          ).value = "exclude";
          this.element<HTMLSelectElement>(
            "#inventory-item-status",
          ).value = "excluded";
          this.element<HTMLSelectElement>(
            "#inventory-surface-policy",
          ).value = "not-applicable";
        } else if (objectClass === "unresolved") {
          this.element<HTMLSelectElement>(
            "#inventory-representation",
          ).value = "unresolved";
          this.element<HTMLSelectElement>(
            "#inventory-item-status",
          ).value = "unresolved";
          this.element<HTMLSelectElement>(
            "#inventory-surface-policy",
          ).value = "not-applicable";
        }
      },
    );
    this.element("#object-list").addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const selectButton = target.closest<HTMLButtonElement>(
        "[data-object-select]",
      );
      if (selectButton?.dataset.objectSelect) {
        this.closeSceneObjectEditor();
        this.engine.selectObject(selectButton.dataset.objectSelect);
        return;
      }
      const visibilityButton = target.closest<HTMLButtonElement>(
        "[data-object-visibility]",
      );
      if (visibilityButton?.dataset.objectVisibility) {
        const id = visibilityButton.dataset.objectVisibility;
        const object = this.findCadListObject(
          this.engine.snapshot(),
          id,
        );
        if (object) {
          if ("componentIds" in object) {
            this.engine.updateObject(id, {
              visible: !object.visible,
            });
          } else {
            this.engine.updateComponent(id, {
              visible: !object.visible,
            });
          }
        }
      }
    });
    this.element("#object-list").addEventListener("change", (event) => {
      const checkbox = event.target as HTMLInputElement;
      if (!checkbox.matches("[data-merge-object]")) {
        return;
      }
      if (checkbox.checked) {
        this.mergeSelection.add(checkbox.value);
      } else {
        this.mergeSelection.delete(checkbox.value);
      }
      this.updateMergeButton();
    });
    this.element("#merge-objects").addEventListener("click", () => {
      try {
        const parentObject = this.engine.mergeObjects(
          [...this.mergeSelection],
          this.element<HTMLInputElement>("#group-name").value,
        );
        this.mergeSelection.clear();
        this.element<HTMLInputElement>("#group-name").value = "";
        this.showNotice(
          `${parentObject.name} merged from ${parentObject.childObjectIds?.length ?? 0} objects.`,
        );
      } catch (error) {
        this.showNotice(
          error instanceof Error
            ? error.message
            : "Could not merge the selected objects.",
          true,
        );
      }
    });
    this.element("#save-object").addEventListener("click", () => {
      this.saveSelectedObjectAppearance();
    });
    this.element("#move-group").addEventListener("click", () => {
      this.moveSelectedGroup();
    });
    this.element("#unmerge-group").addEventListener("click", () => {
      const selectedId = this.engine.snapshot().selectedObjectId;
      if (
        !selectedId ||
        (this.engine
          .snapshot()
          .objects.find(({ id }) => id === selectedId)
          ?.childObjectIds?.length ?? 0) < 2
      ) {
        return;
      }
      const parentObject = this.engine.unmergeObject(selectedId);
      this.showNotice(
        `${parentObject.name} unmerged; its objects remain intact.`,
      );
    });

    for (const button of this.root.querySelectorAll<HTMLButtonElement>("[data-add-shape]")) {
      button.addEventListener("click", () => {
        let shapeId: string | undefined;
        try {
          const sceneObject = this.requireSelectedSceneObject([
            "analytic",
            "composed",
          ]);
          const shape = this.engine.addShape(
            button.dataset.addShape as ShapeKind,
          );
          shapeId = shape.id;
          this.attachComponentToObject(sceneObject, shape.id);
          this.closeSceneObjectEditor();
          this.selectShape(shape.id);
        } catch (error) {
          if (shapeId) {
            this.engine.deleteShape(shapeId);
          }
          this.showNotice(
            error instanceof Error
              ? error.message
              : "Could not add the CAD shape.",
            true,
          );
        }
      });
    }

    this.element<HTMLSelectElement>("#shape-select").addEventListener(
      "change",
      (event) => {
        const id = (event.currentTarget as HTMLSelectElement).value;
        this.selectShape(id || undefined);
      },
    );
    this.element("#update-shape").addEventListener("click", () => {
      this.updateSelectedShape();
    });
    this.element("#delete-shape").addEventListener("click", () => {
      if (!this.selectedShapeId) {
        return;
      }
      this.engine.deleteShape(this.selectedShapeId);
      this.selectShape(undefined);
    });
    this.element("#apply-slice").addEventListener("click", () => {
      if (!this.selectedShapeId) {
        return;
      }
      this.engine.cutShape(this.selectedShapeId, {
        z: this.numberValue("#slice-z"),
        keep: this.element<HTMLSelectElement>("#slice-side").value as
          | "above"
          | "below",
      });
    });
    this.element("#clear-slice").addEventListener("click", () => {
      if (this.selectedShapeId) {
        this.engine.clearShapeCut(this.selectedShapeId);
      }
    });

    for (const button of this.root.querySelectorAll<HTMLButtonElement>("[data-add-surface]")) {
      button.addEventListener("click", () => {
        let surfaceId: string | undefined;
        try {
          const sceneObject = this.requireSelectedSceneObject([
            "analytic",
            "composed",
          ]);
          const surface = this.engine.addSurface(
            button.dataset.addSurface as SurfaceKind,
          );
          surfaceId = surface.id;
          this.attachComponentToObject(sceneObject, surface.id);
          this.closeSceneObjectEditor();
          this.selectSurface(surface.id);
        } catch (error) {
          if (surfaceId) {
            this.engine.deleteSurface(surfaceId);
          }
          this.showNotice(
            error instanceof Error
              ? error.message
              : "Could not add the CAD surface.",
            true,
          );
        }
      });
    }
    this.element<HTMLSelectElement>("#surface-select").addEventListener(
      "change",
      (event) => {
        const id = (event.currentTarget as HTMLSelectElement).value;
        this.selectSurface(id || undefined);
      },
    );
    this.element("#update-surface").addEventListener("click", () => {
      this.updateSelectedSurface();
    });
    this.element("#trim-surface").addEventListener("click", () => {
      this.trimSelectedSurface();
    });
    this.element("#delete-surface").addEventListener("click", () => {
      if (!this.selectedSurfaceId) {
        return;
      }
      this.engine.deleteSurface(this.selectedSurfaceId);
      this.selectSurface(undefined);
    });

    this.element<HTMLSelectElement>("#mesh-select").addEventListener(
      "change",
      (event) => {
        const id = (event.currentTarget as HTMLSelectElement).value;
        this.selectMesh(id || undefined);
      },
    );
    this.element("#save-mesh").addEventListener("click", () => {
      this.saveMeshFromEditor();
    });
    this.element("#delete-mesh").addEventListener("click", () => {
      if (!this.selectedMeshId) {
        return;
      }
      this.engine.deleteMesh(this.selectedMeshId);
      this.selectMesh(undefined);
      this.showNotice("Mesh deleted.");
    });

    this.element("#add-region").addEventListener("click", async () => {
      try {
        const rotation = new Euler(
          (this.numberValue("#region-rx") * Math.PI) / 180,
          (this.numberValue("#region-ry") * Math.PI) / 180,
          (this.numberValue("#region-rz") * Math.PI) / 180,
          "XYZ",
        );
        const region = await this.addPointRegion(
          {
            kind: "obb",
            center: [
              this.numberValue("#region-center-x"),
              this.numberValue("#region-center-y"),
              this.numberValue("#region-center-z"),
            ],
            axes: [
              new Vector3(1, 0, 0).applyEuler(rotation).toArray() as Vec3,
              new Vector3(0, 1, 0).applyEuler(rotation).toArray() as Vec3,
              new Vector3(0, 0, 1).applyEuler(rotation).toArray() as Vec3,
            ],
            halfExtents: [
              this.numberValue("#region-half-x"),
              this.numberValue("#region-half-y"),
              this.numberValue("#region-half-z"),
            ],
          },
          this.element<HTMLSelectElement>("#region-mode")
            .value as PointRegionMode,
          this.element<HTMLInputElement>("#region-reason").value,
          this.element<HTMLInputElement>("#region-name").value,
        );
        this.selectRegion(region.id);
        this.showNotice(
          `${region.id} created with ${this.regionCountLabel(region)}.`,
        );
      } catch (error) {
        this.showNotice(
          error instanceof Error
            ? error.message
            : "Could not create the point region.",
          true,
        );
      }
    });
    this.element<HTMLSelectElement>("#region-select").addEventListener(
      "change",
      (event) => {
        const id = (event.currentTarget as HTMLSelectElement).value;
        this.selectRegion(id || undefined);
      },
    );
    this.element("#delete-region").addEventListener("click", async () => {
      if (!this.selectedRegionId) {
        return;
      }
      const regionId = this.selectedRegionId;
      try {
        await this.deletePointRegion(regionId);
        this.selectRegion(undefined);
      } catch (error) {
        this.showNotice(
          error instanceof Error
            ? error.message
            : "Could not delete the point region.",
          true,
        );
      }
    });
    this.element("#assign-region").addEventListener("click", () => {
      try {
        const region = this.engine.snapshot().regions.find(region => region.id === this.selectedRegionId);
        if (!region) throw new Error("Select a region first.");
        const ownerId = this.element<HTMLSelectElement>("#region-owner").value;
        const owner = this.engine.snapshot().objects.find(object => object.id === ownerId);
        if (owner) {
          this.bindObjectRegions(owner.id, [...new Set([...(owner.sourceRegionIds ?? []), region.id])]);
        } else {
          const id = `object-${crypto.randomUUID().slice(0, 8)}`;
          this.createSceneObjectFromRegions({ id, name: region.name, class: "unresolved", visibility: "partial", evidence: "observed", confidence: 1,
            representation: "source-topology", surfacePolicy: "not-applicable", validationRule: "Preserve selected source geometry.",
            relationships: [], status: "planned", componentIds: [], sourceRegionIds: [region.id], color: "#1689a2", visible: true });
        }
        this.showNotice("Selected geometry assigned. Use the object's eye control to hide or restore it.");
      } catch (error) { this.showNotice(error instanceof Error ? error.message : "Could not assign the region.", true); }
    });
    this.element("#unassign-region").addEventListener("click", () => {
      try {
        for (const object of this.engine.snapshot().objects) {
          if (object.sourceRegionIds?.includes(this.selectedRegionId!)) {
            this.bindObjectRegions(object.id, object.sourceRegionIds.filter(id => id !== this.selectedRegionId));
          }
        }
        this.showNotice("Selected geometry is unassigned and visible again.");
      } catch (error) { this.showNotice(error instanceof Error ? error.message : "Could not unassign the region.", true); }
    });
    this.element("#update-region").addEventListener("click", async () => {
      if (!this.selectedRegionId) {
        return;
      }
      try {
        const region = await this.updatePointRegion(this.selectedRegionId, {
          mode: this.element<HTMLSelectElement>("#selected-region-mode")
            .value as PointRegionMode,
          reason:
            this.element<HTMLInputElement>("#selected-region-reason").value,
          name:
            this.element<HTMLInputElement>("#selected-region-name").value,
        });
        this.showNotice(
          region.mode === "exclude"
            ? `${region.id} excluded from fitting.`
            : `${region.id} restored to inspection only.`,
        );
      } catch (error) {
        this.showNotice(
          error instanceof Error
            ? error.message
            : "Could not update the point region.",
          true,
        );
      }
    });
    this.element<HTMLInputElement>("#cloud-file").addEventListener(
      "change",
      (event) => {
        const file = (event.currentTarget as HTMLInputElement).files?.[0];
        if (file) {
          void this.uploadPointCloud(file).catch((error: unknown) => {
            console.error(`Could not upload ${file.name}.`, error);
          });
        }
      },
    );
  }

  private bindApplicationMenu(): void {
    const menuBar = this.element<HTMLElement>("#application-menu");
    const groups = [
      ...menuBar.querySelectorAll<HTMLDetailsElement>(
        ".application-menu-group",
      ),
    ];
    const closeMenus = (): void => {
      for (const group of groups) {
        group.open = false;
      }
    };
    const syncMenuItems = (group: HTMLDetailsElement): void => {
      for (const item of group.querySelectorAll<HTMLButtonElement>(
        "[data-menu-target]",
      )) {
        const targetId = item.dataset.menuTarget;
        if (!targetId) {
          throw new Error("Application menu item has no command target.");
        }
        const target = this.element<HTMLElement>(`#${targetId}`);
        if (
          target instanceof HTMLButtonElement ||
          target instanceof HTMLInputElement ||
          target instanceof HTMLSelectElement
        ) {
          item.disabled = target.disabled;
        }
        const checked = target instanceof HTMLInputElement
          ? String(target.checked)
          : target.getAttribute("aria-pressed") ?? target.getAttribute("aria-expanded");
        if (checked !== null) {
          item.setAttribute("aria-checked", checked);
        }
      }
    };

    for (const group of groups) {
      group.addEventListener("toggle", () => {
        if (!group.open) {
          return;
        }
        for (const otherGroup of groups) {
          if (otherGroup !== group) {
            otherGroup.open = false;
          }
        }
        syncMenuItems(group);
      });
    }

    menuBar.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) {
        return;
      }
      const item = event.target.closest<HTMLButtonElement>(
        ".application-menu-item",
      );
      if (!item || !menuBar.contains(item)) {
        return;
      }
      const targetId = item.dataset.menuTarget;
      if (item.dataset.menuExport === "json") {
        void this.exportCurrentScene("json");
      } else if (targetId) {
        this.element<HTMLElement>(`#${targetId}`).click();
      }
      const group = item.closest<HTMLDetailsElement>(
        ".application-menu-group",
      );
      if (!group) {
        throw new Error("Application menu item is outside a menu group.");
      }
      group.open = false;
    });

    this.root.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) {
        return;
      }
      if (!event.target.closest("#application-menu")) {
        closeMenus();
      }
    });
    this.root.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") {
        return;
      }
      const openGroup = groups.find((group) => group.open);
      if (!openGroup) {
        return;
      }
      openGroup.open = false;
      openGroup.querySelector<HTMLElement>("summary")!.focus();
    });
  }

  private hubUrl(path: string): string {
    const url = new URL(urlForWorkspace(
      sessionHubUrl(path),
      this.workspaceId,
    ));
    url.searchParams.set("scene", sceneUrlValue(this.sceneSource));
    return url.toString();
  }

  private renderState(snapshot: CadgroundSnapshot): void {
    this.hideObjectTooltip();
    const position = snapshot.camera.position;
    const forward = snapshot.camera.forward;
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
    const selectedDrone =
      drones.find(({ id }) => id === snapshot.selectedDroneId) ?? drones[0]!;
    const droneSelect = this.element<HTMLSelectElement>("#drone-select");
    const droneOptionsKey = [...droneSelect.options]
      .map(({ value, text }) => `${value}:${text}`)
      .join("|");
    const nextDroneOptionsKey = drones
      .map(({ id, name }) => `${id}:${name}`)
      .join("|");
    if (droneOptionsKey !== nextDroneOptionsKey) {
      droneSelect.replaceChildren(
        ...drones.map(({ id, name }) => new Option(name, id)),
      );
    }
    droneSelect.value = selectedDrone.id;
    this.setText("#drone-name", selectedDrone.name);
    this.element<HTMLButtonElement>("#delete-drone").disabled =
      drones.length === 1;
    const preview = this.element<HTMLCanvasElement>("#drone-preview");
    preview.ariaLabel = `Live view from ${selectedDrone.name}`;
    const focusRegionSelect =
      this.element<HTMLSelectElement>("#drone-focus-region");
    focusRegionSelect.replaceChildren(
      new Option("Choose an inspect region", ""),
      ...snapshot.regions
        .filter(({ mode }) => mode === "inspect")
        .map(
          (region) =>
            new Option(
              `${region.name} · ${region.id} · ${this.regionCountLabel(region)}`,
              region.id,
            ),
        ),
    );
    if (selectedDrone.focus?.regionId) {
      focusRegionSelect.value = selectedDrone.focus.regionId;
    }
    this.element<HTMLButtonElement>("#set-drone-focus").disabled =
      snapshot.regions.every(({ mode }) => mode !== "inspect");
    this.element<HTMLButtonElement>("#clear-drone-focus").disabled =
      !selectedDrone.focus;
    this.setText(
      "#drone-focus-summary",
      selectedDrone.focus
        ? `${selectedDrone.focus.regionId ?? "Custom bounds"} · ` +
            `center [${selectedDrone.focus.volume.center.join(", ")}] · ` +
            `half extents [${selectedDrone.focus.volume.halfExtents.join(", ")}]` +
            (selectedDrone.focus.objectIds
              ? ` · ${selectedDrone.focus.objectIds.length} model scope`
              : " · all intersecting model components")
        : "Full scene",
    );

    this.setText("#camera-x", this.format(position[0]));
    this.setText("#camera-y", this.format(position[1]));
    this.setText("#camera-z", this.format(position[2]));
    this.setText("#camera-fx", this.format(forward[0]));
    this.setText("#camera-fy", this.format(forward[1]));
    this.setText("#camera-fz", this.format(forward[2]));
    this.syncHeatmap(snapshot);
    this.renderLayers(snapshot);
    const { pointCloud: pointsVisible, sourceMesh: sourceMeshVisible } = snapshot.visibility;
    this.renderLayerButton(
      "#toggle-surface-evidence",
      this.viewer.getSurfaceEvidenceVisible(),
    );
    const dronePov = (snapshot.viewportMode ?? "overview") === "drone";
    this.renderLayerButton("#toggle-pov", dronePov);
    const navigationMode = this.viewer.getNavigationMode();
    this.renderLayerButton(
      "#navigation-orbit",
      !dronePov && navigationMode === "orbit",
    );
    this.renderLayerButton(
      "#navigation-walk",
      !dronePov && navigationMode === "walk",
    );
    this.element<HTMLCanvasElement>("#main-canvas").ariaLabel =
      dronePov
        ? "Following the agent drone. Click or drag in the view, scroll, or select Walk or Orbit to navigate independently."
        : navigationMode === "walk"
          ? "Interactive overview of the scan, model, and drone camera. Left-drag to look, use W A S D to fly, Space to rise, and Control to descend."
          : "Interactive overview of the scan, model, and drone camera. Drag to orbit around a fixed point.";
    const interactionHint = pointsVisible
      ? "click a point for coordinates"
      : sourceMeshVisible
        ? "textured mesh · enable Point cloud for exact vertices"
        : "reconstructed model";
    this.setText(
      "#viewport-help",
      dronePov
        ? `Following ${selectedDrone.name}${selectedDrone.focus ? " · focused" : ""} · click, drag, or scroll to navigate`
        : `${interactionHint} · ${this.overviewNavigationHelp()}`,
    );
    this.renderBoundingBoxDraft();
    this.renderRegionBrushDraft();
    this.element<HTMLButtonElement>("#evaluate-fit").textContent =
      selectedDrone.focus ? "Evaluate focused fit" : "Evaluate fit";
    this.renderFitSummary(snapshot.fitEvaluation);
    this.renderSceneObjects(snapshot);
    this.renderObjectList(snapshot);
    this.renderObjectInspector(snapshot);

    const selectedShapeId = snapshot.shapes.some(
      (shape) => shape.id === snapshot.selectedObjectId,
    )
      ? snapshot.selectedObjectId
      : undefined;
    if (this.selectedShapeId !== selectedShapeId) {
      this.selectedShapeId = selectedShapeId;
      this.lastInspectorState = "";
    }

    const select = this.element<HTMLSelectElement>("#shape-select");
    const previousValue = this.selectedShapeId ?? "";
    select.replaceChildren();
    if (snapshot.shapes.length === 0) {
      select.add(new Option("No shapes yet", ""));
    } else {
      select.add(new Option("Choose a shape", ""));
      for (const shape of snapshot.shapes) {
        select.add(new Option(shape.name, shape.id));
      }
    }
    select.value = previousValue;

    const selected = snapshot.shapes.find(
      (shape) => shape.id === this.selectedShapeId,
    );
    this.renderShapeInspector(selected);

    const selectedSurfaceId = snapshot.surfaces.some(
      (surface) => surface.id === snapshot.selectedObjectId,
    )
      ? snapshot.selectedObjectId
      : undefined;
    if (this.selectedSurfaceId !== selectedSurfaceId) {
      this.selectedSurfaceId = selectedSurfaceId;
      this.lastSurfaceInspectorState = "";
    }

    const surfaceSelect =
      this.element<HTMLSelectElement>("#surface-select");
    const previousSurfaceValue = this.selectedSurfaceId ?? "";
    surfaceSelect.replaceChildren();
    if (snapshot.surfaces.length === 0) {
      surfaceSelect.add(new Option("No surfaces yet", ""));
    } else {
      surfaceSelect.add(new Option("Choose a surface", ""));
      for (const surface of snapshot.surfaces) {
        surfaceSelect.add(new Option(surface.name, surface.id));
      }
    }
    surfaceSelect.value = previousSurfaceValue;

    const selectedSurface = snapshot.surfaces.find(
      (surface) => surface.id === this.selectedSurfaceId,
    );
    this.renderSurfaceInspector(selectedSurface);

    const selectedMeshId = snapshot.meshes.some(
      (mesh) => mesh.id === snapshot.selectedObjectId,
    )
      ? snapshot.selectedObjectId
      : undefined;
    if (this.selectedMeshId !== selectedMeshId) {
      this.selectedMeshId = selectedMeshId;
      this.lastMeshInspectorState = "";
    }
    const meshSelect = this.element<HTMLSelectElement>("#mesh-select");
    meshSelect.replaceChildren();
    if (snapshot.meshes.length === 0) {
      meshSelect.add(new Option("No meshes yet", ""));
    } else {
      meshSelect.add(new Option("Add a new mesh", ""));
      for (const mesh of snapshot.meshes) {
        meshSelect.add(new Option(mesh.name, mesh.id));
      }
    }
    meshSelect.value = this.selectedMeshId ?? "";
    this.renderMeshInspector(
      snapshot.meshes.find((mesh) => mesh.id === this.selectedMeshId),
    );

    const selectedRegionId = snapshot.regions.some(
      (region) => region.id === snapshot.selectedObjectId,
    )
      ? snapshot.selectedObjectId
      : undefined;
    if (this.selectedRegionId !== selectedRegionId) {
      this.selectedRegionId = selectedRegionId;
      this.lastRegionInspectorState = "";
    }
    const regionSelect = this.element<HTMLSelectElement>("#region-select");
    regionSelect.replaceChildren();
    if (snapshot.regions.length === 0) {
      regionSelect.add(new Option("No regions yet", ""));
    } else {
      regionSelect.add(new Option("Choose a region", ""));
      for (const region of snapshot.regions) {
        regionSelect.add(
          new Option(
            `${region.mode === "exclude" ? "Excluded · " : ""}${region.name} · ${region.id} · ${this.regionCountLabel(region)}`,
            region.id,
          ),
        );
      }
    }
    regionSelect.value = this.selectedRegionId ?? "";
    const regionOwner = this.element<HTMLSelectElement>("#region-owner");
    const ownerValue = regionOwner.value;
    regionOwner.replaceChildren(new Option("New object", ""));
    for (const object of snapshot.objects) regionOwner.add(new Option(object.name, object.id));
    regionOwner.value = ownerValue;
    const selectedRegion = snapshot.regions.find(
      (region) => region.id === this.selectedRegionId,
    );
    const regionInspector = this.element("#region-inspector");
    regionInspector.hidden = !selectedRegion;
    this.setText(
      "#region-summary",
      selectedRegion
        ? `${selectedRegion.name} · ${selectedRegion.id} contains ${this.regionCountLabel(selectedRegion)}` +
            (selectedRegion.membership && selectedRegion.membership.kind !== "volume"
              ? " in an exact saved selection"
              : " inside its oriented volume") +
            (selectedRegion.mode === "exclude"
              ? ` and is excluded from fitting: ${selectedRegion.reason}`
              : " and is available for inspection.")
        : "",
    );
    if (selectedRegion) {
      const inspectorState = JSON.stringify({
        id: selectedRegion.id,
        name: selectedRegion.name,
        mode: selectedRegion.mode,
        reason: selectedRegion.reason,
        membershipKind: selectedRegion.membership?.kind ?? "volume",
      });
      if (inspectorState !== this.lastRegionInspectorState) {
        this.lastRegionInspectorState = inspectorState;
        this.element<HTMLSelectElement>("#selected-region-mode").value =
          selectedRegion.mode;
        this.element<HTMLInputElement>("#selected-region-name").value =
          selectedRegion.name;
        this.element<HTMLInputElement>("#selected-region-reason").value =
          selectedRegion.reason ?? "";
      }
      const exact = selectedRegion.membership?.kind === "point-mask";
      const modeInput =
        this.element<HTMLSelectElement>("#selected-region-mode");
      modeInput.disabled = false;
      modeInput.title = "Exclusion affects fitting; visibility is controlled by the owning object.";
    }
    this.setText(
      "#selected-object-id",
      snapshot.selectedObjectId ??
        (this.sceneObjectEditorMode === "edit"
          ? this.selectedSceneObjectId
          : undefined) ??
        "No selection",
    );
  }

  private renderSceneObjects(snapshot: CadgroundSnapshot): void {
    const objects = snapshot.objects;
    const finished = objects.filter(
      ({ status: objectStatus }) =>
        objectStatus === "validated" || objectStatus === "excluded",
    ).length;
    this.setText(
      "#inventory-count",
      objects.length === 0
        ? "0 objects"
        : `${finished}/${objects.length} finished`,
    );

    const editor = this.element("#inventory-editor");
    if (this.sceneObjectEditorMode === "closed") {
      editor.hidden = true;
      return;
    }
    if (this.sceneObjectEditorMode === "create") {
      editor.hidden = false;
      if (!this.lastSceneObjectEditorState) {
        this.renderSceneObjectEditor(
          this.defaultSceneObject(snapshot),
          snapshot,
          true,
        );
      }
      return;
    }
    const selected = objects.find(
      ({ id }) => id === this.selectedSceneObjectId,
    );
    if (!selected) {
      this.closeSceneObjectEditor();
      return;
    }
    this.renderSceneObjectEditor(selected, snapshot, false);
  }

  private renderSceneObjectEditor(
    object: SceneObjectState,
    snapshot: CadgroundSnapshot,
    creating: boolean,
  ): void {
    const editor = this.element("#inventory-editor");
    editor.hidden = false;
    const serialized = JSON.stringify({
      creating,
      object,
      drones: snapshot.drones?.map(({ id, name }) => ({ id, name })),
      regions: snapshot.regions.map(({ id, mode }) => ({ id, mode })),
    });
    if (serialized === this.lastSceneObjectEditorState) {
      return;
    }
    this.lastSceneObjectEditorState = serialized;
    this.setText(
      "#inventory-editor-title",
      creating ? "New object" : object.id,
    );
    const idInput = this.element<HTMLInputElement>("#inventory-id");
    idInput.value = object.id;
    idInput.disabled = !creating;
    this.element<HTMLInputElement>("#inventory-name").value = object.name;
    this.element<HTMLSelectElement>("#inventory-class").value =
      object.class;
    const representation =
      this.element<HTMLSelectElement>("#inventory-representation");
    representation.value = object.representation;
    representation.disabled = false;
    representation.title =
      "Set an in-progress object back to To vectorize before changing its method.";
    this.element<HTMLSelectElement>("#inventory-item-status").value =
      object.status;
    this.element<HTMLInputElement>("#inventory-confidence").value =
      String(object.confidence);
    this.setSceneObjectVolume(
      object.planningVolume ?? this.pointCloud.volume,
    );
    this.element<HTMLSelectElement>("#inventory-visibility").value =
      object.visibility;
    this.element<HTMLSelectElement>("#inventory-evidence").value =
      object.evidence;
    this.element<HTMLSelectElement>(
      "#inventory-surface-policy",
    ).value = object.surfacePolicy;

    const droneSelect =
      this.element<HTMLSelectElement>("#inventory-drone");
    droneSelect.replaceChildren(
      new Option("Unassigned", ""),
      ...(snapshot.drones ?? []).map(
        ({ id, name }) => new Option(`${name} · ${id}`, id),
      ),
    );
    droneSelect.value = object.assignedDroneId ?? "";
    const regionSelect =
      this.element<HTMLSelectElement>("#inventory-region");
    regionSelect.replaceChildren(
      new Option("No region", ""),
      ...snapshot.regions.map(
        ({ id, mode }) =>
          new Option(
            `${id} · ${mode === "exclude" ? "excluded" : "inspect"}`,
            id,
          ),
      ),
    );
    regionSelect.value = object.regionId ?? "";
    this.element<HTMLTextAreaElement>(
      "#inventory-relationships",
    ).value = object.relationships.join("\n");
    this.element<HTMLTextAreaElement>(
      "#inventory-validation-rule",
    ).value = object.validationRule;
    this.element<HTMLTextAreaElement>(
      "#inventory-inference-reason",
    ).value = object.inferenceReason ?? "";
    this.element<HTMLTextAreaElement>("#inventory-notes").value =
      object.notes ?? "";
    const deleteButton =
      this.element<HTMLButtonElement>("#delete-inventory-item");
    deleteButton.hidden = creating;
    deleteButton.disabled = false;
  }

  private defaultSceneObject(
    snapshot: CadgroundSnapshot,
  ): SceneObjectState {
    const usedIds = new Set(
      snapshot.objects.map(({ id }) => id),
    );
    let sequence = usedIds.size + 1;
    let id = `object-${String(sequence).padStart(3, "0")}`;
    while (usedIds.has(id)) {
      sequence += 1;
      id = `object-${String(sequence).padStart(3, "0")}`;
    }
    return {
      id,
      name: "New object",
      class: "structure",
      planningVolume: structuredClone(this.pointCloud.volume),
      visibility: "clear",
      evidence: "observed",
      confidence: 0.8,
      representation: "analytic",
      surfacePolicy: "continuous",
      validationRule:
        "Match observed boundaries, orientation, position, and relationships.",
      relationships: [],
      status: "planned",
      componentIds: [],
      color: "#1595ad",
      visible: true,
    };
  }

  private startNewSceneObject(): void {
    this.selectedSceneObjectId = undefined;
    this.sceneObjectEditorMode = "create";
    this.lastSceneObjectEditorState = "";
    this.renderSceneObjects(this.engine.snapshot());
    this.element<HTMLInputElement>("#inventory-name").select();
  }

  private closeSceneObjectEditor(): void {
    this.sceneObjectEditorMode = "closed";
    this.selectedSceneObjectId = undefined;
    this.lastSceneObjectEditorState = "";
    this.element("#inventory-editor").hidden = true;
    for (const row of this.root.querySelectorAll(
      ".inventory-list-row.is-selected",
    )) {
      row.classList.remove("is-selected");
    }
  }

  private collectSceneObject(): SceneObjectState {
    const id = this.element<HTMLInputElement>("#inventory-id").value.trim();
    const name =
      this.element<HTMLInputElement>("#inventory-name").value.trim();
    if (!id || !name) {
      throw new Error("Object ID and name are required.");
    }
    const inferenceReason =
      this.element<HTMLTextAreaElement>(
        "#inventory-inference-reason",
      ).value.trim();
    const notes =
      this.element<HTMLTextAreaElement>("#inventory-notes").value.trim();
    const assignedDroneId =
      this.element<HTMLSelectElement>("#inventory-drone").value;
    const regionId =
      this.element<HTMLSelectElement>("#inventory-region").value;
    const existing =
      this.sceneObjectEditorMode === "edit"
        ? this.engine
            .snapshot()
            .objects.find(
              (object) => object.id === this.selectedSceneObjectId,
            )
        : undefined;
    return {
      id,
      name,
      class: this.element<HTMLSelectElement>("#inventory-class")
        .value as SceneObjectClass,
      planningVolume: this.sceneObjectVolumeFromEditor(),
      visibility: this.element<HTMLSelectElement>(
        "#inventory-visibility",
      ).value as SceneObjectState["visibility"],
      evidence: this.element<HTMLSelectElement>("#inventory-evidence")
        .value as ObjectEvidence,
      confidence: this.numberValue("#inventory-confidence"),
      representation: this.element<HTMLSelectElement>(
        "#inventory-representation",
      ).value as ObjectRepresentation,
      surfacePolicy: this.element<HTMLSelectElement>(
        "#inventory-surface-policy",
      ).value as ObjectSurfacePolicy,
      validationRule: this.element<HTMLTextAreaElement>(
        "#inventory-validation-rule",
      ).value,
      relationships: this.parseLines(
        this.element<HTMLTextAreaElement>(
          "#inventory-relationships",
        ).value,
      ),
      status: this.element<HTMLSelectElement>(
        "#inventory-item-status",
      ).value as SceneObjectStatus,
      componentIds: [...(existing?.componentIds ?? [])],
      sourceRegionIds: existing?.sourceRegionIds ? [...existing.sourceRegionIds] : undefined,
      inferredComponentIds: existing?.inferredComponentIds
        ? [...existing.inferredComponentIds]
        : undefined,
      childObjectIds: existing?.childObjectIds
        ? [...existing.childObjectIds]
        : undefined,
      parentObjectId: existing?.parentObjectId,
      assignedDroneId: assignedDroneId || undefined,
      regionId: regionId || undefined,
      inferenceReason: inferenceReason || undefined,
      placement: existing?.placement
        ? structuredClone(existing.placement)
        : undefined,
      importedModel: existing?.importedModel
        ? structuredClone(existing.importedModel)
        : undefined,
      notes: notes || undefined,
      color: existing?.color ?? "#1595ad",
      visible: existing?.visible ?? true,
    };
  }

  private saveSceneObject(): void {
    try {
      const object = this.collectSceneObject();
      if (this.sceneObjectEditorMode === "create") {
        this.engine.createObject(object);
        this.selectedSceneObjectId = object.id;
        this.sceneObjectEditorMode = "edit";
        this.showNotice(`${object.id} added.`);
        return;
      }
      if (!this.selectedSceneObjectId) {
        return;
      }
      const { id: _id, ...patch } = object;
      this.engine.updateObject(
        this.selectedSceneObjectId,
        patch,
      );
      this.showNotice(`${this.selectedSceneObjectId} updated.`);
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not save the object.",
        true,
      );
    }
  }

  private deleteSelectedSceneObject(): void {
    if (
      this.sceneObjectEditorMode !== "edit" ||
      !this.selectedSceneObjectId
    ) {
      return;
    }
    const id = this.selectedSceneObjectId;
    if (
      !window.confirm(
        `Delete object ${id} and its CAD geometry?`,
      )
    ) {
      return;
    }
    try {
      this.engine.deleteObject(id);
      this.closeSceneObjectEditor();
      this.showNotice(`${id} and its owned CAD components were removed.`);
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not delete the object.",
        true,
      );
    }
  }

  private setSceneObjectVolume(volume: SpatialVolume): void {
    this.inputValue("#inventory-center-x", volume.center[0]);
    this.inputValue("#inventory-center-y", volume.center[1]);
    this.inputValue("#inventory-center-z", volume.center[2]);
    this.inputValue("#inventory-half-x", volume.halfExtents[0]);
    this.inputValue("#inventory-half-y", volume.halfExtents[1]);
    this.inputValue("#inventory-half-z", volume.halfExtents[2]);
    const matrix = new Matrix4().makeBasis(
      new Vector3().fromArray(volume.axes[0]),
      new Vector3().fromArray(volume.axes[1]),
      new Vector3().fromArray(volume.axes[2]),
    );
    const rotation = new Euler().setFromRotationMatrix(matrix, "XYZ");
    this.inputValue("#inventory-rx", (rotation.x * 180) / Math.PI);
    this.inputValue("#inventory-ry", (rotation.y * 180) / Math.PI);
    this.inputValue("#inventory-rz", (rotation.z * 180) / Math.PI);
  }

  private sceneObjectVolumeFromEditor(): SpatialVolume {
    const rotation = new Euler(
      (this.numberValue("#inventory-rx") * Math.PI) / 180,
      (this.numberValue("#inventory-ry") * Math.PI) / 180,
      (this.numberValue("#inventory-rz") * Math.PI) / 180,
      "XYZ",
    );
    return {
      kind: "obb",
      center: [
        this.numberValue("#inventory-center-x"),
        this.numberValue("#inventory-center-y"),
        this.numberValue("#inventory-center-z"),
      ],
      axes: [
        new Vector3(1, 0, 0).applyEuler(rotation).toArray() as Vec3,
        new Vector3(0, 1, 0).applyEuler(rotation).toArray() as Vec3,
        new Vector3(0, 0, 1).applyEuler(rotation).toArray() as Vec3,
      ],
      halfExtents: [
        this.numberValue("#inventory-half-x"),
        this.numberValue("#inventory-half-y"),
        this.numberValue("#inventory-half-z"),
      ],
    };
  }

  private parseLines(value: string): string[] {
    return [
      ...new Set(
        value
          .split(/\r?\n/)
          .map((entry) => entry.trim())
          .filter(Boolean),
      ),
    ];
  }

  private requireSelectedSceneObject(
    allowedRepresentations: ObjectRepresentation[],
  ): SceneObjectState {
    const object = this.engine.snapshot().objects.find(
      ({ id }) => id === this.selectedSceneObjectId,
    );
    if (!object || this.sceneObjectEditorMode !== "edit") {
      throw new Error(
        "Select the surveyed object that will own this CAD geometry.",
      );
    }
    if (!allowedRepresentations.includes(object.representation)) {
      throw new Error(
        `${object.id} is assigned ${object.representation}; use that reconstruction method.`,
      );
    }
    if (
      object.status === "excluded" ||
      object.status === "unresolved"
    ) {
      throw new Error(
        `${object.id} cannot receive CAD while its state is ${object.status}.`,
      );
    }
    if (!object.assignedDroneId) {
      throw new Error(
        `Assign ${object.id} to a drone before creating CAD.`,
      );
    }
    return object;
  }

  private attachComponentToObject(
    object: SceneObjectState,
    componentId: string,
  ): void {
    const nextStatus: SceneObjectStatus =
      object.status === "validated" || object.status === "modeled"
        ? "modeled"
        : "in-progress";
    this.engine.updateObject(object.id, {
      componentIds: [
        ...new Set([...object.componentIds, componentId]),
      ],
      status: nextStatus,
    });
  }

  private renderObjectList(snapshot: CadgroundSnapshot): void {
    const sceneObjects = snapshot.objects;
    const components: CadComponent[] = [
      ...snapshot.shapes,
      ...snapshot.surfaces,
      ...snapshot.meshes.filter((mesh) => !mesh.reference),
    ];
    const componentsById = new Map(
      components.map((component) => [component.id, component]),
    );
    const objectsById = new Map(
      sceneObjects.map((object) => [object.id, object]),
    );
    const rootObjectIds = new Set(
      sceneObjects
        .filter(({ parentObjectId }) => !parentObjectId)
        .map(({ id }) => id),
    );
    for (const selectedId of [...this.mergeSelection]) {
      if (!rootObjectIds.has(selectedId)) {
        this.mergeSelection.delete(selectedId);
      }
    }

    const completedCount = sceneObjects.filter(
      ({ status }) => status === "validated" || status === "excluded",
    ).length;
    this.setText(
      "#object-count",
      `${sceneObjects.length} objects · ${components.length} CAD components · ` +
        `${Math.max(sceneObjects.length - completedCount, 0)} left`,
    );
    const list = this.element("#object-list");
    list.replaceChildren();
    const query = this.element<HTMLInputElement>("#inventory-search")
      .value.trim()
      .toLocaleLowerCase();
    const matchesObjectTree = (
      object: SceneObjectState,
      seen = new Set<string>(),
    ): boolean => {
      if (!query) {
        return true;
      }
      if (seen.has(object.id)) {
        return false;
      }
      seen.add(object.id);
      const componentNames = object.componentIds.flatMap((componentId) => {
        const component = componentsById.get(componentId);
        return component ? [component.id, component.name] : [componentId];
      });
      if (
        [
          object.id,
          object.name,
          object.class,
          object.representation,
          object.status,
          object.assignedDroneId ?? "",
          ...componentNames,
        ].some((value) => value.toLocaleLowerCase().includes(query))
      ) {
        return true;
      }
      return (object.childObjectIds ?? []).some((childId) => {
        const child = objectsById.get(childId);
        return child ? matchesObjectTree(child, seen) : false;
      });
    };
    const appendComponentRow = (
      component: CadComponent,
      depth: number,
      owner: SceneObjectState,
      parentVisible: boolean,
    ): void => {
      const row = document.createElement("div");
      row.className = "object-list-row is-child";
      row.classList.toggle("is-grandchild", depth > 1);
      row.style.setProperty("--object-depth", String(depth));
      const effectiveVisible = component.visible && parentVisible;
      row.classList.toggle("is-hidden", !effectiveVisible);
      row.classList.toggle(
        "is-selected",
        snapshot.selectedObjectId === component.id,
      );

      const spacer = document.createElement("span");
      spacer.className = "object-list-spacer";
      row.append(spacer);

      const visibility = document.createElement("button");
      visibility.type = "button";
      visibility.className = "object-visibility-button";
      visibility.dataset.objectVisibility = component.id;
      visibility.setAttribute("aria-pressed", String(component.visible));
      visibility.title = component.visible ? "Hide component" : "Show component";
      visibility.textContent = component.visible ? "●" : "○";
      row.append(visibility);

      const swatch = document.createElement("span");
      swatch.className = "object-color-swatch";
      swatch.style.backgroundColor = owner.color;
      row.append(swatch);

      const select = document.createElement("button");
      select.type = "button";
      select.className = "object-select-button";
      select.dataset.objectSelect = component.id;
      const name = document.createElement("span");
      name.textContent = component.name;
      const id = document.createElement("code");
      id.textContent = component.id;
      select.append(name, id);
      row.append(select);
      list.append(row);
    };

    const appendObject = (
      object: SceneObjectState,
      depth: number,
      ancestorsVisible: boolean,
    ): void => {
      const effectiveVisible = object.visible && ancestorsVisible;
      const row = document.createElement("div");
      row.className = "object-list-row inventory-list-row";
      row.classList.toggle("is-child", depth > 0);
      row.classList.toggle("is-grandchild", depth > 1);
      row.classList.toggle("is-hidden", !effectiveVisible);
      row.classList.toggle(
        "is-selected",
        snapshot.selectedObjectId === object.id ||
          (this.sceneObjectEditorMode === "edit" &&
            this.selectedSceneObjectId === object.id),
      );
      row.style.setProperty("--object-depth", String(depth));

      if (!object.parentObjectId) {
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = object.id;
        checkbox.checked = this.mergeSelection.has(object.id);
        checkbox.dataset.mergeObject = object.id;
        checkbox.title = `Include ${object.name} in a new parent object`;
        row.append(checkbox);
      } else {
        const spacer = document.createElement("span");
        spacer.className = "object-list-spacer";
        row.append(spacer);
      }

      const visibility = document.createElement("button");
      visibility.type = "button";
      visibility.className = "object-visibility-button";
      visibility.dataset.objectVisibility = object.id;
      visibility.setAttribute("aria-pressed", String(object.visible));
      visibility.title = object.visible ? "Hide object" : "Show object";
      visibility.textContent = object.visible ? "●" : "○";
      row.append(visibility);

      const swatch = document.createElement("span");
      swatch.className = "object-color-swatch";
      swatch.style.backgroundColor = object.color;
      row.append(swatch);

      const select = document.createElement("button");
      select.type = "button";
      select.className = "object-select-button";
      select.dataset.sceneObjectSelect = object.id;
      const identity = document.createElement("span");
      identity.className = "inventory-row-identity";
      const name = document.createElement("strong");
      name.textContent = object.name;
      const id = document.createElement("code");
      id.textContent = object.id;
      identity.append(name, id);
      const metadata = document.createElement("span");
      metadata.className = "inventory-row-metadata";
      const method = document.createElement("span");
      method.textContent = object.representation.replaceAll("-", " ");
      const status = document.createElement("span");
      status.className = `inventory-status inventory-status-${object.status}`;
      status.textContent =
        object.status === "planned"
          ? "to vectorize"
          : object.status.replaceAll("-", " ");
      metadata.append(method, status);
      select.append(identity, metadata);
      row.append(select);
      list.append(row);

      for (const componentId of object.componentIds) {
        const component = componentsById.get(componentId);
        if (component) {
          appendComponentRow(component, depth + 1, object, effectiveVisible);
        }
      }
      for (const childId of object.childObjectIds ?? []) {
        const child = objectsById.get(childId);
        if (child) {
          appendObject(child, depth + 1, effectiveVisible);
        }
      }
      if (
        object.componentIds.length === 0 &&
        (object.childObjectIds?.length ?? 0) === 0
      ) {
        const placeholder = document.createElement("p");
        placeholder.className = "inventory-cad-placeholder";
        placeholder.textContent =
          object.status === "excluded"
            ? "Confirmed noise · no CAD required"
            : object.class === "opening" && object.regionId
              ? `Negative-space target · ${object.regionId}`
              : "CAD not created yet";
        list.append(placeholder);
      }
    };

    let visibleObjectCount = 0;
    for (const object of sceneObjects.filter(
      ({ parentObjectId }) => !parentObjectId,
    )) {
      if (!matchesObjectTree(object)) {
        continue;
      }
      visibleObjectCount += 1;
      appendObject(object, 0, true);
    }

    if (sceneObjects.length === 0) {
      const empty = document.createElement("p");
      empty.className = "object-list-empty";
      empty.textContent =
        "Survey the scan and add each object before creating new CAD.";
      list.append(empty);
    } else if (visibleObjectCount === 0) {
      const empty = document.createElement("p");
      empty.className = "object-list-empty";
      empty.textContent = "No scene objects match this filter.";
      list.append(empty);
    }
    this.updateMergeButton();
  }

  private renderObjectInspector(snapshot: CadgroundSnapshot): void {
    const object = snapshot.selectedObjectId
      ? this.findCadListObject(snapshot, snapshot.selectedObjectId)
      : undefined;
    const inspector = this.element("#object-inspector");
    inspector.hidden = !object;
    if (!object) {
      this.lastObjectInspectorState = "";
      return;
    }

    const isSceneObject = "componentIds" in object;
    const owner = isSceneObject
      ? object.parentObjectId
        ? snapshot.objects.find(
            ({ id }) => id === object.parentObjectId,
          )
        : undefined
      : snapshot.objects.find(({ componentIds }) =>
          componentIds.includes(object.id),
        );
    const isMergedObject =
      isSceneObject && (object.childObjectIds?.length ?? 0) >= 2;
    const canMoveObject =
      isSceneObject &&
      (isMergedObject || object.componentIds.length > 0);
    const serialized = JSON.stringify({
      id: object.id,
      name: object.name,
      color: object.color,
      visible: object.visible,
      ownerId: owner?.id,
      modelRevision: snapshot.modelRevision,
      source: this.sceneKey(this.sceneSource),
      childObjectIds: isSceneObject
        ? object.childObjectIds
        : undefined,
      componentIds: isSceneObject ? object.componentIds : undefined,
    });
    if (serialized !== this.lastObjectInspectorState) {
      this.lastObjectInspectorState = serialized;
      let summary = object.id;
      const ifc = "ifc" in object ? object.ifc : undefined;
      this.element("#ifc-element-properties").hidden = !ifc;
      if (isSceneObject && object.importedModel) {
        const source = object.importedModel;
        const rotation = source.rotation ?? [0, 0, 0];
        for (const [i, axis] of ["x", "y", "z"].entries()) {
          this.inputValue(`#group-rotate-${axis}`, rotation[i]!);
        }
        const ids = new Set(object.componentIds);
        const bounds = unionGeometryBounds(snapshot.meshes.filter(mesh => ids.has(mesh.id)).map(meshGeometryBounds));
        summary = source.originalName;
        if (bounds) {
          const size = bounds.max.map((max, i) => (max - bounds.min[i]!).toFixed(3));
          summary += ` · Display mesh bounds ${size.join(" × ")} m`;
        }
        if (source.stepSurfaceAreaM2 !== undefined) {
          summary += ` · STEP surface area at scene scale ${source.stepSurfaceAreaM2.toPrecision(6)} m²`;
        }
        if (source.importWarnings) {
          summary += ` · ${source.importWarnings.join(" ")}`;
        }
      } else if (ifc) {
        summary = `${ifc.type} · ${ifc.globalId} · #${ifc.expressId}`;
        this.setText("#ifc-property-values", JSON.stringify(ifc.properties, null, 2));
      } else if (isMergedObject) {
        summary += ` · ${object.childObjectIds?.length ?? 0} child objects.`;
      } else if (owner) {
        summary += ` · owned by ${owner.name} (${owner.id}).`;
      } else if (isSceneObject) {
        summary += ` · scene object · ${object.componentIds.length} components.`;
      } else {
        summary += " · CAD component.";
      }
      this.setText("#object-inspector-summary", summary);
      this.element<HTMLInputElement>("#object-name").value =
        object.name;
      this.element<HTMLInputElement>("#object-color").value =
        object.color;
      this.element<HTMLInputElement>("#object-visible").checked =
        object.visible;
    }

    this.element("#group-inspector-actions").hidden = !canMoveObject;
    this.element("#imported-rotation").hidden = !(isSceneObject && object.importedModel);
    this.setText(
      "#object-move-label",
      isMergedObject ? "Move assembly by (meters)" : "Move object by (meters)",
    );
    this.setText("#move-group", isMergedObject ? "Move assembly" : "Move object");
    this.element<HTMLButtonElement>("#unmerge-group").hidden = !isMergedObject;
  }

  private findCadListObject(
    snapshot: CadgroundSnapshot,
    id: string,
  ): SceneListEntry | undefined {
    return (
      snapshot.objects.find((object) => object.id === id) ??
      snapshot.shapes.find((shape) => shape.id === id) ??
      snapshot.surfaces.find((surface) => surface.id === id) ??
      snapshot.meshes.find((mesh) => mesh.id === id)
    );
  }

  private updateMergeButton(): void {
    const button =
      this.element<HTMLButtonElement>("#merge-objects");
    button.disabled = this.mergeSelection.size < 2;
    button.textContent =
      this.mergeSelection.size > 0
        ? `Merge selected (${this.mergeSelection.size})`
        : "Merge selected";
  }

  private saveSelectedObjectAppearance(): void {
    const snapshot = this.engine.snapshot();
    const selectedId = snapshot.selectedObjectId;
    if (!selectedId) {
      return;
    }
    try {
      const patch = {
        name: this.element<HTMLInputElement>("#object-name").value,
        color: this.element<HTMLInputElement>("#object-color").value,
        visible:
          this.element<HTMLInputElement>("#object-visible").checked,
      };
      if (snapshot.objects.some(({ id }) => id === selectedId)) {
        this.engine.updateObject(selectedId, patch);
      } else {
        this.engine.updateComponent(selectedId, patch);
      }
      this.showNotice("Appearance updated.");
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not update the object.",
        true,
      );
    }
  }

  private moveSelectedGroup(): void {
    const snapshot = this.engine.snapshot();
    const selectedId = snapshot.selectedObjectId;
    const selected = snapshot.objects.find(({ id }) => id === selectedId);
    if (
      !selected ||
      ((selected.childObjectIds?.length ?? 0) < 2 &&
        selected.componentIds.length === 0)
    ) {
      return;
    }
    try {
      const translation: Vec3 = [
        this.numberValue("#group-move-x"),
        this.numberValue("#group-move-y"),
        this.numberValue("#group-move-z"),
      ];
      const rotation = selected.importedModel
        ? ["x", "y", "z"].map(axis => this.numberValue(`#group-rotate-${axis}`)) as Vec3 : undefined;
      this.engine.moveObject(selected.id, translation, rotation);
      this.inputValue("#group-move-x", 0);
      this.inputValue("#group-move-y", 0);
      this.inputValue("#group-move-z", 0);
      this.showNotice(
        `${selected.name} placement updated.`,
      );
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not move the object.",
        true,
      );
    }
  }

  private renderShapeInspector(shape?: ShapeState): void {
    const inspector = this.element("#shape-inspector");
    inspector.hidden = !shape;
    if (!shape) {
      this.lastInspectorState = "";
      return;
    }

    const serialized = JSON.stringify(shape);
    if (serialized === this.lastInspectorState) {
      return;
    }
    this.lastInspectorState = serialized;

    this.inputValue("#shape-x", shape.position[0]);
    this.inputValue("#shape-y", shape.position[1]);
    this.inputValue("#shape-z", shape.position[2]);
    this.inputValue("#slice-z", shape.cut?.z ?? shape.position[2]);
    this.element<HTMLSelectElement>("#slice-side").value =
      shape.cut?.keep ?? "above";

    const parameters = this.element("#shape-parameters");
    if (shape.kind === "sphere") {
      const { radius } = shape.parameters as { radius: number };
      parameters.innerHTML = `
        <label class="single-field">Radius
          <input id="shape-radius" type="number" min="0.01" step="0.1" value="${radius}" />
        </label>
      `;
    } else if (shape.kind === "box") {
      const { size } = shape.parameters as { size: Vec3 };
      const rotation = shape.rotation ?? [0, 0, 0];
      parameters.innerHTML = `
        <div class="control-label">Dimensions</div>
        <div class="three-fields">
          <label>Width<input id="shape-width" type="number" min="0.01" step="0.1" value="${size[0]}" /></label>
          <label>Depth<input id="shape-depth" type="number" min="0.01" step="0.1" value="${size[1]}" /></label>
          <label>Height<input id="shape-height" type="number" min="0.01" step="0.1" value="${size[2]}" /></label>
        </div>
        <div class="control-label">Orientation · XYZ degrees</div>
        <div class="three-fields">
          <label>RX<input id="shape-rx" type="number" step="1" value="${rotation[0]}" /></label>
          <label>RY<input id="shape-ry" type="number" step="1" value="${rotation[1]}" /></label>
          <label>RZ<input id="shape-rz" type="number" step="1" value="${rotation[2]}" /></label>
        </div>
      `;
    } else {
      const { radius, height } = shape.parameters as {
        radius: number;
        height: number;
      };
      parameters.innerHTML = `
        <div class="two-fields">
          <label>Radius<input id="shape-radius" type="number" min="0.01" step="0.1" value="${radius}" /></label>
          <label>Height<input id="shape-height" type="number" min="0.01" step="0.1" value="${height}" /></label>
        </div>
      `;
    }
  }

  private renderSurfaceInspector(surface?: SurfaceState): void {
    const inspector = this.element("#surface-inspector");
    inspector.hidden = !surface;
    if (!surface) {
      this.lastSurfaceInspectorState = "";
      return;
    }

    const serialized = JSON.stringify(surface);
    if (serialized === this.lastSurfaceInspectorState) {
      return;
    }
    this.lastSurfaceInspectorState = serialized;

    this.inputValue("#surface-x", surface.frame.origin[0]);
    this.inputValue("#surface-y", surface.frame.origin[1]);
    this.inputValue("#surface-z", surface.frame.origin[2]);
    this.inputValue("#surface-rx", surface.frame.rotation[0]);
    this.inputValue("#surface-ry", surface.frame.rotation[1]);
    this.inputValue("#surface-rz", surface.frame.rotation[2]);
    this.inputValue("#surface-u-min", surface.domain.u[0]);
    this.inputValue("#surface-u-max", surface.domain.u[1]);
    this.inputValue("#surface-v-min", surface.domain.v[0]);
    this.inputValue("#surface-v-max", surface.domain.v[1]);
    const hasBoundaryLoops = surface.boundary !== undefined;
    for (const selector of [
      "#surface-u-min",
      "#surface-u-max",
      "#surface-v-min",
      "#surface-v-max",
    ]) {
      this.element<HTMLInputElement>(selector).disabled = hasBoundaryLoops;
    }
    this.element<HTMLButtonElement>("#trim-surface").disabled =
      hasBoundaryLoops;

    const parameters = this.element("#surface-parameters");
    if (surface.kind === "plane") {
      parameters.replaceChildren();
    } else if (surface.kind === "bspline") {
      const grid = (surface.parameters as BsplineSurfaceParameters)
        .controlPoints;
      parameters.innerHTML = `
        <p class="small text-body-secondary mb-0">
          Editable B-spline control grid: ${grid.length} × ${grid[0]!.length}
        </p>
      `;
    } else {
      const { radius } = surface.parameters as { radius: number };
      parameters.innerHTML = `
        <label class="single-field">Radius
          <input id="surface-radius" type="number" min="0.01" step="0.1" value="${radius}" />
        </label>
      `;
    }

    this.setText(
      "#surface-domain-note",
      surface.kind === "plane"
        ? surface.boundary
          ? `Plane: ${surface.boundary.outer.length}-vertex outer boundary with ${surface.boundary.holes.length} opening loop(s). Use the AI surface tools to revise its loops.`
          : "Plane: U and V are meters."
        : surface.kind === "cylinder"
          ? "Cylinder: U is radians; V is axial meters."
          : surface.kind === "sphere"
            ? "Sphere: U is longitude and V is latitude, in radians."
            : "B-spline: U and V are normalized bounded parameters.",
    );
  }

  private renderMeshInspector(mesh?: MeshState): void {
    const serialized = JSON.stringify(
      mesh
        ? {
            id: mesh.id,
            name: mesh.name,
            vertexCount: mesh.vertices.length,
            faceCount: mesh.faces.length,
            reference: mesh.reference,
            reconstruction: mesh.reconstruction,
          }
        : null,
    );
    if (serialized === this.lastMeshInspectorState) {
      return;
    }
    this.lastMeshInspectorState = serialized;
    const save = this.element<HTMLButtonElement>("#save-mesh");
    const remove = this.element<HTMLButtonElement>("#delete-mesh");
    const vertices =
      this.element<HTMLTextAreaElement>("#mesh-vertices");
    const faces = this.element<HTMLTextAreaElement>("#mesh-faces");
    const integrity = this.element("#mesh-reconstruction-summary");
    save.textContent = mesh ? "Update mesh" : "Add mesh";
    remove.disabled = !mesh;
    if (mesh) {
      const topologyManaged =
        mesh.vertices.length > 20_000 || mesh.faces.length > 20_000;
      save.disabled = topologyManaged;
      vertices.disabled = topologyManaged;
      faces.disabled = topologyManaged;
      this.element<HTMLInputElement>("#mesh-name").value = mesh.name;
      vertices.value = topologyManaged
        ? ""
        : JSON.stringify(mesh.vertices);
      vertices.placeholder = topologyManaged
        ? "Large topology is managed internally."
        : "";
      faces.value = topologyManaged ? "" : JSON.stringify(mesh.faces);
      faces.placeholder = topologyManaged
        ? "Large topology is managed internally."
        : "";
      this.setText(
        "#mesh-summary",
        `${mesh.id} · ${mesh.vertices.length} vertices · ${mesh.faces.length} faces` +
          (mesh.reference ? " · reference only" : "") +
          (topologyManaged ? " · topology editor disabled" : ""),
      );
      const reconstruction = mesh.reconstruction;
      const support = reconstruction?.support;
      integrity.hidden = !reconstruction;
      integrity.classList.toggle(
        "is-passing",
        support?.accepted === true && !mesh.reference,
      );
      integrity.classList.toggle(
        "is-failing",
        support?.accepted === false || mesh.reference === true,
      );
      integrity.textContent = reconstruction
        ? `${reconstruction.method} · ${reconstruction.scope}${
            reconstruction.scopeFraction === undefined
              ? ""
              : ` · ${Math.round(reconstruction.scopeFraction * 100)}% of scene points`
          }${
            support
              ? ` · support ${Math.round(support.supportedFaceFraction * 100)}% · escaped ${Math.round(support.escapedVertexFraction * 100)}% · components ${support.retainedComponentCount}/${support.componentCount} · confidence ${Math.round(support.confidence * 100)}%${support.reasons.length > 0 ? ` · ${support.reasons.join(" ")}` : ""}`
              : ""
          }`
        : "";
    } else {
      save.disabled = false;
      vertices.disabled = false;
      faces.disabled = false;
      vertices.placeholder = "";
      faces.placeholder = "";
      integrity.hidden = true;
      integrity.textContent = "";
      this.setText("#mesh-summary", "Ready to add a polygon mesh.");
    }
  }

  private changeLayer(patch: Partial<SceneVisibilityState>): void {
    this.beforeHeatmap = undefined;
    this.beforeIsolation = undefined;
    const fit = this.viewer.heatmap;
    if (fit?.active && (fit.onModel ? patch.cad === false : patch.pointCloud === false)) {
      patch.residualHeatmap = false;
    }
    this.engine.setVisibility(patch);
  }

  private renderLayers(snapshot: CadgroundSnapshot): void {
    const { pointCloud: pointsVisible, sourceMesh: sourceMeshVisible, cad: cadVisible } = snapshot.visibility;
    const fit = this.viewer.heatmap;
    const mesh = this.element<HTMLInputElement>("#view-mesh");
    mesh.disabled = !this.viewer.hasSourceMesh();
    mesh.checked = !mesh.disabled && sourceMeshVisible === true;
    this.element("#scan-mesh-hint").hidden = !mesh.disabled;
    const points = this.element<HTMLInputElement>("#view-points");
    points.disabled = this.viewer.getPointCloudPointCount() === 0;
    points.checked = !points.disabled && pointsVisible;
    this.element("#scan-points-hint").hidden = !points.disabled;
    this.element<HTMLButtonElement>("#view-scan").disabled = points.disabled && mesh.disabled;
    this.renderLayerButton("#view-scan", points.checked || mesh.checked);
    if (points.checked || mesh.checked) {
      this.lastScanLayers = { pointCloud: points.checked, sourceMesh: mesh.checked };
    }
    this.renderLayerButton(
      "#view-cad",
      cadVisible,
    );
    this.renderLayerButton(
      "#toggle-residuals",
      fit?.active === true,
    );
  }

  private syncHeatmap(snapshot: CadgroundSnapshot): void {
    const { residualHeatmap, pointCloud, cad } = snapshot.visibility;
    const panel = this.element("#heatmap-panel");
    const fit = this.viewer.heatmap;
    const drone = snapshot.drones?.find(item => item.id === snapshot.selectedDroneId);
    this.element("#heatmap-focus-label").hidden = !drone?.focus;
    const saved = snapshot.fitEvaluation;
    const newEvaluation = saved && saved.evaluatedAt !== this.savedHeatmapKey;
    this.savedHeatmapKey = saved?.evaluatedAt ?? "";
    if (!fit && !panel.hidden && !this.heatmapError) {
      this.heatmapError = "Model, scan or focus changed. Recalculate to see current distances.";
      this.renderHeatmap();
      if (residualHeatmap) {
        queueMicrotask(() => {
          if (!this.viewer.heatmap) {
            this.engine.setVisibility({ residualHeatmap: false });
          }
        });
      }
      return;
    }
    if (!residualHeatmap) {
      if (fit?.active) {
        panel.hidden = true;
        fit.active = false;
        this.viewer.updateHeatmapDisplay();
        // Picture overrides temporarily change visibility and restore it in finally.
        if (!this.suppressSessionPublish) {
          this.beforeHeatmap = undefined;
          if (!fit.analysis) {
            this.viewer.resetHeatmap("Heatmap cancelled.");
            this.showNotice("Heatmap cancelled.");
          }
        }
      }
      return;
    }
    if (!fit || fit.error || fit.analysis?.result.sampling.cadPoints === 0 ||
        (newEvaluation && saved.evaluatedAt !== fit.analysis?.result.evaluatedAt)) {
      this.openHeatmap(saved?.focus, { ...saved?.options, showHeatmap: true });
      return;
    }
    if (!fit.active && !this.suppressSessionPublish) {
      this.showHeatmap(fit.focus, fit.tolerance.value);
      return;
    }
    if (!fit.active || (fit.onModel ? !cad : !pointCloud)) {
      fit.active = true;
      if (pointCloud !== cad) {
        fit.onModel = cad;
      }
      panel.hidden = false;
      this.element<HTMLInputElement>("#heatmap-model").checked = fit.onModel;
      this.viewer.updateHeatmapDisplay();
    }
  }

  private renderHeatmap(): void {
    const panel = this.element("#heatmap-panel");
    if (panel.hidden) {
      return;
    }
    const fit = this.viewer.heatmap;
    if (fit?.error && !this.heatmapError) {
      this.heatmapError = fit.error;
      this.engine.setVisibility({ residualHeatmap: false });
    }
    renderHeatmapPanel(panel, fit, this.heatmapError);
    this.element<HTMLInputElement>("#heatmap-outliers").disabled = !fit?.active;
    this.renderLayerButton("#toggle-residuals", fit?.active === true);
    this.element<HTMLInputElement>("#heatmap-model").disabled = !fit?.analysis || !fit.active;
  }

  private closeHeatmap(): void {
    this.element("#heatmap-panel").hidden = true;
    const fit = this.viewer.heatmap;
    if (fit?.active && fit.analysis && fit.completed < fit.total) {
      this.showNotice("Heatmap colouring cancelled.");
    }
    this.engine.setVisibility({ ...this.beforeHeatmap, residualHeatmap: false });
    this.beforeHeatmap = undefined;
    this.beforeIsolation = undefined;
  }

  private openHeatmap(focus?: FitFocusScope, options?: FitEvaluationOptions): void {
    const cached = this.viewer.heatmap;
    const input = this.element<HTMLInputElement>("#heatmap-mm");
    const currentOptions = options ?? { tolerance: input.checkValidity() ? input.valueAsNumber / 1000 : DEFAULT_TOLERANCE };
    if (cached?.analysis?.result.sampling.cadPoints && !cached.error && !options && JSON.stringify(cached.focus) === JSON.stringify(focus)) {
      this.showHeatmap(focus, currentOptions.tolerance ?? DEFAULT_TOLERANCE);
      return;
    }
    void this.runFit(currentOptions, focus, "toolbar").catch(error => {
      if (this.element("#heatmap-panel").hidden || this.viewer.heatmap?.active) {
        return;
      }
      this.heatmapError = error.message;
      this.engine.setVisibility({ residualHeatmap: false });
      this.renderHeatmap();
      this.renderLayers(this.engine.snapshot());
    });
  }

  private showHeatmap(focus: FitFocusScope | undefined, tolerance: number): void {
    this.heatmapError = undefined;
    this.beforeIsolation = undefined;
    this.element("#heatmap-panel").hidden = false;
    this.element<HTMLInputElement>("#heatmap-focus").checked = Boolean(focus);
    this.element("#heatmap-focus-label").hidden = !this.engine.getDrone().focus;
    this.element<HTMLInputElement>("#heatmap-outliers").checked = false;
    this.inputValue("#heatmap-mm", tolerance * 1000);
    const snapshot = this.engine.snapshot();
    const region = snapshot.regions.find(region => region.id === focus?.regionId);
    const objects = focus?.objectIds?.map(id => snapshot.objects.find(object => object.id === id)?.name ?? id);
    this.setText("#heatmap-scope", focus
      ? `Focus · ${region?.name ?? focus.regionId ?? "custom bounds"} · ${objects?.join(", ") || "all intersecting components"}`
      : "Whole scene · all eligible points and components");
    const fit = this.viewer.heatmap!;
    fit.tolerance.value = tolerance;
    fit.active = true;
    fit.onModel = snapshot.visibility.residualHeatmap && !snapshot.visibility.pointCloud && snapshot.visibility.cad;
    this.element<HTMLInputElement>("#heatmap-model").checked = fit.onModel;
    fit.outsideOnly.value = false;
    if (!snapshot.visibility.residualHeatmap) {
      this.beforeHeatmap ??= snapshot.visibility;
      this.engine.setVisibility({ residualHeatmap: true, pointCloud: true, sourceMesh: false, cad: false });
    }
    this.viewer.updateHeatmapDisplay();
    this.renderLayers(this.engine.snapshot());
  }

  private renderLayerButton(selector: string, visible: boolean): void {
    const button = this.element<HTMLButtonElement>(selector);
    button.setAttribute("aria-pressed", String(visible));
    button.classList.toggle("is-active", visible);
  }

  private renderFitSummary(result?: FitEvaluationResult): void {
    const summary = this.element("#fit-summary");
    summary.classList.toggle("is-passing", result?.accepted === true);
    summary.classList.toggle("is-failing", result?.accepted === false);
    if (!result) {
      summary.textContent =
        "Add model geometry, then evaluate the fit.";
      return;
    }
    const fine = result.scales?.find(({ label }) => label === "fine");
    const target = result.scales?.find(({ label }) => label === "target");
    const coarse = result.scales?.find(({ label }) => label === "coarse");
    const cloudSpatial = result.spatial?.cloudToCad;
    const cadSpatial = result.spatial?.cadToCloud;
    summary.textContent =
      `${result.focus ? "Focused " : ""}${result.accepted ? "Pass" : "Partial"} · ` +
      `${((target?.cloudToCad.coverage ?? result.cloudToCad.coverage) * 100).toFixed(1)}% cloud and ` +
      `${((target?.cadToCloud.coverage ?? result.cadToCloud.coverage) * 100).toFixed(1)}% model within ${millimetres(result.tolerance)} mm` +
      (cloudSpatial && cadSpatial
        ? ` · spatial ${(cloudSpatial.coverage * 100).toFixed(1)}% cloud / ${(cadSpatial.coverage * 100).toFixed(1)}% model`
        : "") +
      (fine && coarse
        ? ` · fine ${(fine.cloudToCad.coverage * 100).toFixed(1)}% @ ${millimetres(fine.tolerance)} mm · coarse ${(coarse.cloudToCad.coverage * 100).toFixed(1)}% @ ${millimetres(coarse.tolerance)} mm`
        : "") +
      (result.sampling.excludedCloudPoints > 0
        ? ` · excluded ${result.sampling.excludedCloudPoints.toLocaleString()} points (${(result.sampling.excludedFraction * 100).toFixed(1)}%)`
        : "") +
      (!result.accepted && result.reasons[0]
        ? ` · ${result.reasons[0]}`
        : "");
  }

  private saveMeshFromEditor(): void {
    let createdMeshId: string | undefined;
    try {
      const vertices = this.parseVec3Array(
        this.element<HTMLTextAreaElement>("#mesh-vertices").value,
        "vertices",
      );
      const faces = this.parseFaces(
        this.element<HTMLTextAreaElement>("#mesh-faces").value,
      );
      const name =
        this.element<HTMLInputElement>("#mesh-name").value.trim() ||
        undefined;
      let mesh: MeshState;
      if (this.selectedMeshId) {
        mesh = this.engine.updateMesh(this.selectedMeshId, {
          name,
          vertices,
          faces,
        });
      } else {
        const sceneObject = this.requireSelectedSceneObject([
          "composed",
        ]);
        mesh = this.engine.addMesh(vertices, faces, name);
        createdMeshId = mesh.id;
        this.attachComponentToObject(sceneObject, mesh.id);
        this.closeSceneObjectEditor();
      }
      this.selectMesh(mesh.id);
      this.showNotice(
        `${mesh.id} saved with ${mesh.faces.length} faces.`,
      );
    } catch (error) {
      if (createdMeshId) {
        this.engine.deleteMesh(createdMeshId);
      }
      this.showNotice(
        error instanceof Error ? error.message : "Could not save the mesh.",
        true,
      );
    }
  }

  private parseVec3Array(value: string, label: string): Vec3[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`Mesh ${label} must be valid JSON.`);
    }
    if (
      !Array.isArray(parsed) ||
      !parsed.every(
        (candidate) =>
          Array.isArray(candidate) &&
          candidate.length === 3 &&
          candidate.every(
            (coordinate) =>
              typeof coordinate === "number" &&
              Number.isFinite(coordinate),
          ),
      )
    ) {
      throw new Error(
        `Mesh ${label} must be an array of finite [x, y, z] values.`,
      );
    }
    return parsed as Vec3[];
  }

  private parseFaces(value: string): number[][] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error("Mesh faces must be valid JSON.");
    }
    if (
      !Array.isArray(parsed) ||
      !parsed.every(
        (candidate) =>
          Array.isArray(candidate) &&
          candidate.length >= 3 &&
          candidate.every(
            (index) =>
              typeof index === "number" && Number.isInteger(index),
          ),
      )
    ) {
      throw new Error(
        "Mesh faces must be arrays of at least three integer indices.",
      );
    }
    return parsed as number[][];
  }

  private updateSelectedShape(): void {
    if (!this.selectedShapeId) {
      return;
    }

    const snapshot = this.engine.snapshot();
    const shape = snapshot.shapes.find(
      (candidate) => candidate.id === this.selectedShapeId,
    );
    if (!shape) {
      return;
    }

    let parameters: ShapeParameters;
    if (shape.kind === "sphere") {
      parameters = { radius: this.numberValue("#shape-radius") };
    } else if (shape.kind === "box") {
      parameters = {
        size: [
          this.numberValue("#shape-width"),
          this.numberValue("#shape-depth"),
          this.numberValue("#shape-height"),
        ],
      };
    } else {
      parameters = {
        radius: this.numberValue("#shape-radius"),
        height: this.numberValue("#shape-height"),
      };
    }

    try {
      this.engine.updateShape(shape.id, {
        position: [
          this.numberValue("#shape-x"),
          this.numberValue("#shape-y"),
          this.numberValue("#shape-z"),
        ],
        rotation:
          shape.kind === "box"
            ? [
                this.numberValue("#shape-rx"),
                this.numberValue("#shape-ry"),
                this.numberValue("#shape-rz"),
              ]
            : undefined,
        parameters,
      });
      this.showNotice("Shape updated.");
    } catch (error) {
      this.showNotice(
        error instanceof Error ? error.message : "Could not update the shape.",
        true,
      );
    }
  }

  private updateSelectedSurface(): void {
    if (!this.selectedSurfaceId) {
      return;
    }
    const surface = this.engine.snapshot().surfaces.find(
      (candidate) => candidate.id === this.selectedSurfaceId,
    );
    if (!surface) {
      return;
    }

    const parameters: SurfaceParameters =
      surface.kind === "plane"
        ? {}
        : surface.kind === "bspline"
          ? structuredClone(surface.parameters)
          : { radius: this.numberValue("#surface-radius") };
    try {
      this.engine.updateSurface(surface.id, {
        frame: {
          origin: [
            this.numberValue("#surface-x"),
            this.numberValue("#surface-y"),
            this.numberValue("#surface-z"),
          ],
          rotation: [
            this.numberValue("#surface-rx"),
            this.numberValue("#surface-ry"),
            this.numberValue("#surface-rz"),
          ],
        },
        parameters,
      });
      this.showNotice("Surface updated.");
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not update the surface.",
        true,
      );
    }
  }

  private trimSelectedSurface(): void {
    if (!this.selectedSurfaceId) {
      return;
    }
    const domain: SurfaceDomain = {
      u: [
        this.numberValue("#surface-u-min"),
        this.numberValue("#surface-u-max"),
      ],
      v: [
        this.numberValue("#surface-v-min"),
        this.numberValue("#surface-v-max"),
      ],
    };
    try {
      this.engine.trimSurface(this.selectedSurfaceId, domain);
      this.showNotice("Surface domain applied.");
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not trim the surface.",
        true,
      );
    }
  }

  private selectShape(id?: string): void {
    this.engine.selectObject(id);
  }

  private selectSurface(id?: string): void {
    this.engine.selectObject(id);
  }

  private selectMesh(id?: string): void {
    this.engine.selectObject(id);
  }

  private selectRegion(id?: string): void {
    this.engine.selectObject(id);
  }

  private async loadBuiltInScene(
    example: DemoSceneDefinition,
  ): Promise<LoadedPointCloud> {
    if (!example.url) {
      throw new Error(`${example.title} has no loadable scene asset.`);
    }
    const cloud = await loadSceneAssetUrl(
      appAssetUrl(example.url),
      example.name,
      example.transform,
    );
    if (!example.previewSourceUrl || !cloud.sourceMesh) {
      return cloud;
    }
    const points = await loadSceneAssetUrl(
      appAssetUrl(example.previewSourceUrl),
      `${example.title} point cloud`,
    );
    cloud.geometry.dispose();
    return {
      ...cloud,
      geometry: points.geometry,
    };
  }

  private async requestProgressiveConversion(
    path: string,
  ): Promise<PointCloudConversionCatalogEntry> {
    const response = await fetch(this.hubUrl(path), { method: "POST" });
    const body = (await response.json()) as {
      ok?: boolean;
      conversion?: PointCloudConversionCatalogEntry;
      error?: string;
    };
    if (response.status === 404) {
      throw new Error(
        "The running CADground hub is older than this web UI. Restart CADground and try again.",
      );
    }
    if (!response.ok || !body.ok || !body.conversion) {
      throw new Error(
        body.error ?? "Could not prepare the full-detail point cloud.",
      );
    }
    if (
      body.conversion.status !== "ready" ||
      body.conversion.preview?.format !== "COPC" ||
      !body.conversion.previewUrl
    ) {
      throw new Error("The server did not return a loadable COPC scene asset.");
    }
    return body.conversion;
  }

  private ensureBuiltInCopc(
    example: DemoSceneDefinition,
  ): Promise<PointCloudConversionCatalogEntry> {
    return this.requestProgressiveConversion(
      `/builtin-scenes/${encodeURIComponent(example.id)}/ensure-copc`,
    );
  }

  private ensureUploadedCopc(
    upload: PointCloudConversionCatalogEntry,
  ): Promise<PointCloudConversionCatalogEntry> {
    return this.requestProgressiveConversion(
      `/conversions/${encodeURIComponent(upload.id)}/ensure-copc`,
    );
  }

  private async loadBuiltInExample(
    example: DemoSceneDefinition,
    publish = true,
    sceneSnapshot?: CadgroundSnapshot,
  ): Promise<void> {
    if (!example.progressivePointCloud) {
      this.setLoadedCloud(
        await this.loadBuiltInScene(example),
        { kind: "builtin", id: example.id },
        publish,
        sceneSnapshot,
      );
      return;
    }
    this.showNotice(
      `Preparing all ${example.progressivePointCloud.sourcePointCount.toLocaleString()} source points for ${example.title}…`,
      false,
      0,
    );
    let entry: PointCloudConversionCatalogEntry;
    try {
      entry = await this.ensureBuiltInCopc(example);
    } catch (error) {
      if (!example.url) {
        throw error;
      }
      const message =
        `${example.title} full-detail preparation failed; ` +
        `CADground is loading its legacy preview. ${
          error instanceof Error ? error.message : "Unknown conversion error."
        }`;
      console.error(message, error);
      this.setLoadedCloud(
        await this.loadBuiltInScene(example),
        { kind: "builtin", id: example.id },
        publish,
        sceneSnapshot,
      );
      this.showNotice(message, true, 15_000);
      return;
    }
    let sourceMesh: LoadedPointCloud | undefined;
    if (
      example.previewSourceUrl &&
      example.url?.toLowerCase().endsWith(".glb")
    ) {
      sourceMesh = await loadSceneAssetUrl(
        appAssetUrl(example.url),
        example.name,
        example.transform,
      );
      if (!sourceMesh.sourceMesh) {
        throw new Error(`${example.title} has no loadable source mesh.`);
      }
    }
    await this.loadCopcEntry(
      entry,
      { kind: "builtin", id: example.id },
      publish,
      sceneSnapshot,
      example.name,
      sourceMesh,
    );
  }

  private async loadExample(value: string): Promise<void> {
    if (value.startsWith("model:")) {
      const url = new URL(this.hubUrl("/project-scene"));
      url.searchParams.set("scene", value);
      const response = await fetch(url);
      const body = await response.json() as { document?: BrowserSceneDocument; error?: string };
      if (!response.ok || !body.document) throw new Error(body.error ?? "Could not open the model scene.");
      this.showModelDocument(body.document);
      this.notifySessionChange();
      return;
    }
    if (value.startsWith("upload:")) {
      await this.loadUserUpload(value.slice("upload:".length));
      return;
    }
    if (value === "demo") {
      this.showDemoCloud();
      return;
    }

    const example = demoSceneById(value);
    if (!example || (!example.url && !example.progressivePointCloud)) {
      throw new Error(`CADground does not have a scene named ${value}.`);
    }
    this.showNotice(`Loading ${example.name}…`, false, 0);
    try {
      await this.loadBuiltInExample(example);
    } catch (error) {
      this.showNotice(
        error instanceof Error ? error.message : "Could not load the point cloud.",
        true,
      );
      throw error;
    }
  }

  async openInitialScene(value: string): Promise<void> {
    this.sceneSourceLoading = true;
    this.renderSceneSourceSelect();
    try {
      await this.loadExample(value);
      if (this.sceneSource.kind === "builtin") {
        this.initialBuiltinScene = {
          value: sceneUrlValue(this.sceneSource),
          name: this.pointCloud.name,
        };
      }
    } finally {
      this.sceneSourceLoading = false;
      this.renderSceneSourceSelect();
    }
  }

  private setNavigationMode(mode: OverviewNavigationMode): void {
    this.viewer.setNavigationMode(mode);
    this.renderState(this.engine.snapshot());
  }

  private overviewNavigationHelp(): string {
    return this.viewer.getNavigationMode() === "walk"
      ? "left-drag to look · WASD fly · Space up · Ctrl down · wheel to zoom"
      : "drag to orbit · wheel to zoom";
  }

  private async refreshUserUploads(): Promise<void> {
    const response = await fetch(this.hubUrl("/conversions"));
    const body = (await response.json()) as {
      ok?: boolean;
      conversions?: PointCloudConversionCatalogEntry[];
      savedScenes?: { value: string; name: string }[];
      error?: string;
    };
    if (!response.ok || !body.ok || !Array.isArray(body.conversions)) {
      throw new Error(
        body.error ?? "Could not load the user point-cloud catalog.",
      );
    }
    this.savedSceneSources.clear();
    for (const scene of body.savedScenes ?? []) {
      this.savedSceneSources.set(scene.value, scene.name);
    }
    this.userUploads.clear();
    for (const upload of body.conversions) {
      if (upload.status === "ready" && upload.preview && upload.previewUrl) {
        this.userUploads.set(upload.id, upload);
      }
    }
    this.renderSceneSourceSelect();
  }

  private renderSceneSourceSelect(): void {
    const select = this.element<HTMLSelectElement>("#scene-select");
    const choices = new Map(this.savedSceneSources);
    if (this.initialBuiltinScene) {
      choices.set(this.initialBuiltinScene.value, this.initialBuiltinScene.name);
    }
    for (const upload of this.userUploads.values()) {
      choices.set(`upload:${upload.id}`, upload.projectDemo?.name ?? upload.source.name);
    }
    const active = sceneUrlValue(this.sceneSource);
    if (!choices.has(active)) {
      choices.set(active, this.pointCloud.name);
    }
    select.replaceChildren(...[...choices].map(([value, name]) => new Option(name, value)));
    select.value = active;
    select.disabled = this.sceneSourceLoading || this.pointCloudUploadRunning;
    this.element<HTMLButtonElement>("#cloud-file-button").disabled = select.disabled;
    this.element<HTMLInputElement>("#cloud-file").disabled = select.disabled;
    select.setAttribute("aria-busy", String(this.sceneSourceLoading));
  }

  private async selectProjectScene(value: string): Promise<void> {
    if (this.sceneSourceLoading || this.pointCloudUploadRunning || value === sceneUrlValue(this.sceneSource)) {
      this.renderSceneSourceSelect();
      return;
    }
    this.sceneSourceLoading = true;
    this.renderSceneSourceSelect();
    try {
      await this.loadExample(value);
    } catch (error) {
      console.error("Could not switch the project scene.", error);
      this.showNotice(error instanceof Error ? error.message : "Could not open this scene.", true);
    } finally {
      this.sceneSourceLoading = false;
      this.renderSceneSourceSelect();
    }
  }

  private async loadUserUpload(id: string): Promise<void> {
    try {
      let upload = this.userUploads.get(id);
      if (!upload) {
        await this.refreshUserUploads();
        upload = this.userUploads.get(id);
      }
      if (!upload?.preview || !upload.previewUrl) {
        throw new Error("This uploaded point cloud has no loadable scene asset.");
      }
      this.showNotice(`Loading ${upload.source.name}…`, false, 0);
      await this.loadUserUploadEntry(upload);
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not load the uploaded point cloud.",
        true,
        10_000,
      );
      throw error;
    }
  }

  private async loadUserUploadEntry(
    upload: PointCloudConversionCatalogEntry,
    publish = true,
    sceneSnapshot?: CadgroundSnapshot,
  ): Promise<void> {
    if (upload.projectDemo) {
      const demo = upload.projectDemo;
      if (upload.preview?.format === "COPC") {
        const mesh = demo.meshUrl
          ? await loadSceneAssetUrl(this.hubUrl(demo.meshUrl), demo.name, demo.transform)
          : undefined;
        await this.loadCopcEntry(upload, {
          kind: "shared-file", id: upload.id, name: demo.name,
        }, publish, sceneSnapshot, demo.name, mesh);
        return;
      }
      const points = await loadSceneAssetUrl(
        this.hubUrl(demo.pointCloudUrl),
        demo.name,
      );
      let cloud = points;
      if (demo.meshUrl) {
        const mesh = await loadSceneAssetUrl(
          this.hubUrl(demo.meshUrl), demo.name, demo.transform,
        );
        mesh.geometry.dispose();
        cloud = { ...mesh, geometry: points.geometry };
      }
      this.setLoadedCloud(cloud, {
        kind: "shared-file", id: upload.id, name: demo.name,
      }, publish, sceneSnapshot);
      if (upload.warnings.length > 0) {
        this.showNotice(upload.warnings.join(" "), true, 0);
      }
      return;
    }
    let resolvedUpload = upload;
    let upgradeError: unknown;
    if (
      ["LAS", "LAZ"].includes(upload.source.format) &&
      upload.preview?.format !== "COPC"
    ) {
      this.showNotice(
        `Building the full ${upload.source.format} point hierarchy for ${upload.source.name}…`,
        false,
        0,
      );
      try {
        resolvedUpload = await this.ensureUploadedCopc(upload);
        this.userUploads.set(upload.id, resolvedUpload);
      } catch (error) {
        upgradeError = error;
        console.error(
          `Could not upgrade ${upload.source.name} to full-detail COPC.`,
          error,
        );
      }
    }
    if (!resolvedUpload.preview || !resolvedUpload.previewUrl) {
      throw new Error("This uploaded point cloud has no loadable scene asset.");
    }
    if (resolvedUpload.preview.format === "COPC") {
      await this.loadCopcEntry(
        resolvedUpload,
        {
          kind: "shared-file",
          id: resolvedUpload.id,
          name: resolvedUpload.preview.name,
        },
        publish,
        sceneSnapshot,
        resolvedUpload.source.name,
      );
      return;
    }
    this.setLoadedCloud(
      await loadSceneAssetUrl(
        this.hubUrl(resolvedUpload.previewUrl),
        resolvedUpload.preview.sampled
          ? `${resolvedUpload.source.name} · sampled ${resolvedUpload.source.format} preview`
          : resolvedUpload.source.name,
      ),
      {
        kind: "shared-file",
        id: resolvedUpload.id,
        name: resolvedUpload.preview.name,
      },
      publish,
      sceneSnapshot,
    );
    if (upgradeError) {
      this.showNotice(
        `${upload.source.name} full-detail preparation failed; ` +
          `CADground loaded its legacy preview. ${
            upgradeError instanceof Error
              ? upgradeError.message
              : "Unknown conversion error."
          }`,
        true,
        15_000,
      );
    }
  }

  private stopCopcStream(): void {
    this.copcStreamGeneration += 1;
    this.copcStream?.dispose();
    this.copcStream = undefined;
    this.copcStreamState = undefined;
    this.viewer.setPointCloudViewDetailHandler();
    this.element<HTMLElement>("#point-count").removeAttribute("title");
  }

  private progressivePointCloudSummary(
    name: string,
    pointCount: number,
    bounds: Box3,
  ): PointCloudSummary {
    const center = bounds.getCenter(new Vector3());
    const size = bounds.getSize(new Vector3());
    return {
      name,
      pointCount,
      topology: { kind: "points", faceCount: 0 },
      volume: {
        kind: "obb",
        center: center.toArray() as Vec3,
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents: [
          Math.max(size.x / 2, 1e-6),
          Math.max(size.y / 2, 1e-6),
          Math.max(size.z / 2, 1e-6),
        ],
      },
      centroid: center.toArray() as Vec3,
    };
  }

  private renderCopcStatus(state: CopcStreamState): void {
    const refining = state.refining ? " · refining…" : "";
    const label = this.element<HTMLElement>("#point-count");
    label.textContent =
      `${state.sourcePointCount.toLocaleString()} source · ` +
        `${state.residentPointCount.toLocaleString()} resident · ` +
        `${state.visiblePointCount.toLocaleString()} visible${refining}`;
    label.title =
      `${state.loadedNodeCount.toLocaleString()} of ` +
      `${state.totalNodeCount.toLocaleString()} COPC nodes resident · ` +
      `${state.rangeRequestCount.toLocaleString()} HTTP range requests · ` +
      `${formatByteCount(state.fetchedBytes)} transferred` +
      (state.lastError ? ` · error: ${state.lastError}` : "");
  }

  private snapshotPointCount(
    snapshot: CadgroundSnapshot | SharedSceneState | undefined,
  ): number | undefined {
    if (!snapshot || !("pointCloud" in snapshot)) {
      return undefined;
    }
    return snapshot.pointCloud.pointCount;
  }

  private migrateLegacyPointEvidence(
    snapshot: CadgroundSnapshot,
    previousPointCount: number | undefined,
    pointCount: number,
  ): { snapshot: CadgroundSnapshot; invalidatedEvidenceCount: number } {
    if (
      previousPointCount === undefined ||
      previousPointCount === pointCount
    ) {
      return { snapshot, invalidatedEvidenceCount: 0 };
    }
    const migrated = structuredClone(snapshot);
    let invalidatedEvidenceCount = 0;
    for (const region of migrated.regions) {
      if (regionElements(region.membership).some(item => item.kind === "point-mask" || item.kind === "face-mask") &&
          (region.membership?.kind === "selection" || migrated.objects.some(object => object.sourceRegionIds?.includes(region.id)))) {
        throw new Error(`The source point index changed. Exact selection ${region.id} cannot be reused; reopen its original source or explicitly remove the selection first.`);
      }
      if (region.membership?.kind === "point-mask") {
        region.membership = { kind: "volume" };
        invalidatedEvidenceCount += 1;
      }
    }
    for (const shape of migrated.shapes) {
      if (shape.construction) {
        delete shape.construction;
        invalidatedEvidenceCount += 1;
      }
    }
    for (const surface of migrated.surfaces) {
      if (surface.construction) {
        delete surface.construction;
        invalidatedEvidenceCount += 1;
      }
      if (surface.reconstruction?.sourcePointIds.length) {
        delete surface.reconstruction;
        invalidatedEvidenceCount += 1;
      }
    }
    for (const mesh of migrated.meshes) {
      if (mesh.reconstruction?.sourcePointIds) {
        delete mesh.reconstruction.sourcePointIds;
        invalidatedEvidenceCount += 1;
      }
    }
    for (const object of migrated.objects) {
      if (object.surfaceExtraction) {
        delete object.surfaceExtraction;
        invalidatedEvidenceCount += 1;
      }
      if (object.reconstructionEvidence?.measurement) {
        delete object.reconstructionEvidence;
        invalidatedEvidenceCount += 1;
      }
    }
    if (migrated.fitEvaluation) {
      delete migrated.fitEvaluation;
      invalidatedEvidenceCount += 1;
    }
    return { snapshot: migrated, invalidatedEvidenceCount };
  }

  private async loadCopcEntry(
    upload: PointCloudConversionCatalogEntry,
    source: BrowserSceneSource,
    publish: boolean,
    sceneSnapshot?: CadgroundSnapshot,
    displayName = upload.source.name,
    sourceMeshCloud?: LoadedPointCloud,
  ): Promise<void> {
    const preview = upload.preview;
    if (!preview || preview.format !== "COPC" || !upload.previewUrl) {
      throw new Error("This upload does not have a COPC scene asset.");
    }
    const sourceChanged =
      this.sceneKey(source) !== this.sceneKey(this.sceneSource);
    const sourceKey = this.sceneKey(source);
    const currentPointCount =
      !sourceChanged && this.pointCloud
        ? this.pointCloud.pointCount
        : undefined;
    if (sourceChanged && this.boundingBoxDraft) {
      this.cancelBoundingBoxDraft(false);
    }
    if (this.regionBrushDraft) {
      this.cancelRegionBrushDraft(false);
    }
    if (this.pointCloud && sourceChanged) {
      this.rememberActiveScene();
    }

    this.stopCopcStream();
    const generation = this.copcStreamGeneration;
    const stream = await CopcPointCloudStream.create({
      url: this.hubUrl(upload.previewUrl),
      coordinateTransform: preview.coordinateTransform,
      onBatch: (batch) => {
        if (generation !== this.copcStreamGeneration) {
          batch.geometry.dispose();
          return;
        }
        this.viewer.addProgressivePointCloudBatch(batch);
      },
      onEvict: (key) => {
        if (generation !== this.copcStreamGeneration) {
          return;
        }
        this.viewer.removeProgressivePointCloudBatch(key);
      },
      onVisibility: (keys) => {
        if (generation !== this.copcStreamGeneration) {
          return;
        }
        this.viewer.setProgressivePointCloudVisibleKeys(keys);
      },
      onState: (state) => {
        if (generation !== this.copcStreamGeneration) {
          return;
        }
        this.copcStreamState = state;
        if (this.sceneKey(this.sceneSource) === this.sceneKey(source)) {
          this.renderCopcStatus(state);
        }
        if (state.lastError) {
          this.showNotice(state.lastError, true, 10_000);
        }
      },
    });
    if (generation !== this.copcStreamGeneration) {
      stream.dispose();
      return;
    }
    this.copcStream = stream;

    const previousSuppression = this.suppressSessionPublish;
    this.suppressSessionPublish = true;
    try {
      const bounds = stream.sourceBounds();
      const pointCloud = this.progressivePointCloudSummary(
        displayName,
        stream.snapshot().sourcePointCount,
        bounds,
      );
      const storedSnapshot = sourceChanged
        ? this.sceneModels.get(sourceKey)
        : undefined;
      const snapshotToRestore =
        sceneSnapshot ??
        storedSnapshot ??
        (sourceChanged
          ? structuredClone(this.emptySceneSnapshot)
          : this.engine.snapshot());
      const previousPointCount =
        this.snapshotPointCount(
          sceneSnapshot as SharedSceneState | undefined,
        ) ??
        this.scenePointCounts.get(sourceKey) ??
        currentPointCount;
      const migration = this.migrateLegacyPointEvidence(
        snapshotToRestore,
        previousPointCount,
        pointCloud.pointCount,
      );
      const restoredSnapshot = migration.snapshot;
      this.validatePointEvidenceSources(
        restoredSnapshot,
        source,
        pointCloud.pointCount,
      );
      if (previousPointCount !== pointCloud.pointCount) {
        this.scenePointAssets.delete(sourceKey);
      }
      this.pointCloud = pointCloud;
      this.viewer.setSourceMesh(sourceMeshCloud?.sourceMesh);
      sourceMeshCloud?.geometry.dispose();
      this.viewer.beginProgressivePointCloud(
        pointCloud.pointCount,
        bounds,
        restoredSnapshot,
      );
      this.setText("#cloud-name", displayName);
      this.renderCopcStatus(stream.snapshot());
      this.setRegionInputVolumeDefaults(pointCloud.volume);
      this.sceneSource = structuredClone(source);
      this.renderSceneSourceSelect();
      this.updateSceneUrl(source);
      this.engine.restore(restoredSnapshot, null);
      if (
        sourceMeshCloud?.sourceMesh &&
        sourceChanged &&
        !sceneSnapshot &&
        !storedSnapshot
      ) {
        this.engine.setVisibility({
          sourceMesh: true,
          pointCloud: true,
          cad: false,
          residualHeatmap: false,
        });
      } else if (!sourceMeshCloud?.sourceMesh) {
        this.engine.setVisibility({ sourceMesh: false });
      }
      this.rememberActiveScene();
      await stream.loadInitialDetail();
      if (generation !== this.copcStreamGeneration) {
        return;
      }
      this.viewer.setPointCloudViewDetailHandler((request, signal) =>
        stream.refine(request, signal),
      );
      requestAnimationFrame(() => this.viewer.fitScene());
      if (migration.invalidatedEvidenceCount > 0) {
        const message =
          `${displayName} loaded with all source points. ` +
          `${migration.invalidatedEvidenceCount.toLocaleString()} legacy point-index evidence record(s) were detached because the full cloud has a different point index; CAD geometry was preserved.`;
        console.warn(message);
        this.showNotice(message, false, 15_000);
      } else {
        this.showNotice(`${displayName} loaded; view detail is progressive.`);
      }
    } finally {
      this.suppressSessionPublish = previousSuppression;
    }
    if (publish) {
      this.notifySessionChange();
    }
    const preparation = this.prepareServerScenePointAsset(
      source,
      this.pointCloud.pointCount,
    );
    void preparation.catch((error: unknown) => {
      console.error(
        `Could not prepare server-side scene geometry for ${this.sceneKey(source)}.`,
        error,
      );
      if (this.sceneKey(this.sceneSource) === this.sceneKey(source)) {
        this.showNotice(
          error instanceof Error
            ? error.message
            : "Could not prepare server-side scene geometry.",
          true,
          10_000,
        );
      }
    });
  }

  private requestPointCloudConversion(
    file: File,
    onProgress?: (progress: PointCloudUploadProgress) => void,
  ): Promise<{ id: string }> {
    return new Promise((resolveUpload, rejectUpload) => {
      const request = new XMLHttpRequest();
      request.open("POST", this.hubUrl("/conversions"));
      request.setRequestHeader(
        "X-CADground-Filename",
        encodeURIComponent(file.name),
      );
      request.upload.addEventListener("progress", (event) => {
        const totalBytes = event.lengthComputable ? event.total : file.size;
        const percent =
          totalBytes > 0
            ? Math.min(100, Math.round(event.loaded / totalBytes * 100))
            : undefined;
        onProgress?.({
          phase: "uploading",
          message:
            percent === undefined
              ? `Uploading ${file.name}…`
              : `Uploading ${file.name} · ${percent}%`,
          loadedBytes: event.loaded,
          totalBytes,
          percent,
        });
      });
      request.upload.addEventListener("load", () => {
        onProgress?.({
          phase: "processing",
          message: "Upload complete · preparing the scene asset…",
          loadedBytes: file.size,
          totalBytes: file.size,
          percent: 100,
        });
      });
      request.addEventListener("load", () => {
        let body: { ok?: boolean; id?: string; error?: string };
        try {
          body = JSON.parse(request.responseText) as typeof body;
        } catch (error) {
          rejectUpload(
            new Error("The conversion server returned an invalid response.", {
              cause: error,
            }),
          );
          return;
        }
        if (
          request.status < 200 ||
          request.status >= 300 ||
          !body.ok ||
          !body.id
        ) {
          rejectUpload(
            new Error(
              body.error ??
                `Point-cloud conversion failed (${request.status}).`,
            ),
          );
          return;
        }
        resolveUpload({ id: body.id });
      });
      request.addEventListener("error", () => {
        rejectUpload(new Error("The point-cloud upload connection failed."));
      });
      request.addEventListener("abort", () => {
        rejectUpload(new Error("The point-cloud upload was cancelled."));
      });
      request.send(file);
    });
  }

  private async chooseCloudFile(): Promise<void> {
    try {
      const policy = await loadUploadPolicy(this.hubUrl("/upload-policy"));
      const input = this.element<HTMLInputElement>("#cloud-file");
      applyUploadAccept(input, policy.sceneExtensions);
      input.click();
    } catch (error) {
      this.showNotice(error instanceof Error ? error.message : "Could not check upload formats.", true);
    }
  }

  async uploadPointCloud(
    file: File,
    onProgress?: (progress: PointCloudUploadProgress) => void,
  ): Promise<PointCloudUploadResult> {
    if (this.pointCloudUploadRunning || this.sceneSourceLoading) {
      throw new Error("Another scene is already being uploaded or loaded.");
    }
    if (file.size < 1) {
      throw new Error("The point-cloud file is empty.");
    }
    if (file.size > MAX_POINT_CLOUD_UPLOAD_BYTES) {
      throw new Error("Point-cloud uploads cannot exceed 1 GiB.");
    }
    const input = this.element<HTMLInputElement>("#cloud-file");
    const button = this.element<HTMLButtonElement>("#cloud-file-button");
    const buttonLabel = this.element<HTMLElement>("#cloud-file-button span");
    this.pointCloudUploadRunning = true;
    this.renderSceneSourceSelect();
    input.disabled = true;
    button.disabled = true;
    button.classList.add("is-busy");
    buttonLabel.textContent = "Preserving & converting…";
    this.uploadProgress.start(file);
    const reportProgress = (progress: PointCloudUploadProgress): void => {
      this.uploadProgress.update(progress);
      if (progress.phase === "uploading") {
        buttonLabel.textContent =
          progress.percent === undefined
            ? "Uploading…"
            : `Uploading ${progress.percent}%`;
      } else if (progress.phase === "processing") {
        buttonLabel.textContent = "Preparing scene…";
      } else {
        buttonLabel.textContent = "Loading scene…";
      }
      onProgress?.(progress);
    };
    try {
      reportProgress({
        phase: "uploading",
        message: `Uploading ${file.name} · 0%`,
        loadedBytes: 0,
        totalBytes: file.size,
        percent: 0,
      });
      const policy = await loadUploadPolicy(this.hubUrl("/upload-policy"));
      const rejection = uploadRejection(policy, file.name, "scene");
      if (rejection) throw new Error(rejection);
      const uploaded = await this.requestPointCloudConversion(
        file,
        reportProgress,
      );
      await this.refreshUserUploads();
      const upload = this.userUploads.get(uploaded.id);
      if (!upload?.preview || !upload.previewUrl) {
        throw new Error(
          "The source was preserved, but the server did not create a displayable scene asset.",
        );
      }
      reportProgress({
        phase: "loading",
        message: "Scene asset ready · loading…",
        loadedBytes: file.size,
        totalBytes: file.size,
        percent: 100,
      });
      const modelScene = this.sceneSource.kind === "model" ? this.engine.snapshot() : undefined;
      if (modelScene) {
        modelScene.visibility = { ...modelScene.visibility, pointCloud: true, sourceMesh: upload.preview.format === "GLB" };
      }
      await this.loadUserUploadEntry(upload, true, modelScene);
      this.uploadProgress.complete();
      const sourcePointCount =
        upload.preview.sourcePointCount ?? upload.preview.pointCount;
      this.showNotice(
        upload.preview.format === "COPC"
          ? `${sourcePointCount.toLocaleString()} source points are available progressively; the original file is preserved.`
          : upload.preview.sampled
            ? `${upload.preview.pointCount.toLocaleString()}-point preview loaded; all ${sourcePointCount.toLocaleString()} source points remain preserved in this workspace's project data.`
            : `${file.name} loaded; source preserved in this workspace's project data.`,
        false,
        8_000,
      );
      return {
        id: upload.id,
        name: upload.source.name,
        pointCount: this.pointCloud.pointCount,
        sourcePointCount: upload.preview.sourcePointCount,
        sampled: upload.preview.sampled,
      };
    } catch (error) {
      this.uploadProgress.fail(error instanceof Error ? error.message : "Could not read this file.");
      this.showNotice(
        error instanceof Error ? error.message : "Could not read this file.",
        true,
        10_000,
      );
      throw error;
    } finally {
      this.pointCloudUploadRunning = false;
      this.renderSceneSourceSelect();
      input.disabled = false;
      button.disabled = false;
      input.value = "";
      button.classList.remove("is-busy");
      buttonLabel.textContent = "Open / convert…";
    }
  }

  private showDemoCloud(
    publish = true,
    sceneSnapshot?: CadgroundSnapshot,
    updateUrl = true,
  ): void {
    this.stopCopcStream();
    this.hidePointPick();
    const source: BrowserSceneSource = { kind: "builtin", id: "demo" };
    const sourceChanged =
      this.sceneKey(source) !== this.sceneKey(this.sceneSource);
    if (sourceChanged && this.boundingBoxDraft) {
      this.cancelBoundingBoxDraft(false);
    }
    if (this.regionBrushDraft) {
      this.cancelRegionBrushDraft(false);
    }
    if (this.pointCloud && sourceChanged) {
      this.rememberActiveScene();
    }
    const previousSuppression = this.suppressSessionPublish;
    this.suppressSessionPublish = true;
    try {
      const geometry = createDemoPointCloud();
      const pointCloud = summarizePointCloud(
        geometry,
        "Demo sphere + pedestal",
      );
      const snapshotToRestore =
        sceneSnapshot ??
        (sourceChanged
          ? this.sceneModels.get(this.sceneKey(source)) ??
            structuredClone(this.emptySceneSnapshot)
          : this.engine.snapshot());
      this.validatePointEvidenceSources(
        snapshotToRestore,
        source,
        pointCloud.pointCount,
        geometry,
      );
      this.pointCloud = pointCloud;
      this.viewer.setSourceMesh();
      this.viewer.setPointCloud(geometry, snapshotToRestore);
      this.setText("#cloud-name", "Demo sphere + pedestal");
      this.setText(
        "#point-count",
        `${this.pointCloud.pointCount.toLocaleString()} points`,
      );
      this.setRegionInputVolumeDefaults(this.pointCloud.volume);
      this.sceneSource = source;
      this.renderSceneSourceSelect();
      if (updateUrl) {
        this.updateSceneUrl(source);
      }
      this.engine.restore(snapshotToRestore, geometry);
      this.engine.setVisibility({ sourceMesh: false });
      this.rememberActiveScene();
      requestAnimationFrame(() => this.viewer.fitScene());
      this.showNotice("Demo point cloud ready.");
    } finally {
      this.suppressSessionPublish = previousSuppression;
    }
    if (publish) {
      this.notifySessionChange();
    }
  }

  private showModelDocument(document: BrowserSceneDocument): void {
    this.stopCopcStream();
    this.hidePointPick();
    if (this.boundingBoxDraft) this.cancelBoundingBoxDraft(false);
    if (this.regionBrushDraft) this.cancelRegionBrushDraft(false);
    this.rememberActiveScene();
    const previousSuppression = this.suppressSessionPublish;
    this.suppressSessionPublish = true;
    try {
      this.viewer.clearPointCloud();
      this.viewer.setSourceMesh();
      this.pointCloud = structuredClone(document.scene.pointCloud);
      this.sceneSource = structuredClone(document.source);
      this.engine.restore(document.scene, null);
      this.setText("#cloud-name", this.pointCloud.name);
      this.setText("#point-count", "3D model · no scan loaded");
      this.element("#point-count").removeAttribute("title");
      this.setRegionInputVolumeDefaults(this.pointCloud.volume);
      this.renderSceneSourceSelect();
      this.updateSceneUrl(this.sceneSource);
      this.rememberActiveScene();
      requestAnimationFrame(() => this.viewer.fitScene());
      this.showNotice(`${this.pointCloud.name} loaded.`);
    } finally {
      this.suppressSessionPublish = previousSuppression;
    }
  }

  private setLoadedCloud(
    cloud: LoadedPointCloud,
    source: BrowserSceneSource,
    publish = true,
    sceneSnapshot?: CadgroundSnapshot,
  ): void {
    this.stopCopcStream();
    this.hidePointPick();
    const sourceChanged =
      this.sceneKey(source) !== this.sceneKey(this.sceneSource);
    if (sourceChanged && this.boundingBoxDraft) {
      this.cancelBoundingBoxDraft(false);
    }
    if (this.regionBrushDraft) {
      this.cancelRegionBrushDraft(false);
    }
    if (this.pointCloud && sourceChanged) {
      this.rememberActiveScene();
    }
    const previousSuppression = this.suppressSessionPublish;
    this.suppressSessionPublish = true;
    try {
      const pointCloud = summarizePointCloud(cloud.geometry, cloud.name);
      const storedSnapshot = sourceChanged
        ? this.sceneModels.get(this.sceneKey(source))
        : undefined;
      const snapshotToRestore =
        sceneSnapshot ??
        storedSnapshot ??
        (sourceChanged
          ? structuredClone(this.emptySceneSnapshot)
          : this.engine.snapshot());
      this.validatePointEvidenceSources(
        snapshotToRestore,
        source,
        pointCloud.pointCount,
        cloud.geometry,
      );
      this.pointCloud = pointCloud;
      this.viewer.clearPointCloud();
      this.viewer.setSourceMesh(cloud.sourceMesh, snapshotToRestore);
      this.viewer.setPointCloud(cloud.geometry, snapshotToRestore);
      this.setText("#cloud-name", cloud.name);
      const faceCount = this.pointCloud.topology?.faceCount ?? 0;
      const sourceMeshFaceCount =
        cloud.sourceMeshStatistics?.faceCount ?? faceCount;
      this.setText(
        "#point-count",
        cloud.sourceMesh
          ? `${this.pointCloud.pointCount.toLocaleString()} points · ${sourceMeshFaceCount.toLocaleString()} mesh faces`
          : `${this.pointCloud.pointCount.toLocaleString()} points`,
      );
      this.setRegionInputVolumeDefaults(this.pointCloud.volume);
      this.sceneSource = structuredClone(source);
      this.renderSceneSourceSelect();
      this.updateSceneUrl(source);
      this.engine.restore(snapshotToRestore, cloud.geometry);
      if (cloud.sourceMesh && sourceChanged && !sceneSnapshot && !storedSnapshot) {
        this.engine.setVisibility({
          sourceMesh: true,
          pointCloud: true,
          cad: false,
          residualHeatmap: false,
        });
      } else if (!cloud.sourceMesh) {
        this.engine.setVisibility({ sourceMesh: false });
      }
      this.rememberActiveScene();
      requestAnimationFrame(() => this.viewer.fitScene());
      this.showNotice(`${cloud.name} loaded.`);
    } finally {
      this.suppressSessionPublish = previousSuppression;
    }
    if (publish) {
      this.notifySessionChange();
    }
    if (source.kind === "shared-file") {
      const preparation = this.prepareServerScenePointAsset(
        source,
        this.pointCloud.pointCount,
      );
      void preparation.catch((error: unknown) => {
        console.error(
          `Could not prepare server-side scene geometry for ${this.sceneKey(source)}.`,
          error,
        );
        if (this.sceneKey(this.sceneSource) === this.sceneKey(source)) {
          this.showNotice(
            error instanceof Error
              ? error.message
              : "Could not prepare server-side scene geometry.",
            true,
            10_000,
          );
        }
      });
    }
  }

  getBrowserSceneDocument(
    snapshot = this.engine.snapshot(),
  ): BrowserSceneDocument {
    return {
      source: structuredClone(this.sceneSource),
      scene: this.getSharedSceneState(snapshot),
    };
  }

  async applyBrowserSceneDocument(
    document: BrowserSceneDocument,
  ): Promise<void> {
    let publishUpgradedPointCloud = false;
    this.suppressSessionPublish = true;
    try {
      if (
        JSON.stringify(document.source) !==
        JSON.stringify(this.sceneSource)
      ) {
        if (
          document.source.kind === "builtin" &&
          document.source.id === "demo"
        ) {
          this.showDemoCloud(false, document.scene);
        } else if (document.source.kind === "builtin") {
          const example = demoSceneById(document.source.id);
          if (!example || (!example.url && !example.progressivePointCloud)) {
            throw new Error(
              `Built-in scene ${document.source.id} has no loadable asset.`,
            );
          }
          await this.loadBuiltInExample(
            example,
            false,
            document.scene,
          );
        } else if (document.source.kind === "model") {
          this.showModelDocument(document);
        } else if (document.source.kind === "shared-file") {
          let upload = this.userUploads.get(document.source.id);
          if (!upload) {
            await this.refreshUserUploads();
            upload = this.userUploads.get(document.source.id);
          }
          if (upload?.preview && upload.previewUrl) {
            await this.loadUserUploadEntry(upload, false, document.scene);
          } else {
            const sourceUrl =
              this.hubUrl(
                `/clouds/${encodeURIComponent(document.source.id)}` +
                  `/${encodeURIComponent(document.source.name)}`,
              );
            this.setLoadedCloud(
              await loadSceneAssetUrl(sourceUrl, document.source.name),
              document.source,
              false,
              document.scene,
            );
          }
        } else {
          throw new Error(
            "This page cannot load the shared point cloud.",
          );
        }
      } else {
        const migration = this.migrateLegacyPointEvidence(
          document.scene,
          document.scene.pointCloud.pointCount,
          this.pointCloud.pointCount,
        );
        this.validatePointEvidenceSources(
          migration.snapshot,
          document.source,
          this.pointCloud.pointCount,
        );
        this.engine.restore(migration.snapshot);
        this.rememberActiveScene();
        if (migration.invalidatedEvidenceCount > 0) {
          const message =
            `${this.pointCloud.name} loaded with all source points. ` +
            `${migration.invalidatedEvidenceCount.toLocaleString()} legacy point-index evidence record(s) were detached because the full cloud has a different point index; CAD geometry was preserved.`;
          console.warn(message);
          this.showNotice(message, false, 15_000);
        }
      }
      publishUpgradedPointCloud =
        document.scene.pointCloud.pointCount !== this.pointCloud.pointCount;
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not apply the shared scene.",
        true,
      );
      throw error;
    } finally {
      this.suppressSessionPublish = false;
    }
    if (publishUpgradedPointCloud) {
      this.notifySessionChange();
    }
  }

  setSessionChangeListener(
    listener: (document: BrowserSceneDocument) => void,
  ): void {
    this.sessionChangeListener = listener;
  }

  setPictureListener(listener: (picture: CameraCapture) => void): void {
    this.pictureListener = listener;
  }

  getSharedSceneState(
    snapshot = this.engine.snapshot(),
  ): SharedSceneState {
    const sourceGeometry = this.viewer.sourceGeometrySummary();
    return {
      ...snapshot,
      coordinates: structuredClone(COORDINATES),
      pointCloud: {
        ...structuredClone(this.pointCloud),
        sourceKey: this.sceneKey(this.sceneSource),
        topology: { kind: sourceGeometry.faceCount ? "triangle-mesh" : "points", faceCount: sourceGeometry.faceCount, topologyKey: sourceGeometry.topologyKey },
        sourceTransform: sourceGeometry.sourceTransform,
      },
    };
  }

  private async uploadPointGeometry(
    scope: "scenes" | "pictures",
    id: string,
    bytes: Uint8Array,
    pointCount: number,
  ): Promise<PointGeometryAsset> {
    const response = await fetch(
      this.hubUrl(
        `/geometry/${scope}/${encodeURIComponent(id)}`,
      ),
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-CADground-Point-Count": String(pointCount),
        },
        body: bytes.buffer as ArrayBuffer,
      },
    );
    const result = (await response.json()) as {
      ok: boolean;
      asset?: PointGeometryAsset;
      error?: string;
    };
    if (!response.ok || !result.ok || !result.asset) {
      throw new Error(
        result.error ?? "Could not store point geometry.",
      );
    }
    return result.asset;
  }

  private async ensureScenePointAsset(): Promise<PointGeometryAsset> {
    if (this.sceneSource.kind === "model") {
      throw new Error("This project contains a 3D model. Load a scan to use point-cloud evidence.");
    }
    const key = this.sceneKey(this.sceneSource);
    const existing = this.scenePointAssets.get(key);
    if (existing) {
      return existing;
    }
    if (this.sceneSource.kind === "shared-file" || this.copcStream) {
      const prepared = await this.prepareServerScenePointAsset(
        this.sceneSource,
        this.pointCloud.pointCount,
      );
      if (prepared) {
        return prepared;
      }
    }
    const asset = await this.uploadPointGeometry(
      "scenes",
      key,
      this.viewer.exportScenePointPly(),
      this.pointCloud.pointCount,
    );
    this.scenePointAssets.set(key, asset);
    return asset;
  }

  private prepareServerScenePointAsset(
    source: BrowserSceneSource,
    pointCount: number,
  ): Promise<PointGeometryAsset | undefined> {
    const key = this.sceneKey(source);
    const existing = this.scenePointAssets.get(key);
    if (existing) {
      return Promise.resolve(existing);
    }
    const running = this.scenePointAssetPreparations.get(key);
    if (running) {
      return running;
    }
    const preparation = this.requestServerScenePointAsset(
      source,
      pointCount,
    );
    this.scenePointAssetPreparations.set(key, preparation);
    const clearPreparation = (): void => {
      if (this.scenePointAssetPreparations.get(key) === preparation) {
        this.scenePointAssetPreparations.delete(key);
      }
    };
    void preparation.then(clearPreparation, clearPreparation);
    return preparation;
  }

  private async requestServerScenePointAsset(
    source: BrowserSceneSource,
    pointCount: number,
  ): Promise<PointGeometryAsset | undefined> {
    const response = await fetch(
      this.hubUrl(
        `/geometry/scenes/${source.kind}/${encodeURIComponent(source.id)}`,
      ),
      {
        method: "POST",
        headers: {
          "X-CADground-Point-Count": String(pointCount),
        },
      },
    );
    const result = (await response.json()) as {
      ok: boolean;
      prepared?: boolean;
      asset?: PointGeometryAsset;
      reason?: string;
      error?: string;
    };
    if (!response.ok || !result.ok) {
      throw new Error(
        result.error ?? "Could not prepare server-side scene geometry.",
      );
    }
    if (!result.prepared) {
      console.info(
        `CADground retained browser geometry preparation for ${this.sceneKey(source)}: ${result.reason ?? "the server source is not compatible"}.`,
      );
      return undefined;
    }
    const asset = result.asset;
    if (
      !asset ||
      asset.kind !== "scene-points" ||
      asset.scope !== "complete-active-scene" ||
      asset.coordinateSpace !== "scene" ||
      !["binary-little-endian-ply", "copc"].includes(asset.format) ||
      asset.pointCount !== pointCount ||
      asset.bytes <= 0 ||
      !asset.path ||
      !asset.uri
    ) {
      throw new Error(
        "The server returned incompatible normalized scene geometry.",
      );
    }
    if (
      asset.format === "copc" &&
      (!asset.sourceOrigin ||
        asset.sourceOrigin.length !== 3 ||
        !asset.sourceOrigin.every(Number.isFinite))
    ) {
      throw new Error(
        "The server returned a COPC asset without its scene coordinate origin.",
      );
    }
    this.scenePointAssets.set(this.sceneKey(source), asset);
    return asset;
  }

  async getScenePointAsset(query?: {
    regionId?: string;
    applyExclusions?: boolean;
    volume?: SpatialVolume;
    exclusions?: SpatialVolume[];
    pointIds?: number[];
  }): Promise<PointGeometryAsset> {
    const hasQuery = query !== undefined;
    if (this.copcStream && query && (query.regionId || this.engine.snapshot().regions.some(region => region.mode === "exclude" && region.membership && region.membership.kind !== "volume"))) {
      throw new Error("Exact region/exclusion queries are not supported for progressive COPC; spatial queries remain available.");
    }
    if (query && !this.copcStream) {
      const asset = await this.ensureScenePointAsset();
      return { ...asset, selectedPointIds: this.viewer.querySourcePointIds(query) };
    }
    if (
      hasQuery &&
      this.copcStream
    ) {
      const response = await fetch(
        this.hubUrl(
          `/geometry/queries/${this.sceneSource.kind}/${encodeURIComponent(this.sceneSource.id)}`,
        ),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(query),
        },
      );
      const result = (await response.json()) as {
        ok?: boolean;
        asset?: PointGeometryAsset;
        error?: string;
      };
      if (!response.ok || !result.ok || !result.asset) {
        throw new Error(
          result.error ?? "Could not query the full COPC source.",
        );
      }
      const asset = result.asset;
      if (
        asset.kind !== "scene-points" ||
        asset.scope !== "spatial-query" ||
        asset.coordinateSpace !== "scene" ||
        asset.format !== "binary-little-endian-ply" ||
        !asset.path ||
        !asset.uri ||
        !Number.isInteger(asset.pointCount) ||
        asset.pointCount < 0 ||
        !asset.subsetOf
      ) {
        throw new Error("The server returned an invalid COPC query asset.");
      }
      return asset;
    }
    return this.ensureScenePointAsset();
  }

  private visiblePoissonAssets(
    visibleObjects: CameraCapture["visibleObjects"],
  ): MeshGeometryAsset[] {
    const visibleIds = new Set(
      visibleObjects
        .filter(({ kind }) => kind === "mesh")
        .map(({ id }) => id),
    );
    return this.engine
      .snapshot()
      .meshes.filter(
        (mesh) =>
          visibleIds.has(mesh.id) &&
          mesh.reconstruction?.method === "screened-poisson" &&
          mesh.reconstruction.asset !== undefined,
      )
      .map((mesh) => {
        const asset = mesh.reconstruction!.asset!;
        return {
          id: asset.id,
          meshId: mesh.id,
          method: "screened-poisson",
          ...(asset.path ? { path: asset.path } : {}),
          ...(asset.uri ? { uri: asset.uri } : {}),
          url: asset.url,
          mimeType: "application/json",
          ...(asset.bytes !== undefined
            ? { bytes: asset.bytes }
            : {}),
          vertexCount: asset.vertexCount,
          faceCount: asset.faceCount,
          coordinateSpace: "scene",
        };
      });
  }

  async capturePicture(
    options: CameraPictureOptions & { droneId?: string } = {},
  ): Promise<CameraCapture> {
    const pictureVisibility = resolvePictureVisibility(
      options.view,
      this.viewer.hasSourceMesh(),
      this.sceneSource.kind !== "model",
    );
    const originalVisibility = this.engine.snapshot().visibility;
    const previousSuppression = this.suppressSessionPublish;
    let rendered: RenderedCameraCapture;
    try {
      if (pictureVisibility) {
        this.suppressSessionPublish = true;
        this.engine.setVisibility(pictureVisibility);
      }
      rendered = await this.engine.takePicture(
        {
          width: options.width,
          height: options.height,
          waitForViewDetail: options.waitForViewDetail,
          annotate: options.annotate,
          showRegionBounds: options.showRegionBounds,
        },
        options.droneId,
      );
    } finally {
      try {
        if (pictureVisibility) {
          this.engine.setVisibility(originalVisibility);
        }
      } finally {
        this.suppressSessionPublish = previousSuppression;
      }
    }
    return this.finalizePictureCapture(rendered, "Drone picture captured.");
  }

  getTaskViewpoint(): TaskViewpoint {
    return {
      sceneKey: this.sceneKey(this.sceneSource),
      viewpoint: this.viewer.getUserViewpoint(),
    };
  }

  async getUserViewpoint(
    includePicture: boolean,
    pictureOptions: Pick<
      CameraPictureOptions,
      "width" | "height" | "waitForViewDetail"
    > = {},
    taskViewpoint?: UserViewpoint,
  ): Promise<UserViewpoint> {
    const viewpoint = taskViewpoint
      ? {
          ...structuredClone(taskViewpoint),
          source: "task-start" as const,
          modelRevision: this.engine.snapshot().modelRevision,
        }
      : this.viewer.getUserViewpoint();
    if (!includePicture) {
      return viewpoint;
    }
    const originalVisibility = this.engine.snapshot().visibility;
    const previousSuppression = this.suppressSessionPublish;
    let rendered: RenderedCameraCapture;
    try {
      if (taskViewpoint) {
        this.suppressSessionPublish = true;
        this.engine.setVisibility(viewpoint.visibility);
      }
      rendered = await this.viewer.captureUserViewpointPicture(
        viewpoint,
        pictureOptions,
      );
    } finally {
      try {
        if (taskViewpoint) {
          this.engine.setVisibility(originalVisibility);
        }
      } finally {
        this.suppressSessionPublish = previousSuppression;
      }
    }
    const picture = await this.finalizePictureCapture(
      rendered,
      "User viewport captured.",
    );
    return {
      ...viewpoint,
      modelRevision: picture.modelRevision,
      picture,
    };
  }

  async captureOrthographicPicture(
    options: OrthographicPictureOptions,
  ): Promise<CameraCapture> {
    const pictureVisibility = resolvePictureVisibility(
      options.view,
      this.viewer.hasSourceMesh(),
      this.sceneSource.kind !== "model",
    );
    const originalVisibility = this.engine.snapshot().visibility;
    const previousSuppression = this.suppressSessionPublish;
    let rendered: RenderedCameraCapture;
    try {
      if (pictureVisibility) {
        this.suppressSessionPublish = true;
        this.engine.setVisibility(pictureVisibility);
      }
      rendered = await this.viewer.captureOrthographicPicture(options);
    } finally {
      try {
        if (pictureVisibility) {
          this.engine.setVisibility(originalVisibility);
        }
      } finally {
        this.suppressSessionPublish = previousSuppression;
      }
    }
    return this.finalizePictureCapture(
      rendered,
      "Orthographic picture captured.",
    );
  }

  private async finalizePictureCapture(
    rendered: RenderedCameraCapture,
    notice: string,
  ): Promise<CameraCapture> {
    let geometry: CameraCapture["geometry"] = { sample: [] };
    if (this.sceneSource.kind !== "model") {
      const points = this.viewer.consumePicturePointGeometry(rendered.pictureId);
      const scenePoints = await this.ensureScenePointAsset();
      const visiblePoints = await this.uploadPointGeometry(
        "pictures",
        rendered.pictureId,
        points.bytes,
        points.pointCount,
      );
      geometry = {
        pointSize: points.pointSize,
        sample: points.sample,
        scenePoints,
        visiblePoints: { ...visiblePoints, subsetOf: scenePoints.id },
      };
    }
    const poissonMeshes = this.visiblePoissonAssets(rendered.visibleObjects);
    if (poissonMeshes.length > 0) {
      geometry.poissonMeshes = poissonMeshes;
    }
    const capture: CameraCapture = {
      ...rendered,
      coordinates: structuredClone(COORDINATES),
      scene: {
        source: structuredClone(this.sceneSource),
        pointCloud: {
          name: this.pointCloud.name,
          pointCount: this.pointCloud.pointCount,
        },
      },
      geometry,
    };
    this.addPicture(capture);
    this.pictureListener?.(capture);
    this.showNotice(notice);
    return capture;
  }

  async captureRegistrationSet(
    options: { droneId?: string } = {},
  ): Promise<RegistrationCaptureSet> {
    if (this.sceneSource.kind === "model") {
      throw new Error("Load a point cloud before capturing a registration set.");
    }
    const originalVisibility = this.engine.snapshot().visibility;
    const previousSuppression = this.suppressSessionPublish;
    const views = [
      {
        role: "empty" as const,
        visibility: { sourceMesh: false, pointCloud: false, cad: false },
      },
      {
        role: "cloud-only" as const,
        visibility: { sourceMesh: false, pointCloud: true, cad: false },
      },
      {
        role: "cad-only" as const,
        visibility: { sourceMesh: false, pointCloud: false, cad: true },
      },
      {
        role: "overlay" as const,
        visibility: { sourceMesh: false, pointCloud: true, cad: true },
      },
    ];
    const captures: RegistrationCaptureSet["captures"] = [];
    this.suppressSessionPublish = true;
    try {
      for (const view of views) {
        this.engine.setVisibility({
          ...view.visibility,
          residualHeatmap: false,
        });
        captures.push({
          role: view.role,
          picture: await this.capturePicture({
            droneId: options.droneId,
          }),
        });
      }
    } finally {
      this.engine.setVisibility(originalVisibility);
      this.suppressSessionPublish = previousSuppression;
    }
    this.showNotice("Locked-camera registration set captured.");
    return { captures };
  }

  async evaluateFit(
    options: FitEvaluationOptions = {},
    droneId?: string,
  ): Promise<FitEvaluationResult> {
    const drone = droneId ? this.engine.getDrone(droneId) : undefined;
    return this.runFit(options, drone?.focus ? { droneId: drone.id, ...drone.focus } : undefined, "agent");
  }

  private async runFit(
    options: FitEvaluationOptions,
    focus: FitFocusScope | undefined,
    source: "toolbar" | "inspector" | "agent",
  ): Promise<FitEvaluationResult> {
    const display = options.showHeatmap !== false;
    this.heatmapError = undefined;
    this.element("#heatmap-panel").hidden = !display;
    if (!display) {
      this.engine.setVisibility({ residualHeatmap: false });
    }
    const fit = this.viewer.startFit(options, focus, this.copcStream
      ? signal => this.sampleCopcForFit(options, focus, signal) : undefined, () => this.renderHeatmap(), source !== "agent");
    if (display) {
      this.showHeatmap(focus, options.tolerance ?? DEFAULT_TOLERANCE);
    }
    const { result } = await fit.result;
    if (fit.active && fit.onModel) {
      this.viewer.updateHeatmapDisplay();
    }
    if (result.sampling.cadPoints === 0 && display) {
      this.viewer.resetHeatmap("No model geometry in this scope.");
      this.heatmapError = "No model geometry in this scope. Add a component or change the focus.";
      this.engine.setVisibility({ residualHeatmap: false });
      this.renderHeatmap();
      this.renderLayers(this.engine.snapshot());
    }
    if (source !== "toolbar") {
      this.engine.setFitEvaluation(result);
    }
    return structuredClone(result);
  }

  private async sampleCopcForFit(options: FitEvaluationOptions, focus: FitFocusScope | undefined, signal: AbortSignal): Promise<PointCloudSample> {
    const snapshot = this.engine.snapshot();
    if (snapshot.regions.some(region => region.membership && region.membership.kind !== "volume" && (region.mode === "exclude" || (snapshot.drones ?? []).some(drone => drone.focus?.regionId === region.id)))) {
      throw new Error("Exact selection/exclusion fitting is not supported for progressive COPC.");
    }
    const exclusions = regionVolumeExclusions(snapshot.regions).map(({ volume }) => structuredClone(volume));
    const sampleLimit = options.cloudSampleLimit ?? 30_000;
    const key = JSON.stringify([this.copcStreamGeneration, focus?.volume, snapshot.regions, sampleLimit]);
    if (this.copcFitSample?.key === key) {
      return this.copcFitSample.cloud;
    }
    const sampled = await this.requestCopcSample(
      focus?.volume,
      exclusions,
      sampleLimit,
      Math.max(sampleLimit, 100_000),
      signal,
    );
    if (sampled.points.length === 0) {
      throw new Error(
        focus
          ? "The drone focus contains no active cloud points."
          : "Point exclusions remove the entire cloud; restore at least one region before evaluating fit.",
      );
    }
    const cloud: PointCloudSample = {
      points: sampled.points,
      sourceIndices: sampled.sourcePointIds,
      supportPoints: sampled.supportPoints,
      totalPoints: sampled.sourcePointCount,
      samplingStrategy: "provided",
      activePoints: sampled.eligiblePointCount,
      excludedPoints: sampled.excludedPointCount,
      outsideFocusPoints: focus
        ? sampled.sourcePointCount - sampled.insideScopePointCount
        : undefined,
      exclusionRegions: snapshot.regions
        .filter(({ mode }) => mode === "exclude")
        .map((region) => ({
          id: region.id,
          pointCount: region.sourcePointCount,
          reason: region.reason ?? "No reason recorded",
        })),
    };
    signal.throwIfAborted();
    this.copcFitSample = { key, cloud };
    return cloud;
  }

  private async requestCopcSample(
    volume: SpatialVolume | undefined,
    exclusions: SpatialVolume[],
    sampleLimit: number,
    supportLimit: number,
    signal?: AbortSignal,
  ): Promise<CopcPointSampleResponse> {
    if (!this.copcStream) {
      throw new Error("The active scene is not a progressive COPC source.");
    }
    const response = await fetch(
      this.hubUrl(
        `/geometry/samples/${this.sceneSource.kind}/${encodeURIComponent(this.sceneSource.id)}`,
      ),
      {
        signal,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          volume,
          exclusions,
          sampleLimit,
          supportLimit,
        }),
      },
    );
    const body = (await response.json()) as {
      ok?: boolean;
      sample?: CopcPointSampleResponse;
      error?: string;
    };
    if (!response.ok || !body.ok || !body.sample) {
      throw new Error(body.error ?? "Could not sample the full COPC source.");
    }
    const sampled = body.sample;
    if (
      sampled.sourcePointCount !== this.pointCloud.pointCount ||
      sampled.points.length !== sampled.sourcePointIds.length ||
      ![
        sampled.sourcePointCount,
        sampled.insideScopePointCount,
        sampled.eligiblePointCount,
        sampled.excludedPointCount,
      ].every((count) => Number.isInteger(count) && count >= 0) ||
      sampled.insideScopePointCount !==
        sampled.eligiblePointCount + sampled.excludedPointCount ||
      sampled.insideScopePointCount > sampled.sourcePointCount ||
      sampled.points.length > sampleLimit ||
      sampled.supportPoints.length > supportLimit ||
      sampled.points.length > sampled.eligiblePointCount ||
      sampled.supportPoints.length > sampled.eligiblePointCount ||
      sampled.sourcePointIds.some(
        (pointId) =>
          !Number.isInteger(pointId) ||
          pointId < 0 ||
          pointId >= sampled.sourcePointCount,
      ) ||
      new Set(sampled.sourcePointIds).size !==
        sampled.sourcePointIds.length ||
      !sampled.points.every(
        (point) => point.length === 3 && point.every(Number.isFinite),
      ) ||
      !sampled.supportPoints.every(
        (point) => point.length === 3 && point.every(Number.isFinite),
      )
    ) {
      throw new Error("The server returned an invalid full-source COPC sample.");
    }
    return sampled;
  }

  async addPointRegion(
    volume: SpatialVolume,
    mode: PointRegionMode = "inspect",
    reason?: string,
    name?: string,
    membership?: PointRegionMembership,
  ): Promise<PointRegionState> {
    if (membership && membership.kind !== "volume") {
      this.validatePointRegionMembership(membership);
      const summary = this.viewer.summarizeRegionMembership(membership);
      const region = this.engine.addRegion(summary.volume, summary.sourcePointCount, mode === "exclude" ? 0 : summary.eligiblePointCount, mode, reason, name, membership);
      await this.refreshPointRegionCounts();
      return this.engine.snapshot().regions.find(candidate => candidate.id === region.id)!;
    }
    const exclusions = regionVolumeExclusions(this.engine.snapshot().regions).map(region => region.volume)
      .concat(mode === "exclude" ? [volume] : []);
    const counts = await this.countPointsInVolume(volume, exclusions);
    const region = this.engine.addRegion(volume, counts.sourcePointCount, counts.eligiblePointCount, mode, reason, name, { kind: "volume" });
    await this.refreshPointRegionCounts();
    return this.engine.snapshot().regions.find(candidate => candidate.id === region.id)!;
  }

  private regionCountLabel(region: PointRegionState): string {
    if (!region.membership || region.membership.kind === "volume") return `${region.eligiblePointCount.toLocaleString()} eligible points`;
    const count = regionMembershipCounts(region.membership);
    return `${count.points.toLocaleString()} points · ${count.faces.toLocaleString()} faces · ${count.components} CAD components`;
  }

  private prepareRegionBindings(ids: string[]): Map<string, PointRegionMembership> {
    const memberships = new Map<string, PointRegionMembership>();
    for (const id of ids) {
      const region = this.engine.snapshot().regions.find(region => region.id === id);
      if (!region) throw new Error(`Unknown region ${id}.`);
      const membership = this.viewer.regionOwnershipMembership(region, this.sceneKey(this.sceneSource));
      if (JSON.stringify(membership) !== JSON.stringify(region.membership)) {
        memberships.set(id, membership);
      }
    }
    return memberships;
  }

  createSceneObjectFromRegions(object: SceneObjectState): SceneObjectState {
    const memberships = this.prepareRegionBindings(object.sourceRegionIds ?? []);
    return this.engine.createObject(object, memberships);
  }

  bindObjectRegions(id: string, ids: string[], patch: Partial<Omit<SceneObjectState, "id">> = {}): SceneObjectState {
    const memberships = this.prepareRegionBindings(ids);
    return this.engine.updateObject(id, { ...patch, sourceRegionIds: ids }, memberships);
  }

  async addSelectedRegion(selection: RegionSelection, options: { name?: string; mode?: PointRegionMode; reason?: string }): Promise<PointRegionState> {
    const membership = this.viewer.resolveRegionSelection(selection, this.sceneKey(this.sceneSource));
    const summary = this.viewer.summarizeRegionMembership(membership);
    return this.addPointRegion(summary.volume, options.mode, options.reason, options.name, membership);
  }

  async updateSelectedRegion(id: string, patch: PointRegionPatch, selection?: RegionSelection): Promise<PointRegionState> {
    if (selection) {
      const membership = this.viewer.resolveRegionSelection(selection, this.sceneKey(this.sceneSource));
      const summary = this.viewer.summarizeRegionMembership(membership);
      patch = { ...patch, membership, volume: summary.volume, sourcePointCount: summary.sourcePointCount, eligiblePointCount: summary.eligiblePointCount };
    } else if (patch.volume) {
      const counts = await this.countPointsInVolume(patch.volume, regionVolumeExclusions(this.engine.snapshot().regions).map(region => region.volume));
      patch = { ...patch, membership: { kind: "volume" }, ...counts };
    }
    return this.updatePointRegion(id, patch);
  }

  async updatePointRegion(
    id: string,
    patch: PointRegionPatch,
  ): Promise<PointRegionState> {
    const snapshot = this.engine.snapshot();
    if ((patch.membership || patch.volume) && snapshot.objects.some(object => object.sourceRegionIds?.includes(id))) {
      const current = snapshot.regions.find(region => region.id === id);
      if (!current) {
        throw new Error(`Unknown region ${id}.`);
      }
      const membership = this.viewer.regionOwnershipMembership({ ...current, ...patch }, this.sceneKey(this.sceneSource));
      patch = { ...patch, membership, ...this.viewer.summarizeRegionMembership(membership) };
    }
    const region = this.engine.updateRegion(id, patch);
    await this.refreshPointRegionCounts();
    return this.engine.snapshot().regions.find(
      (candidate) => candidate.id === region.id,
    )!;
  }

  async deletePointRegion(id: string): Promise<void> {
    const wasExcluded = this.engine
      .snapshot()
      .regions.some(
        (candidate) =>
          candidate.id === id && candidate.mode === "exclude",
      );
    this.engine.deleteRegion(id);
    if (wasExcluded) {
      await this.refreshPointRegionCounts();
    }
  }

  private async countPointsInVolume(
    volume: SpatialVolume,
    exclusions: SpatialVolume[],
  ): Promise<{ sourcePointCount: number; eligiblePointCount: number }> {
    if (!this.copcStream) {
      return this.viewer.countPointsInVolume(volume, exclusions);
    }
    const sample = await this.requestCopcSample(
      volume,
      exclusions,
      1,
      1,
    );
    return {
      sourcePointCount: sample.insideScopePointCount,
      eligiblePointCount: sample.eligiblePointCount,
    };
  }

  private async refreshPointRegionCounts(): Promise<void> {
    const snapshot = this.engine.snapshot();
    const exclusions = regionVolumeExclusions(snapshot.regions).map(region => region.volume);
    for (const region of snapshot.regions) {
      const counts = region.membership && region.membership.kind !== "volume"
        ? this.viewer.summarizeRegionMembership(region.membership)
        : await this.countPointsInVolume(region.volume, exclusions);
      this.engine.updateRegionCounts(region.id, counts.sourcePointCount, region.mode === "exclude" ? 0 : counts.eligiblePointCount);
    }
  }

  pickObject(pictureId: string, x: number, y: number): ObjectPickResult {
    const capture = this.currentScenePicture(pictureId);
    const picked = this.viewer.pickObject(capture, x, y);
    if (!picked) {
      throw new Error(
        `No visible scene object was found at pixel (${x}, ${y}).`,
      );
    }
    this.engine.selectObject(picked.objectId);
    return picked;
  }

  pickPoint(
    pictureId: string,
    x: number,
    y: number,
    searchRadius = 0,
  ): ObjectPickResult {
    const capture = this.currentScenePicture(pictureId);
    const picked = this.viewer.pickPicturePoint(
      capture,
      x,
      y,
      searchRadius,
    );
    if (!picked) {
      throw new Error(
        searchRadius > 0
          ? `No visible cloud point was found within ${searchRadius} pixels of (${x}, ${y}).`
          : `No visible cloud point was found at pixel (${x}, ${y}).`,
      );
    }
    return picked;
  }

  pickNearestVisiblePoint(pictureId: string): ObjectPickResult {
    const capture = this.currentScenePicture(pictureId);
    return this.viewer.pickNearestVisiblePoint(capture);
  }

  highlightPoints(highlights: PointHighlightEvent[]): void {
    this.viewer.highlightPoints(highlights);
  }

  private currentScenePicture(pictureId: string): CameraCapture {
    const capture = this.pictures.get(pictureId);
    if (!capture) {
      throw new Error(`Unknown or expired picture: ${pictureId}`);
    }
    if (
      JSON.stringify(capture.scene.source) !==
      JSON.stringify(this.sceneSource)
    ) {
      throw new Error(
        `${pictureId} belongs to a different point-cloud scene.`,
      );
    }
    return capture;
  }

  recordSharedPicture(capture: CameraCapture): void {
    this.addPicture(capture);
  }

  recordReconstructionRun(run: ReconstructionRunState): void {
    this.reconstructionRun = structuredClone(run);
    const active = ["running", "paused", "stopping"].includes(run.status);
    this.element<HTMLButtonElement>("#clear-cad").disabled = active;
    this.element<HTMLButtonElement>("#import-scene").disabled = active;
    const card = this.element("#reconstruction-run");
    card.hidden = false;
    card.dataset.status = run.status;
    card.title = run.artifactDirectory
      ? `Run files: ${run.artifactDirectory}`
      : "";
    this.setText(
      "#reconstruction-status",
      run.status === "running"
        ? "AI reconstruction running"
        : run.status === "paused"
          ? "AI reconstruction paused"
          : run.status === "stopping"
            ? "Stopping AI reconstruction"
            : run.status === "stopped"
              ? "AI reconstruction stopped"
        : run.status === "completed"
          ? "AI reconstruction complete"
          : run.status === "partial"
            ? "AI reconstruction partial"
            : "AI reconstruction failed",
    );
    this.setText("#reconstruction-model", run.model);
    this.setText("#reconstruction-message", run.message);
    this.renderReconstructionMetrics(run);
    const artifactDirectory = this.element<HTMLElement>(
      "#reconstruction-artifact-directory",
    );
    artifactDirectory.hidden = !run.artifactDirectory;
    artifactDirectory.textContent = run.artifactDirectory
      ? `Saved in ${run.artifactDirectory}`
      : "";

    const detail = this.element<HTMLPreElement>("#reconstruction-detail");
    const latestQa = run.qaReports?.at(-1);
    const qaDetail = latestQa
      ? `Independent QA round ${latestQa.round}: ${latestQa.verdict.toUpperCase()}\n${latestQa.summary}${
          latestQa.findings.length > 0
            ? `\n- ${latestQa.findings
                .map(
                  (finding) =>
                    `${finding.category}: ${finding.description}`,
                )
                .join("\n- ")}`
            : ""
        }`
      : undefined;
    const gateDetail =
      run.qualityGate && !run.qualityGate.passed
        ? `Quality gate:\n- ${run.qualityGate.reasons.join("\n- ")}`
        : undefined;
    const reportParts = [qaDetail, gateDetail, run.finalMessage].filter(
      (part): part is string => Boolean(part),
    );
    const detailText =
      run.error ??
      (reportParts.length > 0 ? reportParts.join("\n\n") : undefined);
    detail.hidden = !detailText;
    detail.textContent = detailText ?? "";
  }

  private renderReconstructionMetrics(
    run: ReconstructionRunState,
  ): void {
    const now = Date.now();
    const stages = run.stages ?? [];
    const elapsedMs = Math.max(
      0,
      Date.parse(run.finishedAt ?? new Date(now).toISOString()) -
        Date.parse(run.startedAt),
    );
    const tokens = stages.reduce(
      (total, stage) => ({
        total:
          total.total + (stage.tokenUsage?.totalTokens ?? 0),
        cached:
          total.cached +
          (stage.tokenUsage?.cachedInputTokens ?? 0),
        reported: total.reported || stage.tokenUsage !== undefined,
      }),
      { total: 0, cached: 0, reported: false },
    );
    const tools = stages.reduce(
      (total, stage) => ({
        calls: total.calls + stage.toolUsage.callCount,
        durationMs:
          total.durationMs + stage.toolUsage.durationMs,
      }),
      { calls: 0, durationMs: 0 },
    );
    const current = stages.find(
      (stage) => stage.id === run.currentStageId,
    );
    this.setText(
      "#reconstruction-phase",
      `${current ? this.reconstructionStageLabel(current) : "Run finished"} · QA ${run.completedQaDepth ?? 0}/${run.maxQaDepth ?? 0}`,
    );
    this.setText(
      "#reconstruction-statistics",
      `${this.formatRunDuration(elapsedMs)} total · ${
        tokens.reported
          ? `${tokens.total.toLocaleString()} reported tokens${
              tokens.cached > 0
                ? ` (${tokens.cached.toLocaleString()} cached)`
                : ""
            }`
          : "tokens pending"
      } · ${tools.calls.toLocaleString()} calls / ${this.formatRunDuration(
        tools.durationMs,
      )} summed tool time`,
    );

    const list = this.element("#reconstruction-stage-list");
    const rows = stages.map((stage) => {
      const row = document.createElement("div");
      row.className = "reconstruction-stage-row";
      const label = document.createElement("strong");
      label.textContent = this.reconstructionStageLabel(stage);
      const stageDuration =
        stage.durationMs ??
        Math.max(0, now - Date.parse(stage.startedAt));
      const usage = stage.tokenUsage;
      const detail = document.createElement("span");
      detail.textContent =
        `${stage.status} · ${this.formatRunDuration(stageDuration)} · ` +
        `${usage ? `${usage.totalTokens.toLocaleString()} tokens` : "tokens pending"} · ` +
        `${stage.toolUsage.callCount.toLocaleString()} calls`;
      const byTool = Object.entries(stage.toolUsage.byTool)
        .sort(
          ([, left], [, right]) =>
            right.durationMs - left.durationMs,
        )
        .map(
          ([tool, stat]) =>
            `${tool}: ${stat.callCount} calls, ${this.formatRunDuration(
              stat.durationMs,
            )}${
              stat.failedCallCount
                ? `, ${stat.failedCallCount} failed`
                : ""
            }`,
        );
      row.title = byTool.join("\n");
      row.append(label, detail);
      return row;
    });
    list.replaceChildren(...rows);
  }

  private reconstructionStageLabel(
    stage: NonNullable<ReconstructionRunState["stages"]>[number],
  ): string {
    if (stage.kind === "qa") {
      return `QA ${stage.round}`;
    }
    return stage.round === 0
      ? "Builder"
      : `Repair builder ${stage.round}`;
  }

  private formatRunDuration(durationMs: number): string {
    const totalSeconds = Math.max(
      0,
      Math.round(durationMs / 1_000),
    );
    const hours = Math.floor(totalSeconds / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
      return `${hours}h ${String(minutes).padStart(2, "0")}m`;
    }
    if (minutes > 0) {
      return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
    }
    return `${seconds}s`;
  }

  resetWorkspaceHistory(): void {
    this.reconstructionRun = undefined;
    for (const element of this.root.querySelectorAll<
      HTMLImageElement | HTMLAnchorElement
    >("#photo-list img, #photo-list a")) {
      const url =
        element instanceof HTMLImageElement ? element.src : element.href;
      if (url.startsWith("blob:")) {
        URL.revokeObjectURL(url);
      }
    }

    this.traceRows.clear();
    const traceEmpty = document.createElement("p");
    traceEmpty.id = "agent-log-empty";
    traceEmpty.textContent =
      "Tool calls, arguments, and results will appear here.";
    this.element("#agent-log").replaceChildren(traceEmpty);

    for (const pictureId of this.pictureKeys) {
      this.viewer.discardPictureGeometry(pictureId);
    }
    this.pictureKeys.clear();
    this.pictures.clear();
    const photoEmpty = document.createElement("p");
    photoEmpty.id = "photo-empty";
    photoEmpty.textContent =
      "Pictures taken by the drone will appear here.";
    this.element("#photo-list").replaceChildren(photoEmpty);

    const reconstructionCard = this.element("#reconstruction-run");
    reconstructionCard.hidden = true;
    delete reconstructionCard.dataset.status;
    this.setText("#reconstruction-message", "");
    this.setText("#reconstruction-model", "");
    this.setText("#reconstruction-phase", "");
    this.setText("#reconstruction-statistics", "");
    this.element("#reconstruction-stage-list").replaceChildren();
    const artifactDirectory = this.element<HTMLElement>(
      "#reconstruction-artifact-directory",
    );
    artifactDirectory.hidden = true;
    artifactDirectory.textContent = "";
    const detail = this.element<HTMLPreElement>("#reconstruction-detail");
    detail.hidden = true;
    detail.textContent = "";
  }

  showSaveError(message: string): void {
    this.showNotice(message, true, 0);
  }

  setBridgeConnected(connected: boolean): void {
    this.element(".status-dot").classList.toggle("is-connected", connected);
    this.setText("#bridge-status", connected ? "MCP ready" : "MCP offline");
    if (connected) {
      void this.refreshUserUploads().catch((error: unknown) => {
        console.error(
          "Could not refresh user point clouds after reconnecting to CADground.",
          error,
        );
        this.showNotice("Could not refresh the project scenes. Reconnect or reload to try again.", true);
      });
    }
  }

  recordMcpToolTrace(entry: McpToolTraceEntry): void {
    let row = this.traceRows.get(entry.id);
    if (!row) {
      this.root.querySelector("#agent-log-empty")?.remove();
      row = document.createElement("article");
      row.className = "agent-call is-running";

      const header = document.createElement("div");
      header.className = "agent-call-header";
      const tool = document.createElement("code");
      tool.textContent = entry.tool;
      const timestamp = document.createElement("time");
      timestamp.dateTime = entry.timestamp;
      timestamp.textContent = new Date(entry.timestamp).toLocaleTimeString();
      const status = document.createElement("span");
      status.className = "agent-call-status";
      status.textContent = "Running";
      header.append(tool, timestamp, status);

      const toolArguments = document.createElement("pre");
      const args = entry.arguments ?? {};
      toolArguments.textContent =
        Object.keys(args).length === 0
          ? "No arguments"
          : JSON.stringify(args, null, 2);
      const argumentsSection = document.createElement("div");
      argumentsSection.className = "agent-call-section agent-call-arguments";
      const argumentsLabel = document.createElement("span");
      argumentsLabel.textContent = "Arguments";
      argumentsSection.append(argumentsLabel, toolArguments);
      row.append(header, argumentsSection);
      this.element("#agent-log").prepend(row);
      this.traceRows.set(entry.id, row);

      if (this.traceRows.size > 20) {
        const oldestId = this.traceRows.keys().next().value as
          | string
          | undefined;
        if (oldestId) {
          this.traceRows.get(oldestId)?.remove();
          this.traceRows.delete(oldestId);
        }
      }
    }

    if (entry.phase === "started") {
      return;
    }

    row.classList.remove("is-running", "is-complete", "is-failed");
    row.classList.add(
      entry.phase === "completed" ? "is-complete" : "is-failed",
    );
    const status = row.querySelector<HTMLElement>(".agent-call-status");
    if (status) {
      const duration =
        entry.durationMs === undefined ? "" : ` · ${entry.durationMs} ms`;
      status.textContent =
        entry.phase === "completed"
          ? `Done${duration}`
          : `Error${duration}`;
    }
    row.querySelector(".agent-call-error")?.remove();
    row.querySelector(".agent-call-result")?.remove();
    if (entry.phase === "completed") {
      const resultSection = document.createElement("div");
      resultSection.className = "agent-call-section agent-call-result";
      const resultLabel = document.createElement("span");
      resultLabel.textContent = "Result";
      const resultValue = document.createElement("pre");
      resultValue.textContent =
        entry.result === undefined
          ? "No result recorded"
          : JSON.stringify(entry.result, null, 2);
      resultSection.append(resultLabel, resultValue);
      row.append(resultSection);
    }
    if (entry.error) {
      const error = document.createElement("p");
      error.className = "agent-call-error";
      error.textContent = entry.error;
      row.append(error);
    }
  }

  private async captureFromButton(): Promise<void> {
    const button = this.element<HTMLButtonElement>("#take-picture");
    button.disabled = true;
    button.textContent = "Capturing…";
    try {
      await this.capturePicture({ annotate: true });
    } catch (error) {
      this.showNotice(
        error instanceof Error ? error.message : "Could not capture the picture.",
        true,
      );
    } finally {
      button.disabled = false;
      button.textContent = "Take picture";
    }
  }

  async reconstructPoisson(
    request: PoissonReconstructionRequest = {},
  ): Promise<PoissonReconstructionSummary> {
    if (this.poissonRunning) {
      throw new Error("A Poisson reconstruction is already running.");
    }
    const snapshot = this.engine.snapshot();
    const region = request.regionId
      ? snapshot.regions.find(({ id }) => id === request.regionId)
      : undefined;
    if (request.regionId && !region) {
      throw new Error(`Unknown point region: ${request.regionId}`);
    }
    if (region?.mode === "exclude") {
      throw new Error(
        "Run regional Poisson only on an inspect region, not a noise exclusion.",
      );
    }
    const exclusions = regionVolumeExclusions(snapshot.regions).map(({ volume }) => structuredClone(volume));
    const originalSceneKey = this.sceneKey(this.sceneSource);
    this.poissonRunning = true;
    try {
      const exported = this.viewer.exportPointCloudPositions({
        volume: region?.volume,
        exclusionVolumes: exclusions,
        regionId: region?.id,
      });
      const sampled = exported.positions.length / 3;
      const scope = region ? `${region.id}` : "the scene";
      const excludedCount =
        exported.sourcePointCount - exported.eligiblePointCount;
      this.showNotice(
        `Running Screened Poisson on ${sampled.toLocaleString()} active points from ${scope}` +
          (excludedCount > 0
            ? `; ${excludedCount.toLocaleString()} points are outside the scope or confirmed noise.`
            : "."),
        false,
        10_000,
      );
      const response = await fetch(
        this.hubUrl(`/experimental/poisson${
          request.controls
            ? `?${new URLSearchParams(
                Object.entries({
                  detail: request.controls.detail,
                  trimStrength:
                    request.controls.trimStrength?.toString(),
                  boundaryMode: request.controls.boundaryMode,
                  boundaryPadding:
                    request.controls.boundaryPadding?.toString(),
                }).filter(
                  (entry): entry is [string, string] =>
                    entry[1] !== undefined,
                ),
              ).toString()}`
            : ""
        }`),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            ...(window.__CADGROUND_MANAGED_RENDERER__ ? { "X-CADground-Managed-Renderer-Token": window.__CADGROUND_MANAGED_RENDERER__.token } : {}),
            "X-CADground-Point-Count": String(sampled),
            "X-CADground-Source-Point-Count": String(
              exported.sourcePointCount,
            ),
            "X-CADground-Eligible-Point-Count": String(
              exported.eligiblePointCount,
            ),
            ...(region
              ? {
                  "X-CADground-Spatial-Volume": JSON.stringify(
                    region.volume,
                  ),
                }
              : {}),
          },
          body: exported.positions.buffer as ArrayBuffer,
        },
      );
      const body = (await response.json()) as {
        ok: boolean;
        asset?: PoissonMeshAsset;
        reconstruction?: PoissonReconstructionResult;
        error?: string;
      };
      if (
        !response.ok ||
        !body.ok ||
        (!body.asset && !body.reconstruction)
      ) {
        throw new Error(
          body.error ?? "Poisson reconstruction failed.",
        );
      }
      let reconstruction = body.reconstruction;
      if (!reconstruction && body.asset) {
        const assetResponse = await fetch(
          this.hubUrl(body.asset.url),
        );
        if (!assetResponse.ok) {
          throw new Error(
            `Could not load mesh asset ${body.asset.id} (${assetResponse.status}).`,
          );
        }
        reconstruction =
          (await assetResponse.json()) as PoissonReconstructionResult;
      }
      if (!reconstruction) {
        throw new Error("Poisson reconstruction returned no mesh asset.");
      }
      if (this.sceneKey(this.sceneSource) !== originalSceneKey) {
        throw new Error(
          "The selected point cloud changed while Poisson was running; the result was not added.",
        );
      }

      const result = reconstruction;
      const scopeFraction =
        exported.eligiblePointCount / exported.sourcePointCount;
      const reconstructionObjects =
        snapshot.objects.filter(
          (object) =>
            object.class !== "noise" &&
            object.class !== "context" &&
            object.class !== "unresolved",
        );
      const isolatedSceneObjectTarget =
        region &&
        reconstructionObjects.length === 1 &&
        reconstructionObjects[0]?.regionId === region.id &&
        reconstructionObjects[0].representation === "regional-poisson";
      const nearGlobal =
        Boolean(region) &&
        scopeFraction >= NEAR_GLOBAL_POISSON_POINT_FRACTION &&
        !isolatedSceneObjectTarget;
      const reference =
        !region || nearGlobal || !result.supportReport.accepted;
      const reconstructionScope = !region
        ? "global"
        : nearGlobal
          ? "near-global"
          : "local";
      const support = {
        accepted: result.supportReport.accepted,
        confidence: result.supportReport.confidence,
        supportedFaceFraction:
          result.supportReport.support.outputSupportedFaceFraction,
        escapedVertexFraction:
          result.supportReport.bounds.outputEscapedVertexFraction,
        retainedFaceFraction:
          result.supportReport.cleanup.retainedFaceFraction,
        componentCount:
          result.supportReport.cleanup.componentCountBefore,
        retainedComponentCount:
          result.supportReport.cleanup.componentCountAfter,
        reasons: [...result.supportReport.reasons],
      };
      const reconstructionAsset = body.asset
        ? {
            id: body.asset.id,
            url: body.asset.url,
            ...(body.asset.path ? { path: body.asset.path } : {}),
            ...(body.asset.uri ? { uri: body.asset.uri } : {}),
            ...(body.asset.bytes !== undefined
              ? { bytes: body.asset.bytes }
              : {}),
            vertexCount: result.vertices.length,
            faceCount: result.faces.length,
          }
        : undefined;
      const requestedName = request.name?.trim();
      const meshName =
        requestedName ||
        (region
          ? `Poisson ${region.id} · ${this.pointCloud.name}`
          : `Poisson scene reference · ${this.pointCloud.name}`);
      const existing = this.engine.snapshot().meshes.find((mesh) =>
        region
          ? mesh.name === meshName
          : mesh.reference === true ||
            mesh.name ===
              `Experimental Poisson · ${this.pointCloud.name}` ||
            mesh.name === meshName,
      );
      const mesh = existing
        ? this.engine.updateMesh(existing.id, {
            name: meshName,
            vertices: result.vertices,
            faces: result.faces,
            reference,
            reconstruction: {
              method: "screened-poisson",
              scope: reconstructionScope,
              regionId: region?.id,
              scopeFraction,
              support,
              ...(reconstructionAsset
                ? { asset: reconstructionAsset }
                : {}),
            },
          })
        : this.engine.addMesh(
            result.vertices,
            result.faces,
            meshName,
            reference,
            {
              method: "screened-poisson",
              scope: reconstructionScope,
              regionId: region?.id,
              scopeFraction,
              support,
              ...(reconstructionAsset
                ? { asset: reconstructionAsset }
                : {}),
            },
          );
      this.engine.setVisibility({
        sourceMesh: false,
        pointCloud: true,
        cad: true,
        residualHeatmap: false,
      });
      this.selectMesh(mesh.id);
      const { statistics } = result;
      this.showNotice(
        `${reference ? "Reference candidate" : "Regional CAD"} mesh ready · ${statistics.faceCount.toLocaleString()} faces in ${statistics.elapsedSeconds.toFixed(1)} s · support ${Math.round(result.supportReport.support.outputSupportedFaceFraction * 100)}% · ${result.supportReport.decision}.`,
        false,
        10_000,
      );
      return {
        scope: !region
          ? "scene-reference"
          : reference
            ? "region-reference"
            : "region-cad",
        regionId: region?.id,
        ...(body.asset
          ? {
              asset: {
                id: body.asset.id,
                url: body.asset.url,
              },
            }
          : {}),
        mesh: {
          id: mesh.id,
          name: mesh.name,
          reference: mesh.reference === true,
        },
        statistics,
        warnings: result.warnings,
        supportReport: result.supportReport,
      };
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not run Poisson reconstruction.",
        true,
        10_000,
      );
      throw error;
    } finally {
      this.poissonRunning = false;
    }
  }

  async reconstructRegion(
    request: RegionReconstructionRequest,
  ): Promise<RegionReconstructionSummary> {
    if (this.poissonRunning) {
      throw new Error("A mesh reconstruction is already running.");
    }
    const snapshot = this.engine.snapshot();
    const region = snapshot.regions.find(
      ({ id }) => id === request.regionId,
    );
    if (!region) {
      throw new Error(`Unknown point region: ${request.regionId}`);
    }
    if (region.mode === "exclude") {
      throw new Error(
        "Reconstruct an inspect region, not a noise exclusion.",
      );
    }
    if (regionElements(region.membership).some(item => item.kind === "components" || item.kind === "mesh-face-mask")) {
      throw new Error("Reconstruction requires a source-only region. Use already selected CAD components directly, or mark the source separately.");
    }
    const exclusionVolumes = regionVolumeExclusions(snapshot.regions).map(({ volume }) => structuredClone(volume));
    const sourceMesh = this.viewer.exportIndexedPointCloudMesh({
      volume: region.volume,
      exclusionVolumes,
      membership: region.membership,
    });
    const meshName =
      request.name?.trim() ||
      `Reconstructed ${region.id} · ${this.pointCloud.name}`;

    if (!sourceMesh) {
      const poisson = await this.reconstructPoisson({
        regionId: region.id,
        name: meshName,
        controls: request.controls,
      });
      return {
        ...poisson,
        scope: poisson.scope === "region-cad"
          ? "region-cad"
          : "region-reference",
        regionId: region.id,
        method: "screened-poisson",
        mesh: poisson.mesh,
      };
    }

    this.poissonRunning = true;
    try {
      const existing = this.engine.snapshot().meshes.find(
        (mesh) =>
          mesh.reference !== true && mesh.name === meshName,
      );
      const mesh = existing
        ? this.engine.updateMesh(existing.id, {
            name: meshName,
            vertices: sourceMesh.vertices,
            faces: sourceMesh.faces,
            reference: false,
            reconstruction: {
              method: "source-topology",
              sourceFaceIds: sourceMesh.sourceFaceIds,
              sourcePointIds: sourceMesh.sourcePointIds,
              sourceKey: this.sceneKey(this.sceneSource),
              sourceTopologyKey: this.viewer.sourceGeometrySummary().topologyKey,
              scope: "local",
              regionId: region.id,
              scopeFraction:
                sourceMesh.vertices.length / this.pointCloud.pointCount,
            },
          })
        : this.engine.addMesh(
            sourceMesh.vertices,
            sourceMesh.faces,
            meshName,
            false,
            {
              method: "source-topology",
              sourceFaceIds: sourceMesh.sourceFaceIds,
              sourcePointIds: sourceMesh.sourcePointIds,
              sourceKey: this.sceneKey(this.sceneSource),
              sourceTopologyKey: this.viewer.sourceGeometrySummary().topologyKey,
              scope: "local",
              regionId: region.id,
              scopeFraction:
                sourceMesh.vertices.length / this.pointCloud.pointCount,
            },
          );
      this.engine.setVisibility({
        sourceMesh: false,
        pointCloud: true,
        cad: true,
        residualHeatmap: false,
      });
      this.selectMesh(mesh.id);
      this.showNotice(
        `Source mesh ready · ${sourceMesh.statistics.faceCount.toLocaleString()} faces preserved without simplification.`,
        false,
        10_000,
      );
      return {
        scope: "region-cad",
        regionId: region.id,
        method: "source-topology",
        mesh: {
          id: mesh.id,
          name: mesh.name,
          reference: false,
        },
        statistics: sourceMesh.statistics,
        warnings: sourceMesh.warnings,
      };
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not reconstruct the selected region.",
        true,
        10_000,
      );
      throw error;
    } finally {
      this.poissonRunning = false;
    }
  }

  private async resetCurrentScene(): Promise<void> {
    const button = this.element<HTMLButtonElement>("#clear-cad");
    button.disabled = true;
    button.textContent = "Clearing…";
    try {
      if (this.boundingBoxDraft) {
        this.cancelBoundingBoxDraft(false);
      }
      if (this.regionBrushDraft) {
        this.cancelRegionBrushDraft(false);
      }
      await this.resetSharedWorkspaceHistory();

      const removedCount = this.engine.clearCad();
      this.resetWorkspaceHistory();
      this.showNotice(
        removedCount > 0
          ? `Scene reset · ${removedCount} object${removedCount === 1 ? "" : "s"} cleared.`
          : "Scene history reset. CAD was already clear.",
      );
    } catch (error) {
      this.showNotice(
        error instanceof Error ? error.message : "Could not reset the scene.",
        true,
      );
    } finally {
      button.disabled = false;
      button.textContent = "Reset scene";
    }
  }

  async importProjectModel(request: ModelImportOptions & { projectFilePath: string }): Promise<{
    object: SceneObjectState;
    warnings: string[];
    components: Array<{
      id: string;
      name: string;
      color: string;
      vertexCount: number;
      faceCount: number;
    }>;
    bounds: { min: Vec3; max: Vec3; size: Vec3 };
  }> {
    const projectFilePath = request.projectFilePath.trim();
    if (!isProjectModelPath(projectFilePath)) {
      throw new Error("Model project_file_path must be a safe path under files/.");
    }
    const originalName = projectFilePath.split("/").pop();
    if (!originalName) {
      throw new Error("Model project_file_path must include a filename.");
    }
    const contentUrl = new URL(this.hubUrl("/project-files/content"));
    contentUrl.searchParams.set("path", projectFilePath);
    const response = await fetch(contentUrl);
    if (!response.ok) {
      let message = `Could not read ${projectFilePath} (${response.status}).`;
      try {
        const body = (await response.json()) as { error?: string };
        message = body.error ?? message;
      } catch (error) {
        console.error(
          `CADground could not read the project-file error response for ${projectFilePath}.`,
          error,
        );
      }
      throw new Error(message);
    }
    const model = await parseModelFile(
      new File([await response.blob()], originalName),
    );
    const placed = prepareImportedModel(model, originalName, projectFilePath, request);
    const imported = this.engine.addImportedModel(placed);
    this.engine.setVisibility({ cad: true });
    this.showNotice(
      `${imported.object.name} imported by the agent with ${imported.components.length.toLocaleString()} ${imported.components.length === 1 ? "part" : "parts"}.`,
      false,
      8_000,
    );
    return {
      object: imported.object,
      warnings: placed.source.importWarnings ?? [],
      components: imported.components.map((component) => ({
        id: component.id,
        name: component.name,
        color: component.color,
        vertexCount: component.vertices.length,
        faceCount: component.faces.length,
        ...(component.ifc && { ifc: component.ifc }),
      })),
      bounds: placed.bounds,
    };
  }

  private async openModelImport(file: File): Promise<void> {
    const button = this.element<HTMLButtonElement>("#model-import-button");
    button.disabled = true;
    this.showNotice(`Reading ${file.name}…`, false, 0);
    try {
      const model = await parseModelFile(file);
      this.pendingModelImport = { file, model };
      this.element<HTMLInputElement>("#model-import-name").value = model.name;
      this.element<HTMLSelectElement>("#model-import-unit").value =
        model.defaultUnit;
      this.element<HTMLInputElement>("#model-import-scale").value = "1";
      this.element<HTMLSelectElement>("#model-import-up-axis").value =
        model.defaultUpAxis;
      this.element<HTMLSelectElement>("#model-import-anchor").value =
        "bottom-center";
      this.inputValue("#model-import-x", 0);
      this.inputValue("#model-import-y", 0);
      this.inputValue("#model-import-z", 0);
      for (const axis of ["x", "y", "z"]) {
        this.inputValue(`#model-import-r${axis}`, 0);
      }
      const vertexCount = model.parts.reduce(
        (sum, part) => sum + part.vertices.length,
        0,
      );
      const faceCount = model.parts.reduce(
        (sum, part) => sum + part.faces.length,
        0,
      );
      const texturedParts = model.parts.filter(({ hasTexture }) => hasTexture).length;
      this.setText(
        "#model-import-summary",
        `${file.name} · ${model.format.toUpperCase()} · ${model.parts.length.toLocaleString()} ${model.parts.length === 1 ? "part" : "parts"} · ${vertexCount.toLocaleString()} vertices · ${faceCount.toLocaleString()} faces` +
          (texturedParts > 0
            ? ` · ${texturedParts.toLocaleString()} textured ${texturedParts === 1 ? "part" : "parts"}; the original file is preserved and base material colors are imported now.`
            : "") + (model.format === "step" ? " · Display measurements use the mesh. STEP export uses the original CAD surfaces." : "") + model.warnings.map((warning) => ` ${warning}`).join(""),
      );
      this.setModelImportError();
      this.renderModelImportDimensions();
      this.element<HTMLDialogElement>("#model-import-dialog").showModal();
      this.showNotice(`${file.name} is ready to place.`);
      this.element<HTMLInputElement>("#model-import-name").select();
    } catch (error) {
      console.error(`Could not read 3D model ${file.name}.`, error);
      this.showNotice(
        error instanceof Error ? error.message : "Could not read this 3D model.",
        true,
        10_000,
      );
    } finally {
      button.disabled = false;
    }
  }

  private modelImportScale(): {
    unit: ImportedModelUnit;
    multiplier: number;
    scaleToMeters: number;
  } {
    const unit = this.element<HTMLSelectElement>("#model-import-unit")
      .value as ImportedModelUnit;
    const unitScale = MODEL_UNIT_SCALE_TO_METERS[unit];
    if (unitScale === undefined) {
      throw new Error("Choose a supported source unit.");
    }
    const multiplier = Number(
      this.element<HTMLInputElement>("#model-import-scale").value,
    );
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new Error("Scale multiplier must be a positive number.");
    }
    return {
      unit,
      multiplier,
      scaleToMeters: unitScale * multiplier,
    };
  }

  private renderModelImportDimensions(): void {
    const pending = this.pendingModelImport;
    if (!pending) {
      return;
    }
    try {
      const scale = this.modelImportScale();
      const upAxis = this.element<HTMLSelectElement>("#model-import-up-axis")
        .value as "Y" | "Z";
      const dimensions = modelDimensions(
        pending.model,
        scale.scaleToMeters,
        upAxis,
      );
      const display = dimensions.map((value) =>
        value < 0.01 && value !== 0
          ? `${(value * 1_000).toFixed(2)} mm`
          : `${value.toFixed(3)} m`,
      );
      this.setText(
        "#model-import-dimensions",
        `Size before rotation: ${display.join(" × ")} · scale to scene: ${scale.scaleToMeters.toLocaleString()} m per source unit.`,
      );
      this.setModelImportError();
    } catch (error) {
      this.setText("#model-import-dimensions", "Resulting size unavailable.");
      this.setModelImportError(
        error instanceof Error ? error.message : "Invalid import scale.",
      );
    }
  }

  private setModelImportError(message?: string): void {
    const error = this.element("#model-import-error");
    error.hidden = !message;
    error.textContent = message ?? "";
  }

  private modelImportPosition(): Vec3 {
    const position: Vec3 = [
      Number(this.element<HTMLInputElement>("#model-import-x").value),
      Number(this.element<HTMLInputElement>("#model-import-y").value),
      Number(this.element<HTMLInputElement>("#model-import-z").value),
    ];
    if (position.some((value) => !Number.isFinite(value))) {
      throw new Error("Placement coordinates must be finite numbers.");
    }
    return position;
  }

  private async confirmModelImport(): Promise<void> {
    const pending = this.pendingModelImport;
    if (!pending || this.modelImportRunning) {
      return;
    }
    const name = this.element<HTMLInputElement>("#model-import-name").value.trim();
    if (!name) {
      this.setModelImportError("Give the imported object a name.");
      return;
    }
    const confirm =
      this.element<HTMLButtonElement>("#model-import-confirm");
    const cancel = this.element<HTMLButtonElement>("#model-import-cancel");
    const close = this.element<HTMLButtonElement>("#model-import-close");
    this.modelImportRunning = true;
    confirm.disabled = true;
    cancel.disabled = true;
    close.disabled = true;
    try {
      const scale = this.modelImportScale();
      const sourceUpAxis = this.element<HTMLSelectElement>(
        "#model-import-up-axis",
      ).value as "Y" | "Z";
      const anchor = this.element<HTMLSelectElement>("#model-import-anchor")
        .value as ImportedModelAnchor;
      const position = this.modelImportPosition();
      const rotation = ["x", "y", "z"].map(axis =>
        this.element<HTMLInputElement>(`#model-import-r${axis}`).valueAsNumber) as Vec3;
      this.setModelImportError();
      confirm.textContent = "Uploading 0%";
      const projectFilePath = await this.uploadImportedModelFile(
        pending.file,
        (percent) => {
          confirm.textContent = `Uploading ${percent}%`;
        },
      );
      confirm.textContent = "Creating CAD object…";
      const placed = prepareImportedModel(pending.model, pending.file.name, projectFilePath, {
        name, unit: scale.unit, scaleMultiplier: scale.multiplier, sourceUpAxis, anchor, position, rotation,
      });
      const imported = this.engine.addImportedModel(placed);
      this.engine.setVisibility({ cad: true });
      this.element<HTMLDialogElement>("#model-import-dialog").close();
      this.pendingModelImport = undefined;
      this.showNotice(
        `${imported.object.name} imported as one movable object with ${imported.components.length.toLocaleString()} ${imported.components.length === 1 ? "part" : "parts"}.`,
        false,
        8_000,
      );
    } catch (error) {
      console.error(`Could not import 3D model ${pending.file.name}.`, error);
      const message =
        error instanceof Error ? error.message : "Could not import this 3D model.";
      this.setModelImportError(message);
      this.showNotice(message, true, 10_000);
    } finally {
      this.modelImportRunning = false;
      confirm.disabled = false;
      cancel.disabled = false;
      close.disabled = false;
      confirm.textContent = "Import model";
    }
  }

  private uploadImportedModelFile(
    file: File,
    onProgress: (percent: number) => void,
  ): Promise<string> {
    const dot = file.name.lastIndexOf(".");
    const base = dot > 0 ? file.name.slice(0, dot) : file.name;
    const extension = dot > 0 ? file.name.slice(dot) : "";
    const attemptUpload = async (attempt: number): Promise<string> => {
      const uploadName =
        attempt === 0
          ? file.name
          : `${base} (model import ${attempt + 1})${extension}`;
      try {
        return await this.requestImportedModelUpload(
          file,
          uploadName,
          onProgress,
        );
      } catch (error) {
        if (error instanceof ProjectFileUploadError && error.status === 409) {
          if (attempt >= 98) {
            throw new Error(
              `Could not find an available project filename for ${file.name}.`,
            );
          }
          return attemptUpload(attempt + 1);
        }
        throw error;
      }
    };
    return attemptUpload(0);
  }

  private requestImportedModelUpload(
    file: File,
    uploadName: string,
    onProgress: (percent: number) => void,
  ): Promise<string> {
    return new Promise((resolveUpload, rejectUpload) => {
      const request = new XMLHttpRequest();
      request.open("POST", this.hubUrl("/project-files"));
      request.setRequestHeader(
        "X-CADground-Filename",
        encodeURIComponent(uploadName),
      );
      request.upload.addEventListener("progress", (event) => {
        const total = event.lengthComputable ? event.total : file.size;
        const percent = total > 0
          ? Math.min(100, Math.round((event.loaded / total) * 100))
          : 0;
        onProgress(percent);
      });
      request.addEventListener("load", () => {
        let body: {
          ok?: boolean;
          error?: string;
          file?: { path?: string };
        };
        try {
          body = JSON.parse(request.responseText) as typeof body;
        } catch (error) {
          rejectUpload(
            new Error("The project server returned an invalid response.", {
              cause: error,
            }),
          );
          return;
        }
        if (
          request.status < 200 ||
          request.status >= 300 ||
          !body.ok ||
          !body.file?.path
        ) {
          rejectUpload(
            new ProjectFileUploadError(
              body.error ?? `Could not preserve ${file.name}.`,
              request.status,
            ),
          );
          return;
        }
        resolveUpload(body.file.path);
      });
      request.addEventListener("error", () => {
        rejectUpload(new Error(`The upload connection failed for ${file.name}.`));
      });
      request.addEventListener("abort", () => {
        rejectUpload(new Error(`The upload was cancelled for ${file.name}.`));
      });
      request.send(file);
    });
  }

  private closeModelImport(): void {
    if (this.modelImportRunning) {
      return;
    }
    const dialog = this.element<HTMLDialogElement>("#model-import-dialog");
    if (dialog.open) {
      dialog.close();
    }
    this.pendingModelImport = undefined;
  }

  private async exportCurrentScene(requestedFormat?: "json"): Promise<void> {
    const button = this.element<HTMLButtonElement>("#export-scene");
    const nativeButton = this.element<HTMLButtonElement>("#download-cadground");
    if (button.disabled) {
      return;
    }
    const format = requestedFormat ?? this.element<HTMLSelectElement>("#export-format").value as
      | "glb"
      | "glb-cad"
      | "step"
      | "stl"
      | "json"
      | "json-snapshot";
    const sceneDocument = this.getBrowserSceneDocument();
    button.disabled = true;
    nativeButton.disabled = true;
    button.textContent = "Preparing…";
    try {
      let blob: Blob;
      let extension: "glb" | "step" | "stl" | "json";
      if (format === "json" || format === "json-snapshot") {
        blob = new Blob(
          [
            serializeSceneExport(format === "json" ? portableCadScene(sceneDocument) : sceneDocument, {
              reconstructionId: this.reconstructionRun?.id,
            }),
          ],
          { type: "application/json" },
        );
        extension = "json";
      } else {
        const response = await fetch(this.hubUrl("/cad-exports"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            format: format === "glb-cad" ? "glb" : format,
            scope: this.element<HTMLSelectElement>("#export-scope").value,
            includeSource: format === "glb",
          }),
        });
        if (!response.ok) {
          const body = (await response.json()) as { error?: string };
          throw new Error(
            body.error ?? `CAD export failed (${response.status}).`,
          );
        }
        blob = await response.blob();
        extension = format === "glb-cad" ? "glb" : format;
      }
      const url = URL.createObjectURL(blob);
      const timestamp = new Date()
        .toISOString()
        .replaceAll(":", "-")
        .replace(/\.\d{3}Z$/, "Z");
      const sourceLabel =
        sceneDocument.source.kind === "builtin"
          ? sceneDocument.source.id
          : sceneDocument.source.name;
      const download = document.createElement("a");
      download.href = url;
      download.download =
        `cadground-${filenameSegment(sourceLabel)}-${timestamp}.${format === "json" ? "cadground.json" : extension}`;
      download.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      this.showNotice(
        format === "json"
          ? "Editable CAD downloaded. Open it with File → Import scene JSON. The scan and project files are not included."
          : format === "json-snapshot"
          ? "Scene snapshot downloaded. Reopening it requires the original scan in the destination project."
          : `${extension.toUpperCase()} downloaded in ${extension === "glb" ? "meters (Y up)" : "millimeters"}.`,
      );
    } catch (error) {
      console.error(`Could not export the scene as ${format}.`, error);
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not export the reconstructed CAD geometry.",
        true,
        10_000,
      );
    } finally {
      button.disabled = false;
      nativeButton.disabled = false;
      button.textContent = "Download";
    }
  }

  private async importSceneFile(file: File): Promise<void> {
    const button = this.element<HTMLButtonElement>("#import-scene");
    button.disabled = true;
    try {
      if (this.boundingBoxDraft) {
        this.cancelBoundingBoxDraft(false);
      }
      const sceneExport = parseSceneExport(await file.text());
      await this.resetSharedWorkspaceHistory();
      this.resetWorkspaceHistory();
      button.disabled = true;
      await this.applyBrowserSceneDocument(sceneExport.document);
      this.notifySessionChange();
      requestAnimationFrame(() => this.viewer.fitScene());
      const scene = sceneExport.document.scene;
      this.showNotice(
        `Imported ${scene.objects.length} objects and ${
          scene.shapes.length +
          scene.surfaces.length +
          scene.meshes.length
        } CAD components.`,
      );
    } catch (error) {
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not import the CADground scene.",
        true,
        4_000,
      );
    } finally {
      button.disabled = false;
    }
  }

  private async resetSharedWorkspaceHistory(): Promise<void> {
    const response = await fetch(this.hubUrl("/session/reset"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
    });
    const body = (await response.json()) as {
      ok: boolean;
      error?: string;
    };
    if (!response.ok || !body.ok) {
      throw new Error(body.error ?? "Could not reset scene history.");
    }
  }

  private addPicture(capture: CameraCapture): void {
    const key = capture.pictureId;
    if (this.pictureKeys.has(key)) {
      return;
    }
    this.pictureKeys.add(key);
    this.pictures.set(capture.pictureId, capture);
    this.root.querySelector("#photo-empty")?.remove();
    const item = document.createElement("figure");
    item.className = "photo-item";
    item.dataset.pictureId = capture.pictureId;
    const cleanPhotoUrl = objectUrlFromDataUrl(capture.dataUrl);
    const displayPhotoUrl = capture.annotatedDataUrl
      ? objectUrlFromDataUrl(capture.annotatedDataUrl)
      : cleanPhotoUrl;

    const image = document.createElement("img");
    image.src = displayPhotoUrl;
    image.alt =
      `Drone view ${capture.pictureId} with ${capture.visibleObjects.length} visible objects`;
    image.addEventListener("click", (event) => {
      const bounds = image.getBoundingClientRect();
      const x = (event.offsetX / bounds.width) * capture.width;
      const y = (event.offsetY / bounds.height) * capture.height;
      try {
        const picked = this.pickObject(capture.pictureId, x, y);
        this.showNotice(
          `${picked.objectId} selected at (${Math.round(x)}, ${Math.round(y)}).`,
        );
      } catch (error) {
        this.showNotice(
          error instanceof Error ? error.message : "Nothing selected.",
          true,
        );
      }
    });

    const caption = document.createElement("figcaption");
    const label = document.createElement("span");
    label.textContent =
      `${new Date(capture.capturedAt).toLocaleTimeString()} · ` +
      `${capture.visibleObjects.length} visible · ${capture.scene.pointCloud.name}` +
      (capture.focus ? " · focused" : "");
    const download = document.createElement("a");
    download.href = cleanPhotoUrl;
    download.download = capture.filename;
    download.textContent = "Save clean PNG";
    caption.append(label, download);
    const manifest = document.createElement("p");
    manifest.className = "photo-manifest";
    manifest.textContent = capture.visibleObjects
      .map(({ label: objectLabel, id }) => `${objectLabel} ${id}`)
      .join(" · ");
    item.append(image, caption, manifest);
    const photoList = this.element("#photo-list");
    photoList.prepend(item);
    const items = [...photoList.querySelectorAll<HTMLElement>(".photo-item")];
    for (const expired of items.slice(MAX_PICTURE_CARDS)) {
      expired.remove();
    }
    while (this.pictures.size > MAX_RETAINED_PICTURES) {
      const oldestPictureId = this.pictures.keys().next().value!;
      this.pictureKeys.delete(oldestPictureId);
      this.pictures.delete(oldestPictureId);
      this.viewer.discardPictureGeometry(oldestPictureId);
    }
  }

  private setRegionInputVolumeDefaults(volume: SpatialVolume): void {
    this.inputValue("#region-center-x", volume.center[0]);
    this.inputValue("#region-center-y", volume.center[1]);
    this.inputValue("#region-center-z", volume.center[2]);
    this.inputValue("#region-half-x", volume.halfExtents[0]);
    this.inputValue("#region-half-y", volume.halfExtents[1]);
    this.inputValue("#region-half-z", volume.halfExtents[2]);
    const matrix = new Matrix4().makeBasis(
      new Vector3().fromArray(volume.axes[0]),
      new Vector3().fromArray(volume.axes[1]),
      new Vector3().fromArray(volume.axes[2]),
    );
    const rotation = new Euler().setFromRotationMatrix(matrix, "XYZ");
    this.inputValue("#region-rx", (rotation.x * 180) / Math.PI);
    this.inputValue("#region-ry", (rotation.y * 180) / Math.PI);
    this.inputValue("#region-rz", (rotation.z * 180) / Math.PI);
  }

  private sceneKey(source: BrowserSceneSource): string {
    return sceneSourceKey(source);
  }

  private updateSceneUrl(source: BrowserSceneSource): void {
    const url = new URL(window.location.href);
    url.searchParams.set("scene", sceneUrlValue(source));
    window.history.replaceState(window.history.state, "", url);
  }

  private validatePointRegionMembership(
    membership: PointRegionMembership,
  ): void {
    validateRegionMembership(membership);
    const sourceKey = this.sceneKey(this.sceneSource);
    for (const item of regionElements(membership)) {
      if (item.kind === "point-mask" || item.kind === "face-mask") {
        if (item.sourceKey !== sourceKey) {
          throw new Error(`Region belongs to ${item.sourceKey}, not ${sourceKey}.`);
        }
      }
      if (item.kind === "point-mask" && item.pointCloudPointCount !== this.pointCloud.pointCount) {
        throw new Error("Region point count does not match the loaded source.");
      }
    }
  }

  private validatePointEvidenceSources(
    snapshot: CadgroundSnapshot,
    source: BrowserSceneSource,
    pointCount: number,
    geometry?: BufferGeometry,
  ): void {
    const sourceKey = this.sceneKey(source);
    const topology = geometry ? {
      faceCount: (geometry.index?.count ?? 0) / 3,
      topologyKey: geometry.index ? sourceTopologyKey(geometry) : undefined,
    } : this.viewer.sourceGeometrySummary();
    for (const region of snapshot.regions ?? []) {
      for (const membership of regionElements(region.membership)) {
        if (membership.kind === "point-mask" || membership.kind === "face-mask") {
          if (membership.sourceKey !== sourceKey) {
            throw new Error(`${region.id} belongs to ${membership.sourceKey}, not ${sourceKey}.`);
          }
        }
        if (membership.kind === "point-mask" && membership.pointCloudPointCount !== pointCount) {
          throw new Error(`${region.id} point count does not match ${sourceKey}.`);
        }
        if (membership.kind === "face-mask" && (membership.faceCount !== topology.faceCount || membership.topologyKey !== topology.topologyKey)) {
          throw new Error(`${region.id} face topology does not match ${sourceKey}. Reload its original source or replace the selection.`);
        }
      }
    }
    for (const object of snapshot.objects ?? []) {
      const extraction = object.surfaceExtraction;
      if (!extraction) {
        continue;
      }
      for (const pointId of extraction.pointIds) {
        if (
          !Number.isInteger(pointId) ||
          pointId < 0 ||
          pointId >= pointCount
        ) {
          throw new Error(
            `Object ${object.id} surface evidence point ${pointId} exceeds the loaded point cloud.`,
          );
        }
      }
    }
  }

  private decodeRegionPointMask(region: PointRegionState): Uint8Array {
    const membership = region.membership;
    if (!membership || membership.kind !== "point-mask") {
      throw new Error(`${region.id} has no exact point mask.`);
    }
    this.validatePointRegionMembership(membership);
    return decodePointRegionMask(
      membership.data,
      membership.pointCloudPointCount,
    );
  }

  private rememberActiveScene(): void {
    const key = this.sceneKey(this.sceneSource);
    this.sceneModels.set(key, this.engine.snapshot());
    this.scenePointCounts.set(key, this.pointCloud.pointCount);
  }

  private notifySessionChange(snapshot?: CadgroundSnapshot): void {
    if (
      this.suppressSessionPublish
    ) {
      return;
    }
    this.sessionChangeListener?.(
      this.getBrowserSceneDocument(snapshot),
    );
  }

  private showNotice(
    message: string,
    destructive = false,
    duration = 2_400,
  ): void {
    const notice = this.element("#notice");
    notice.textContent = message;
    notice.classList.toggle("is-error", destructive);
    notice.classList.toggle("is-loading", !destructive && duration <= 0);
    notice.classList.add("is-visible");
    if (this.noticeTimer) {
      window.clearTimeout(this.noticeTimer);
      this.noticeTimer = undefined;
    }
    if (duration <= 0) {
      return;
    }
    this.noticeTimer = window.setTimeout(() => {
      notice.classList.remove("is-visible");
      this.noticeTimer = undefined;
    }, duration);
  }

  private startRegionBrushDraft(): void {
    if (this.boundingBoxDraft) {
      this.cancelBoundingBoxDraft(false);
    }
    const snapshot = this.engine.snapshot();
    const pointCount = this.viewer.getPointCloudPointCount();
    const hasCad = snapshot.shapes.length + snapshot.surfaces.length + snapshot.meshes.length > 0;
    if (pointCount === 0 && !this.viewer.hasSourceMesh() && !hasCad) {
      this.showNotice("Load a mesh, point cloud or CAD model before marking a region.", true);
      return;
    }
    const sequence = snapshot.regions.length + 1;
    this.regionBrushDraft = {
      name: `Marked region ${sequence}`,
      hits: new Map(),
      targets: { points: snapshot.visibility.pointCloud && pointCount > 0, faces: true, components: true, through: false },
      operation: "add", radius: 18, strokes: [],
    };
    this.viewer.setRegionDraftMembership({ kind: "selection", items: [] });
    this.viewer.setRegionBrushInteractionActive(true);
    this.engine.selectObject(undefined);
    this.hidePointPick();
    this.closeSceneObjectEditor();
    this.renderRegionBrushDraft();
    this.showNotice("Mark points, mesh faces or CAD components. Selected geometry is highlighted.", false, 5_000);
  }

  private setRegionBrushOperation(
    operation: RegionBrushOperation,
  ): void {
    const draft = this.regionBrushDraft;
    if (!draft || draft.operation === operation) {
      return;
    }
    if (draft.activeStroke) {
      this.finishRegionBrushStroke();
    }
    draft.operation = operation;
    this.viewer.setRegionBrushInteractionActive(operation !== "navigate");
    if (operation === "navigate") {
      this.hideRegionBrushCursor();
    }
    this.renderRegionBrushDraft();
  }

  private startRegionBrushStroke(event: PointerEvent): void {
    const draft = this.regionBrushDraft;
    if (!draft || draft.operation === "navigate") {
      return;
    }
    draft.activeStroke = {
      pointerId: event.pointerId,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      selected: draft.operation === "add",
      changedHits: [],
    };
    this.positionRegionBrushCursor(event.clientX, event.clientY);
    try {
      this.paintRegionBrushAt(event.clientX, event.clientY);
    } catch (error) {
      draft.activeStroke = undefined;
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not paint the point region.",
        true,
        5_000,
      );
    }
  }

  private continueRegionBrushStroke(
    clientX: number,
    clientY: number,
  ): void {
    const draft = this.regionBrushDraft;
    const stroke = draft?.activeStroke;
    if (!draft || !stroke) {
      return;
    }
    const deltaX = clientX - stroke.lastClientX;
    const deltaY = clientY - stroke.lastClientY;
    const distance = Math.hypot(deltaX, deltaY);
    const spacing = Math.max(draft.radius * 0.45, 1);
    const sampleCount = Math.max(Math.ceil(distance / spacing), 1);
    const startX = stroke.lastClientX;
    const startY = stroke.lastClientY;
    try {
      for (let sample = 1; sample <= sampleCount; sample += 1) {
        const progress = sample / sampleCount;
        this.paintRegionBrushAt(
          startX + deltaX * progress,
          startY + deltaY * progress,
        );
      }
      stroke.lastClientX = clientX;
      stroke.lastClientY = clientY;
    } catch (error) {
      this.finishRegionBrushStroke();
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not continue painting the point region.",
        true,
        5_000,
      );
    }
  }

  private paintRegionBrushAt(clientX: number, clientY: number): void {
    const draft = this.regionBrushDraft;
    const stroke = draft?.activeStroke;
    if (!draft || !stroke) {
      return;
    }
    const hits = this.viewer.pickViewportRegion(clientX, clientY, draft.radius, draft.targets);
    let changed = false;
    for (const hit of hits) {
      const key = regionHitKey(hit);
      if (draft.hits.has(key) === stroke.selected) {
        continue;
      }
      if (stroke.selected) {
        draft.hits.set(key, hit);
      } else {
        draft.hits.delete(key);
      }
      stroke.changedHits.push(hit);
      changed = true;
    }
    if (changed) {
      this.refreshRegionBrushHighlight();
      this.renderRegionBrushDraft();
    }
  }

  private refreshRegionBrushHighlight(): void {
    const draft = this.regionBrushDraft;
    this.viewer.setRegionDraftMembership(draft ? this.viewer.regionMembershipFromHits([...draft.hits.values()], this.sceneKey(this.sceneSource)) : undefined);
  }

  private finishRegionBrushStroke(): void {
    const draft = this.regionBrushDraft;
    const stroke = draft?.activeStroke;
    if (!draft || !stroke) {
      return;
    }
    if (stroke.changedHits.length > 0) {
      draft.strokes.push({
        selected: stroke.selected,
        hits: stroke.changedHits,
      });
    }
    draft.activeStroke = undefined;
    this.renderRegionBrushDraft();
  }

  private undoRegionBrushStroke(): void {
    const draft = this.regionBrushDraft;
    const stroke = draft?.strokes.pop();
    if (!draft || !stroke) {
      return;
    }
    for (const hit of stroke.hits) {
      if (stroke.selected) {
        draft.hits.delete(regionHitKey(hit));
      } else {
        draft.hits.set(regionHitKey(hit), hit);
      }
    }
    this.refreshRegionBrushHighlight();
    this.renderRegionBrushDraft();
  }

  private clearRegionBrushDraft(): void {
    const draft = this.regionBrushDraft;
    if (!draft) {
      return;
    }
    draft.hits.clear();
    draft.strokes = [];
    draft.activeStroke = undefined;
    this.refreshRegionBrushHighlight();
    this.renderRegionBrushDraft();
  }

  private cancelRegionBrushDraft(showNotice = true): void {
    if (!this.regionBrushDraft) {
      return;
    }
    this.regionBrushDraft = undefined;
    this.viewer.setRegionBrushInteractionActive(false);
    this.viewer.setRegionDraftMembership(undefined);
    this.hideRegionBrushCursor();
    this.renderRegionBrushDraft();
    if (showNotice) {
      this.showNotice("Point-region brush cancelled.");
    }
  }

  private finishRegionBrushDraft(): void {
    const draft = this.regionBrushDraft;
    if (!draft) {
      return;
    }
    this.finishRegionBrushStroke();
    const name = draft.name.trim();
    if (!name || draft.hits.size === 0) {
      this.showNotice("Name the region and mark at least one point, face or CAD component.", true);
      return;
    }
    try {
      const membership = this.viewer.regionMembershipFromHits([...draft.hits.values()], this.sceneKey(this.sceneSource));
      const summary = this.viewer.summarizeRegionMembership(membership);
      const region = this.engine.addRegion(summary.volume, summary.sourcePointCount, summary.eligiblePointCount, "inspect", undefined, name, membership);
      this.regionBrushDraft = undefined;
      this.viewer.setRegionBrushInteractionActive(false);
      this.viewer.setRegionDraftMembership(undefined);
      this.hideRegionBrushCursor();
      this.selectRegion(region.id);
      this.renderRegionBrushDraft();
      this.showNotice(`${region.name} saved. Its marked geometry remains highlighted.`, false, 6_000);
    } catch (error) {
      this.showNotice(error instanceof Error ? error.message : "Could not save the marked region.", true, 6_000);
    }
  }

  private renderRegionBrushDraft(): void {
    const panel = this.element<HTMLElement>("#region-brush-draft");
    const viewport = this.element("#main-viewport");
    const startButton =
      this.element<HTMLButtonElement>("#start-region-brush");
    const draft = this.regionBrushDraft;
    panel.hidden = !draft;
    startButton.setAttribute("aria-pressed", String(Boolean(draft)));
    startButton.title = draft
      ? "Cancel the active region brush"
      : "Mark points, mesh faces and CAD components";
    viewport.classList.toggle(
      "is-region-brushing",
      Boolean(draft && draft.operation !== "navigate"),
    );
    viewport.classList.toggle(
      "is-region-navigating",
      Boolean(draft && draft.operation === "navigate"),
    );
    if (!draft) {
      return;
    }

    for (const input of this.root.querySelectorAll<HTMLInputElement>("[data-region-target]")) {
      input.checked = draft.targets[input.dataset.regionTarget as "points" | "faces" | "components"];
    }
    this.element<HTMLInputElement>("#region-brush-through").checked = draft.targets.through;
    const nameInput =
      this.element<HTMLInputElement>("#region-brush-name");
    if (nameInput.value !== draft.name) {
      nameInput.value = draft.name;
    }
    this.setText(
      "#region-brush-point-count",
      (() => {
        const counts = regionMembershipCounts(this.viewer.regionMembershipFromHits([...draft.hits.values()], this.sceneKey(this.sceneSource)));
        return `${counts.points.toLocaleString()} points · ${counts.faces.toLocaleString()} faces · ${counts.components} components`;
      })(),
    );
    this.setText("#region-brush-radius-value", `${draft.radius} px`);
    this.element<HTMLInputElement>("#region-brush-radius").value =
      String(draft.radius);
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      "[data-region-brush-operation]",
    )) {
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.regionBrushOperation === draft.operation),
      );
    }
    this.element<HTMLButtonElement>(
      "#undo-region-brush-stroke",
    ).disabled = draft.strokes.length === 0;
    this.element<HTMLButtonElement>("#clear-region-brush").disabled =
      draft.hits.size === 0;
    this.element<HTMLButtonElement>("#finish-region-brush").disabled =
      draft.hits.size === 0;
    this.setText(
      "#region-brush-help",
      draft.operation === "navigate"
        ? `${this.viewer.getNavigationMode() === "walk" ? "Left-drag to look" : "Drag to orbit"} or zoom, then switch back to Add or Remove. Marked geometry stays highlighted in 3D.`
        : `${draft.operation === "add" ? "Add" : "Remove"} ${draft.targets.through ? "through the model" : "visible geometry"} with the ${draft.radius}px brush. Hidden objects stay unselected.`,
    );
    this.setText(
      "#viewport-help",
      draft.operation === "navigate"
        ? `Region brush paused · ${this.overviewNavigationHelp()}`
        : `${draft.operation === "add" ? "Add" : "Remove"} geometry · switch to Navigate to move the view`,
    );
    this.viewer.setRegionBrushInteractionActive(
      draft.operation !== "navigate",
    );
  }

  private positionRegionBrushCursor(
    clientX: number,
    clientY: number,
  ): void {
    const draft = this.regionBrushDraft;
    const cursor = this.element<HTMLElement>("#region-brush-cursor");
    if (!draft || draft.operation === "navigate") {
      cursor.hidden = true;
      return;
    }
    const bounds = this.element("#main-viewport").getBoundingClientRect();
    if (
      clientX < bounds.left ||
      clientX > bounds.right ||
      clientY < bounds.top ||
      clientY > bounds.bottom
    ) {
      cursor.hidden = true;
      return;
    }
    cursor.hidden = false;
    cursor.style.left = `${clientX - bounds.left}px`;
    cursor.style.top = `${clientY - bounds.top}px`;
    cursor.style.width = `${draft.radius * 2}px`;
    cursor.style.height = `${draft.radius * 2}px`;
  }

  private hideRegionBrushCursor(): void {
    const cursor =
      this.root.querySelector<HTMLElement>("#region-brush-cursor");
    if (cursor) {
      cursor.hidden = true;
    }
  }

  private startBoundingBoxDraft(): void {
    if (this.regionBrushDraft) {
      this.cancelRegionBrushDraft(false);
    }
    if (this.boundingBoxDraft) {
      this.cancelBoundingBoxDraft(false);
    }
    const snapshot = this.engine.snapshot();
    this.closeSceneObjectEditor();
    this.boundingBoxDraft = {
      name: `Bounding box ${snapshot.objects.length + 1}`,
      points: [],
    };
    this.element<HTMLInputElement>("#bounding-box-name").value =
      this.boundingBoxDraft.name;
    this.renderBoundingBoxDraft();
    this.showNotice(
      "Bounding-box mode active. Click exact cloud points around the object.",
      false,
      5_000,
    );
  }

  private addBoundingBoxDraftPoint(picked: ViewportPointPick): void {
    const draft = this.boundingBoxDraft;
    if (!draft) {
      return;
    }
    if (draft.points.some(({ pointId }) => pointId === picked.pointId)) {
      this.showNotice("That exact point is already in this box.");
      return;
    }
    draft.points.push({
      ...picked,
      worldPoint: [...picked.worldPoint] as Vec3,
    });
    this.renderBoundingBoxDraft();
  }

  private undoBoundingBoxDraftPoint(): void {
    const removed = this.boundingBoxDraft?.points.pop();
    if (removed) {
      this.viewer.dismissPointHighlights([removed.pointId]);
    }
    this.renderBoundingBoxDraft();
  }

  private cancelBoundingBoxDraft(showNotice = true): void {
    const pointIds =
      this.boundingBoxDraft?.points.map(({ pointId }) => pointId) ?? [];
    this.boundingBoxDraft = undefined;
    this.viewer.setDraftBoundingBox();
    this.viewer.dismissPointHighlights(pointIds);
    this.hidePointPick();
    this.renderBoundingBoxDraft();
    if (showNotice) {
      this.showNotice("Bounding box cancelled.");
    }
  }

  private finishBoundingBoxDraft(): void {
    const draft = this.boundingBoxDraft;
    const box = orientedBoundingBoxFromPoints(
      draft?.points.map(({ worldPoint }) => worldPoint) ?? [],
    );
    if (!draft || !isUsableBoundingBox(box)) {
      this.showNotice(
        "Pick at least four non-coplanar points. Eight corners give the best oriented box.",
        true,
      );
      return;
    }
    const name = draft.name.trim();
    if (!name) {
      this.showNotice("Give the object a name first.", true);
      this.element<HTMLInputElement>("#bounding-box-name").focus();
      return;
    }

    let shapeId: string | undefined;
    let objectId: string | undefined;
    try {
      const shape = this.engine.addShape("box", {
        position: box.center,
        rotation: box.rotation,
        parameters: { size: box.size },
        construction: {
          method: "manual-point-fit",
          pointIds: draft.points.map(({ pointId }) => pointId),
          points: draft.points.map(
            ({ worldPoint }) => [...worldPoint] as Vec3,
          ),
        },
      });
      shapeId = shape.id;
      this.engine.updateComponent(shape.id, {
        name: `${name} · box`,
        color: "#1595ad",
      });
      const base = this.defaultSceneObject(this.engine.snapshot());
      const object: SceneObjectState = {
        ...base,
        name,
        planningVolume: {
          kind: "obb",
          center: structuredClone(box.center),
          axes: structuredClone(box.axes),
          halfExtents: structuredClone(box.halfExtents),
        },
        assignedDroneId:
          this.engine.snapshot().selectedDroneId ??
          this.engine.getDrone().id,
        surfacePolicy: "watertight",
        validationRule:
          "The analytic box must contain the selected exact point-cloud points and match the observed object boundaries.",
        status: "in-progress",
        componentIds: [shape.id],
        notes:
          `Manual oriented box fitted from ${draft.points.length} exact point-cloud points.`,
      };
      this.engine.createObject(object);
      objectId = object.id;

      this.boundingBoxDraft = undefined;
      this.viewer.setDraftBoundingBox();
      this.hidePointPick();
      this.selectedSceneObjectId = object.id;
      this.sceneObjectEditorMode = "edit";
      this.lastSceneObjectEditorState = "";
      this.engine.setVisibility({
        sourceMesh: false,
        pointCloud: true,
        cad: true,
        residualHeatmap: false,
      });
      this.engine.selectObject(object.id);
      this.renderBoundingBoxDraft();
      this.showNotice(
        `${name} created from ${draft.points.length} exact points.`,
        false,
        5_000,
      );
    } catch (error) {
      if (objectId) {
        try {
          this.engine.deleteObject(objectId);
        } catch {
          // Keep the original creation error.
        }
      } else if (shapeId) {
        try {
          this.engine.deleteShape(shapeId);
        } catch {
          // Keep the original creation error.
        }
      }
      this.showNotice(
        error instanceof Error
          ? error.message
          : "Could not create the bounding box.",
        true,
        5_000,
      );
    }
  }

  private renderBoundingBoxDraft(): void {
    const panel = this.element<HTMLElement>("#bounding-box-draft");
    const viewport = this.element("#main-viewport");
    const draft = this.boundingBoxDraft;
    panel.hidden = !draft;
    viewport.classList.toggle("is-box-drafting", Boolean(draft));
    if (!draft) {
      const snapshot = this.engine.snapshot();
      const selectedDrone = snapshot.drones?.find(
        ({ id }) => id === snapshot.selectedDroneId,
      );
      this.setText(
        "#viewport-help",
        (snapshot.viewportMode ?? "overview") === "drone"
          ? `Following ${selectedDrone?.name ?? "Drone 01"}${selectedDrone?.focus ? " · focused" : ""} · click, drag, or scroll to navigate`
          : `Click a point for coordinates · ${this.overviewNavigationHelp()}`,
      );
      return;
    }

    const box = orientedBoundingBoxFromPoints(
      draft.points.map(({ worldPoint }) => worldPoint),
    );
    this.viewer.setDraftBoundingBox(box);
    this.setText(
      "#bounding-box-point-count",
      `${draft.points.length} point${draft.points.length === 1 ? "" : "s"}`,
    );
    this.element<HTMLButtonElement>(
      "#undo-bounding-box-point",
    ).disabled = draft.points.length === 0;
    this.element<HTMLButtonElement>(
      "#finish-bounding-box",
    ).disabled = !isUsableBoundingBox(box);
    this.setText(
      "#bounding-box-bounds",
      box
        ? `Size ${box.size.map((value) => value.toFixed(4)).join(" × ")} m · ` +
            `Rotation ${box.rotation.map((value) => `${value.toFixed(1)}°`).join(", ")}`
        : draft.points.length < 4
          ? "Pick at least four non-coplanar points; eight corners are ideal."
          : "The selected points are still coplanar. Pick points from the opposite face.",
    );
    this.setText(
      "#viewport-help",
      `Bounding box · click exact cloud points · ${this.overviewNavigationHelp()}`,
    );
  }

  private showObjectTooltip(clientX: number, clientY: number): void {
    const picked = this.viewer.pickViewportObject(clientX, clientY);
    if (!picked) {
      return;
    }
    const tooltip = this.element("#object-hover-tooltip");
    this.setText("#object-hover-name", picked.name);
    const detail = [picked.componentName, picked.deviation].filter(Boolean).join(" · ");
    this.setText("#object-hover-component", detail);
    this.element("#object-hover-component").hidden = !detail;
    tooltip.hidden = false;
    const bounds = this.element("#main-viewport").getBoundingClientRect();
    tooltip.style.left = `${Math.max(10, Math.min(clientX - bounds.left + 16, bounds.width - tooltip.offsetWidth - 10))}px`;
    tooltip.style.top = `${Math.max(10, Math.min(clientY - bounds.top + 16, bounds.height - tooltip.offsetHeight - 10))}px`;
  }

  private hideObjectTooltip(): void {
    window.clearTimeout(this.objectHoverTimer);
    this.objectHoverTimer = undefined;
    this.element("#object-hover-tooltip").hidden = true;
  }

  private showPointPick(
    clientX: number,
    clientY: number,
  ): ViewportPointPick | undefined {
    const picked = this.viewer.pickViewportPoint(clientX, clientY);
    if (!picked) {
      this.hidePointPick();
      return undefined;
    }

    this.element("#point-deviation").hidden = !picked.deviation;
    this.setText("#point-deviation", picked.deviation ?? "");
    this.setText("#point-pick-id", picked.pointId.toLocaleString());
    this.setText("#point-pick-x", picked.worldPoint[0].toFixed(6));
    this.setText("#point-pick-y", picked.worldPoint[1].toFixed(6));
    this.setText("#point-pick-z", picked.worldPoint[2].toFixed(6));

    const viewport = this.element("#main-viewport");
    const popover =
      this.element<HTMLElement>("#point-pick-popover");
    const viewportBounds = viewport.getBoundingClientRect();
    popover.hidden = false;
    const margin = 10;
    const offset = 38;
    const left = Math.min(
      Math.max(clientX - viewportBounds.left + offset, margin),
      Math.max(
        margin,
        viewportBounds.width - popover.offsetWidth - margin,
      ),
    );
    const top = Math.min(
      Math.max(clientY - viewportBounds.top + offset, margin),
      Math.max(
        margin,
        viewportBounds.height - popover.offsetHeight - margin,
      ),
    );
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    return picked;
  }

  private hidePointPick(): void {
    const popover =
      this.root.querySelector<HTMLElement>("#point-pick-popover");
    if (popover) {
      popover.hidden = true;
    }
  }

  private numberValue(selector: string): number {
    return Number(this.element<HTMLInputElement>(selector).value);
  }

  private inputValue(selector: string, value: number): void {
    this.element<HTMLInputElement>(selector).value = String(
      Number(value.toFixed(4)),
    );
  }

  private setText(selector: string, value: string): void {
    this.element(selector).textContent = value;
  }

  private format(value: number): string {
    return value.toFixed(2);
  }

  private element<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) {
      throw new Error(`Missing UI element: ${selector}`);
    }
    return element;
  }
}
