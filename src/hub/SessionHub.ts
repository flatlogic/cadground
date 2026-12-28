import { readSelectionFile, writeSceneOutput, writeSelectionAsset } from "./sceneSelectionFiles";
import { exportGlbScene, loadGlbExportSource, type GlbSource } from "../export/glbExport";
import { loadSceneAssetData } from "../clouds/loadPointCloud";
import { Mesh, type BufferGeometry } from "three";
import { scopedCadDocument, type ExportScope } from "../export/exportScope";
import { cadTriangleGroups } from "../export/sceneTriangles";
import { meshTopologyKey, objectRegionElements, regionElements, regionMembershipCounts } from "../geometry/regionMembership";
import { meshFaceTriangles } from "../geometry/meshFaceTriangles";
import { appendChatFileReferences } from "../chatAttachments";
import { isModelFile, isProjectModelPath, runtimeUploadPolicy, uploadRejection, UploadPolicyError, MAX_PROJECT_FILE_BYTES, MAX_CHAT_ATTACHMENTS, MAX_CHAT_IMAGE_BYTES, FREE_PROJECT_STORAGE_BYTES } from "../uploadPolicy";
import { hostedStorageRequest, hostedStorageStatus, workspaceFileBytes } from "./workspaceFiles";
import { CODEX_MODEL_CATALOG_ARGS } from "../codex/modelCatalog";
import { codexInvocation } from "../codex/localMode";
import { createHash, randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { transcribeAudio, VoiceInputError, VOICE_TIMEOUT_MS } from "./audioTranscription";
import { ExternalMcpAccess, parseExternalMcpContext } from "./ExternalMcpAccess";
import { ExternalMcpServer } from "../mcp/ExternalMcpServer";
import { ProjectFiles } from "../mcp/ProjectFiles";
import { ExternalResources } from "../mcp/ExternalResources";
import { assertExternalCommand } from "../mcp/ExternalPolicy";
import { BackgroundTaskAccess } from "./BackgroundTaskAccess";
import { FreeBrowserPresence } from "./FreeBrowserPresence";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { normalizeTaskViewpoint } from "./taskViewpoint";
import type { UserViewpoint } from "../core/types";
import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import {
  createReadStream,
  createWriteStream,
  type Dirent,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  link,
  lstat,
  realpath,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants as osConstants } from "node:os";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { WebSocket, WebSocketServer } from "ws";
import type {
  CameraCapture,
  MeshState,
  ObjectFinalEvidence,
  ObjectPickResult,
  OrthogonalPictureIds,
  PointGeometryAsset,
  PointHighlightEvent,
  RegionBoundaryCrossingCluster,
  RegionBoundaryCrossingFace,
  SceneObjectState,
  SpatialVolume,
} from "../core/types";
import { POINT_HIGHLIGHT_DURATION_MS } from "../core/types";
import {
  normalizeSpatialVolume,
  spatialVolumesEqual,
} from "../geometry/spatialVolume";
import {
  prepareScenePointPly,
  UnsupportedScenePointPlyError,
} from "../geometry/prepareScenePointPly";
import {
  queryCopcPointCloud,
  sampleCopcPointCloud,
  type CopcPointQuery,
} from "../geometry/queryCopcPointCloud";
import type {
  BridgeRequest,
  BridgeResponse,
  BrowserClientMessage,
  BrowserCommand,
  BrowserSceneDocument,
  BrowserScenePatchDocument,
  CompactSharedSceneState,
  SharedSceneState,
  HubBrowserMessage,
  McpToolTraceEntry,
  ObjectReconstructionGateStatus,
  PotentialSurfaceExtractionResult,
  RegistrationImageMetrics,
  RegistrationReviewInput,
  RegistrationReviewRecord,
  ReconstructionQaReport,
  ReconstructionRunState,
  ReconstructionStageState,
  ReconstructionTokenUsage,
  RelationshipReviewInput,
  RelationshipReviewRecord,
  SharedSessionSnapshot,
  SceneAtlasSummary,
  SurfaceIntegrityStatus,
  ReconstructionGateState,
} from "../bridge/protocol";
import { BROWSER_PROTOCOL_VERSION, MAX_BROWSER_MESSAGE_BYTES } from "../bridge/protocol";
import {
  convertPointCloud,
  getConversionCapabilities,
  PointCloudConversionError,
  sha256File,
} from "../conversion/convertPointCloud";
import {
  ensureBuiltinCopc,
  upgradeLasConversionToCopc,
} from "../conversion/ensureCopc";
import {
  safeUploadFilename,
  inspectPly,
  SUPPORTED_POINT_CLOUD_INPUT_EXTENSIONS,
} from "../conversion/inspectSource";
import type {
  PointCloudConversionCatalogEntry,
  PointCloudConversionManifest,
  PointCloudConversionResult,
} from "../conversion/types";
import { MAX_POINT_CLOUD_UPLOAD_BYTES } from "../conversion/types";
import { MAX_FILE_PREVIEW_BYTES } from "../workspaceFiles";
import {
  deleteWorkspaceFile,
  listWorkspaceFiles,
  resolveWorkspaceFile,
  resolveWorkspacePath,
  WorkspaceFileError,
} from "./workspaceFiles";
import { ADDITIONAL_DEMO_SCENES, DEMO_SCENES, demoSceneById } from "../demoScenes";
import { prepareProjectDemo, readProjectDemo, type ProjectSetup, type PreparedProjectDemo } from "./projectSetup";
import {
  exportCadScene,
  type CadExportFormat,
} from "../export/cadExport";
import { runPoissonReconstruction } from "../poisson/runPoisson";
import type {
  PoissonMeshAsset,
  PoissonReconstructionControls,
} from "../poisson/types";
import {
  createSceneExport,
  parseSceneExport,
  serializeSceneExport,
} from "../persistence/sceneExchange";
import {
  analyzeRelationships,
  type PotentialRelationship,
} from "../validation/relationships";
import { objectGeometrySignature } from "../validation/objectGeometrySignature";
import {
  extractObjectSurface,
  type ObjectSurfaceExtractionInput,
  type ObjectSurfaceExtractor,
} from "../extraction/objectSurfaceExtraction";
import {
  createSceneAtlas,
  observeSceneAtlas,
  sceneAtlasSummary as summarizeSceneAtlas,
  type SceneAtlasState,
} from "../geometry/sceneAtlasCoverage";
import { spatialVolumeFromPoints } from "../geometry/manualBoundingBox";
import {
  DEFAULT_WORKSPACE_ID,
  normalizeWorkspaceId,
} from "../workspaces";
import {
  sceneKeyFromUrlValue,
  sceneSourceKey,
  sceneUrlValue,
} from "../sceneIdentity";
import { CodexConversationService } from "../codex/CodexConversationService";
import { chatProviders, hostedChatModels, isChatProvider, type ChatProvider, type ChatSettings } from "../codex/chatProviders";
import { ChatSubmissionConflict } from "../codex/ChatSubmissions";
import type {
  CodexRequestId,
  CodexStreamEvent,
} from "../codex/types";
import { ReconstructionRunArchive } from "./ReconstructionRunArchive";
import type { ManagedChromium } from "./ManagedChromium";

export type ManagedRenderer = Pick<ManagedChromium, "ensure" | "authenticates" | "stop">;
export interface ManagedTaskEngineContext {
  scan: { id: string; conversion: PointCloudConversionResult };
  service: () => CodexConversationService;
  authorize: () => Promise<void>;
  prepare: () => Promise<void>;
  setCommandToken: (token: string | undefined) => void;
  verifyQuiescent: () => Promise<void>;
}

interface BrowserConnection {
  socket: WebSocket;
  connectedSequence: number;
  pageId?: string;
  protocolVersion?: number;
  sceneKey?: string;
  scenePinned?: boolean;
  role: "user" | "managed";
  managedToken?: string;
}

interface PendingCall {
  socket: WebSocket;
  command: BrowserCommand;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  externalToken?: string;
}

interface SharedCloud {
  path: string;
  name: string;
}

interface SharedConversion {
  manifest: PointCloudConversionManifest;
  outputDirectory: string;
  manifestPath: string;
}

const compressScene = promisify(gzip);
const decompressScene = promisify(gunzip);

async function readSceneFile(path: string): Promise<string> {
  if (path.endsWith(".gz")) {
    const bytes = await decompressScene(await readFile(path), { maxOutputLength: MAX_BROWSER_MESSAGE_BYTES * 2 });
    return bytes.toString("utf8");
  }
  return readFile(path, "utf8");
}

function quotaExceeded(error: unknown): boolean {
  const failure = error as NodeJS.ErrnoException;
  return failure.code === "EDQUOT" || failure.errno === -osConstants.errno.EDQUOT;
}

interface ConversionUpload {
  id: string;
  name: string;
  path: string;
  uploadDirectory: string;
  outputDirectory: string;
  maxPreviewPoints?: number;
}

interface SharedMeshAsset {
  path: string;
  descriptor: PoissonMeshAsset;
}

class PointCloudUploadTooLargeError extends Error {}

class ProjectFileUploadTooLargeError extends Error {}

const MAX_TRACE_EVENTS = 80;
const MAX_PICTURES = 300;
const MAX_VALIDATION_REVIEWS = 200;
const MAX_COMMAND_BYTES = 32 * 1024 * 1024;
const MAX_CODEX_TEXT = 8_000;
const MAX_CODEX_CHAT_MESSAGE = 64_000;
const MAX_RECONSTRUCTION_INSTRUCTIONS = 4_000;
const MAX_QA_DEPTH = 10;
const MAX_POISSON_POINTS = 2_000_000;
const MAX_GEOMETRY_ASSET_BYTES = 2 * 1024 * 1024 * 1024;
const REGISTRATION_PIXEL_DIFFERENCE = 14;
const REGISTRATION_DILATION_RADIUS = 6;
const CODEX_MODEL = (!process.env.CADGROUND_FREE_ORGANIZATION_ID && process.env.CADGROUND_CODEX_MODEL?.trim())
  || hostedChatModels(process.env).defaultModel;
const CODEX_REASONING_EFFORT = process.env.CADGROUND_LOCAL_MODE === "1" ? process.env.CADGROUND_CODEX_REASONING_EFFORT ?? "medium" : "xhigh";
const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const QA_REPORT_SCHEMA_PATH = fileURLToPath(
  new URL(
    "../../.agents/skills/cadground-reconstruction-qa/qa-report.schema.json",
    import.meta.url,
  ),
);
const ARTIFACT_ROOT = resolve(process.env.CADGROUND_DATA_DIR ?? PROJECT_ROOT, "artifacts");
const DEFAULT_CLOUD_ROOT = resolve(ARTIFACT_ROOT, "session-clouds");
const DEFAULT_CONVERSION_ROOT = resolve(ARTIFACT_ROOT, "conversions");
const DEFAULT_BUILTIN_CONVERSION_ROOT = resolve(ARTIFACT_ROOT, "builtin-conversions");
const DEFAULT_POISSON_ROOT = resolve(ARTIFACT_ROOT, "poisson");
const DEFAULT_GEOMETRY_ROOT = resolve(ARTIFACT_ROOT, "mcp", "geometry");
const DEFAULT_RECONSTRUCTION_ROOT = resolve(ARTIFACT_ROOT, "reconstructions");
export const DEFAULT_WORKSPACE_STATE_ROOT = fileURLToPath(
  new URL("../../data/local/cadground/workspaces/", import.meta.url),
);
const POISSON_COMMAND_TIMEOUT_MS = 11 * 60 * 1_000;
const FIT_COMMAND_TIMEOUT_MS = 2 * 60 * 1_000;
const RECONSTRUCTION_PROMPT = `
Perform the requested reconstruction in the point cloud already selected in
the live CADground scene. Choose and follow only the applicable CADground
skills available under .agents/skills/.

The CADground MCP server and its tools are already attached to this Codex
process. Call the CADground MCP tools directly. Never search for an MCP
transport, inspect MCP or hub source code, write a custom MCP client, or use
the shell to operate CADground.
`.trim();

const reconstructionPrompt = (
  instructions?: string,
  archive?: ReconstructionRunArchive,
): string => {
  const prompt = instructions
    ? `${RECONSTRUCTION_PROMPT}

## Human-provided reconstruction instructions

${instructions}`
    : RECONSTRUCTION_PROMPT;
  return archive
    ? `${prompt}

## Durable run folder

CADground is preserving this run under ${archive.directory}.
Write the final reconstruction report to ${archive.reportPath}. CADground
automatically saves scene state, tool calls, pictures, reviews, and referenced
geometry there; do not delete or overwrite those artifacts.`
    : prompt;
};

const qaPrompt = (
  round: number,
  modelRevision: number,
): string =>
  `
Independently audit the current CADground reconstruction.
Choose and follow only the applicable CADground skills available under
.agents/skills/.

This is QA round ${round}. Audit model revision ${modelRevision}. Use the live
CADground scene as the only source of truth. Do not read the builder report,
Codex trace, or prior QA reports. Survey the point cloud before reading the
scene object list. CADground enforces geometry-read-only access for this stage.

Return only the structured QA report required by the supplied output schema.
`.trim();

const repairPrompt = (
  round: number,
  qa: ReconstructionQaReport,
  qualityGate: ReconstructionRunState["qualityGate"],
  instructions?: string,
): string =>
  `
Continue the current CADground reconstruction. Choose and follow only the
applicable CADground skills available under .agents/skills/. Preserve the
original requested scope.

Independent QA round ${round} rejected the candidate reconstruction. Repair
every supported finding below. Preserve correct geometry, reopen affected
objects before editing them, create missing objects in the existing object
list, and rerun every invalidated registration, topology, relationship, and
residual gate. Do not reset or replace the scene.

## Independent QA report

${JSON.stringify(qa, null, 2)}

## Deterministic quality gate

${JSON.stringify(qualityGate, null, 2)}
${
  instructions
    ? `

## Human-provided reconstruction context

${instructions}`
    : ""
}
`.trim();

export type ProcessLauncher = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;

const launchProcess: ProcessLauncher = (command, args, options) =>
  spawn(command, args, options);

export interface ManagedWorkspaceState {
  workspaceId: string;
  protocolVersion: number;
  browserCount: number;
  rendererMode: "user" | "managed";
  revision: number;
  activeSceneKey?: string;
  sceneCount: number;
  source?: BrowserSceneDocument["source"];
  pointCloudName?: string;
  modelRevision?: number;
  reconstruction?: Pick<
    ReconstructionRunState,
    "id" | "status" | "message" | "updatedAt"
  >;
}

// A model scene uses the original filename in its URL. Even a valid filename can
// exceed the disk component limit after URL encoding, particularly for Unicode.
const sceneStorageId = (source: BrowserSceneDocument["source"]): string => {
  const directory = `${source.kind}--${encodeURIComponent(source.id).replaceAll(".", "%2E")}`;
  if (source.kind === "model" && directory.length > 255) {
    return `model--${createHash("sha256").update(source.id).digest("hex")}`;
  }
  return directory;
};

export class SessionHub {
  private managedRenderer?: ManagedRenderer;
  private taskAccess?: BackgroundTaskAccess;
  private managedTaskWorker?: { verify: () => Promise<void>; launch: ProcessLauncher; sceneKey: string };
  private externalMcp?: ExternalMcpServer;
  private externalGatewayOrigin?: string;
  private externalFetch?: typeof fetch;
  private externalCheckMs?: number;
  private readonly externalRequests = new Map<string, ExternalMcpAccess>();
  private externalLease?: { access: ExternalMcpAccess; sceneKey: string; cancel: () => void; stopping?: Promise<void> };
  private taskViewpoint?: UserViewpoint;
  private taskCommandToken?: string;
  private taskStopping = false;
  private stopping = false;
  private preparingManagedWork = 0;
  private executingCommands = 0;
  private backgroundJobs = 0;
  private voiceTranscriptionBusy = false;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly workspaceId: string;
  private readonly server: Server;
  private readonly webSockets: WebSocketServer;
  private readonly browsers = new Set<BrowserConnection>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly sharedClouds = new Map<string, SharedCloud>();
  private readonly sharedConversions = new Map<string, SharedConversion>();
  private readonly sharedMeshAssets = new Map<string, SharedMeshAsset>();
  private readonly meshBoundsCache = new WeakMap<
    MeshState["vertices"],
    { min: [number, number, number]; max: [number, number, number] }
  >();
  private readonly traces: McpToolTraceEntry[] = [];
  private readonly pictures: CameraCapture[] = [];
  private sceneAtlas?: SceneAtlasState;
  private readonly registrationReviews: RegistrationReviewRecord[] = [];
  private readonly relationshipReviews: RelationshipReviewRecord[] = [];
  private readonly pictureRenderers = new Map<string, WebSocket>();
  private readonly processLauncher: ProcessLauncher;
  private session?: SharedSessionSnapshot;
  private activeSceneKey?: string;
  private readonly sceneSessions = new Map<
    string,
    SharedSessionSnapshot
  >();
  private serializedSessionDocument?: string;
  private reconstruction?: ReconstructionRunState;
  private reconstructionProcess?: ChildProcess;
  private reconstructionArchive?: ReconstructionRunArchive;
  private reconstructionLineBuffer = "";
  private reconstructionStageMessage = "";
  private reconstructionBuilderSessionId?: string;
  private reconstructionErrorText = "";
  private reconstructionFailureMessage?: string;
  private reconstructionStopRequested = false;
  private reconstructionStopTimer?: NodeJS.Timeout;
  private poissonAbort?: AbortController;
  private poissonOwner?: ExternalMcpAccess;
  private poissonDone?: Promise<void>;
  private nextBrowserSequence = 1;
  private listeningPort: number;
  private readonly cloudRoot: string;
  private readonly conversionRoot: string;
  private readonly builtinConversionRoot: string;
  private readonly poissonRoot: string;
  private readonly geometryRoot: string;
  private readonly reconstructionRoot?: string;
  private readonly workspaceStateRoot?: string;
  private readonly projectRoot: string;
  private readonly projectFilesRoot: string;
  private readonly projectOutputsRoot: string;
  private readonly projectConversionRoot: string;
  private readonly objectSurfaceExtractor: ObjectSurfaceExtractor;
  private readonly surfaceExtractionJobs = new Map<string, Map<AbortController, Promise<unknown>>>();
  private readonly freeBrowserPresence = new FreeBrowserPresence(async (sceneKey) => {
    if (!this.managedRenderer) {
      const jobs = this.surfaceExtractionJobs.get(sceneKey);
      for (const controller of jobs?.keys() ?? []) {
        controller.abort(new Error("Object surface extraction stopped because the Free editor disconnected."));
      }
      await Promise.all([
        ...Object.keys(chatProviders).map(provider =>
          this.codexConversationServices.get(provider === "codex" ? sceneKey : `${provider}:${sceneKey}`)?.stopForBrowserDisconnect()),
        Promise.all([...(jobs ?? [])].map(([controller, done]) => done.catch(error => {
          if (error !== controller.signal.reason) throw error;
        }))),
      ]);
    }
  });
  private readonly codexConversationServices = new Map<
    string,
    CodexConversationService
  >();
  private readonly modelPreparations = new Map<string, Promise<SharedSessionSnapshot>>();
  private readonly pendingSessionSaves = new Map<
    string,
    SharedSessionSnapshot
  >();
  private readonly checkpointModelRevisions = new Map<string, number>();
  private readonly scenePointAssetPreparations = new Map<
    string,
    Promise<PointGeometryAsset>
  >();
  private readonly conversionUpgrades = new Map<
    string,
    Promise<PointCloudConversionResult>
  >();
  private sessionSaveQueued = false;
  private sessionSavePromise = Promise.resolve();
  private atlasSavePromise = Promise.resolve();
  private contactSheetPromise = Promise.resolve();
  private managedInitialized = false;
  private projectDemo?: PreparedProjectDemo;
  private projectSetupPromise?: Promise<PreparedProjectDemo>;
  private projectWrites = 0;
  private readonly publicAssetRoot: string;
  private readonly demoLibraryRoot: string;
  private readonly uploadPolicy = runtimeUploadPolicy(process.env);
  private reservedUploadBytes = 0;
  private readonly storageSocket = process.env.CADGROUND_STORAGE_SOCKET;
  private uploadStorageRevision = 0;

  constructor(
    host = "127.0.0.1",
    port = 5_174,
    cloudRoot = DEFAULT_CLOUD_ROOT,
    processLauncher: ProcessLauncher = launchProcess,
    conversionRoot = DEFAULT_CONVERSION_ROOT,
    poissonRoot = DEFAULT_POISSON_ROOT,
    geometryRoot = DEFAULT_GEOMETRY_ROOT,
    reconstructionRoot = port === 0
      ? undefined
      : DEFAULT_RECONSTRUCTION_ROOT,
    workspaceId = DEFAULT_WORKSPACE_ID,
    workspaceStateRoot =
      port === 0
        ? undefined
        : resolve(
            DEFAULT_WORKSPACE_STATE_ROOT,
            normalizeWorkspaceId(workspaceId),
          ),
    objectSurfaceExtractor: ObjectSurfaceExtractor =
      extractObjectSurface,
    builtinConversionRoot = DEFAULT_BUILTIN_CONVERSION_ROOT,
    publicAssetRoot = process.env.CADGROUND_ASSET_ROOT ?? fileURLToPath(new URL("../../", import.meta.url)),
    demoLibraryRoot = process.env.CADGROUND_DEMO_LIBRARY_ROOT ?? "/opt/cadground/scenes",
  ) {
    this.host = host;
    this.requestedPort = port;
    this.listeningPort = port;
    this.workspaceId = normalizeWorkspaceId(workspaceId);
    this.cloudRoot = cloudRoot;
    this.conversionRoot = conversionRoot;
    this.builtinConversionRoot = builtinConversionRoot;
    this.publicAssetRoot = publicAssetRoot;
    this.demoLibraryRoot = demoLibraryRoot;
    this.poissonRoot = poissonRoot;
    this.geometryRoot = geometryRoot;
    this.reconstructionRoot = reconstructionRoot;
    this.workspaceStateRoot = workspaceStateRoot;
    this.projectRoot = workspaceStateRoot
      ? resolve(workspaceStateRoot, "project")
      : resolve(conversionRoot, ".project");
    this.projectFilesRoot = resolve(this.projectRoot, "files");
    this.projectOutputsRoot = resolve(this.projectRoot, "outputs");
    this.projectConversionRoot = workspaceStateRoot
      ? resolve(this.projectRoot, ".cadground", "conversions")
      : conversionRoot;
    this.objectSurfaceExtractor = objectSurfaceExtractor;
    this.processLauncher = processLauncher;
    // Node's five-minute body deadline aborts large uploads before conversion.
    // Keep header reception bounded separately from the upload body.
    this.server = createServer({ requestTimeout: 20 * 60_000, headersTimeout: 60_000 }, (request, response) => {
      void this.handleHttp(request, response);
    });
    this.webSockets = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_BROWSER_MESSAGE_BYTES,
    });

    this.server.on("upgrade", (request, socket, head) => {
      const pathname = new URL(request.url ?? "/", this.origin).pathname;
      if (pathname !== "/ws" || !this.isAllowedBrowserOrigin(request)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      this.webSockets.handleUpgrade(request, socket, head, (webSocket) => {
        this.webSockets.emit("connection", webSocket, request);
      });
    });
    this.webSockets.on("connection", (socket) => {
      this.attachBrowser(socket);
    });
  }

  static createManaged(
    host: string,
    port: number,
    workspaceId: string,
    workspaceStateRoot =
      port === 0 ? undefined : DEFAULT_WORKSPACE_STATE_ROOT,
  ): SessionHub {
    const id = normalizeWorkspaceId(workspaceId);
    const scopedRoot = (root: string): string =>
      id === DEFAULT_WORKSPACE_ID
        ? root
        : resolve(root, "workspaces", id);
    return new SessionHub(
      host,
      port,
      scopedRoot(DEFAULT_CLOUD_ROOT),
      launchProcess,
      scopedRoot(DEFAULT_CONVERSION_ROOT),
      scopedRoot(DEFAULT_POISSON_ROOT),
      scopedRoot(DEFAULT_GEOMETRY_ROOT),
      port === 0 ? undefined : DEFAULT_RECONSTRUCTION_ROOT,
      id,
      workspaceStateRoot
        ? resolve(workspaceStateRoot, id)
        : undefined,
    );
  }

  get origin(): string {
    return `http://${this.host}:${this.listeningPort}`;
  }

  get browserCount(): number {
    return this.currentRenderers().length;
  }

  setManagedRenderer(renderer: ManagedRenderer): void {
    if (this.managedRenderer) {
      throw new Error("The managed renderer is already configured.");
    }
    this.managedRenderer = renderer;
  }

  /**
   * Opt-in server entry point for an ISOLATED Company/conversation worker.
   * The caller owns the separate capability and actual OS/container boundary.
   * No browser/Cloud JWT can configure this method. Never expose the raw Hub.
   */
  createManagedTaskEngine<T>(options: {
    scan: ManagedTaskEngineContext["scan"];
    createEngine: (context: ManagedTaskEngineContext) => T;
    authorize: () => Promise<void>;
    verifyIsolation: () => Promise<void>;
    launch: ProcessLauncher;
    environment: Record<string, string>;
  }): T {
    if (!this.managedRenderer || !this.workspaceStateRoot || this.taskAccess || this.externalMcp || this.managedTaskWorker || this.codexConversationServices.size) {
      throw new Error("Hosted tasks require an unused, dedicated managed SessionHub.");
    }
    if (process.env.CADGROUND_BROWSER_MODE !== "managed" || process.env.CADGROUND_LOCAL_MODE === "1") {
      throw new Error("Hosted tasks require a managed worker process, never a local/editor process.");
    }
    const environment = { ...options.environment };
    // Explicit clean environment, not process.env. The parent launcher must
    // also isolate the Hub/renderer and all non-Codex helpers at the OS boundary.
    const allowed = new Set(["PATH", "HOME", "CODEX_HOME", "LANG", "TMPDIR", "PROJECT_UUID", "CADGROUND_ORGANIZATION_ID", "CADGROUND_ORGANIZATION_SIGNATURE", "CADGROUND_HUB_PORT", "CADGROUND_PDAL", "CADGROUND_WORKSPACE_ROOT", "CADGROUND_POISSON_PYTHON", "CADGROUND_RECONSTRUCTION_PYTHON", "CADGROUND_POLYFIT_BINARY"]);
    if (Object.keys(environment).some(key => !allowed.has(key)) || !environment.PATH || !isAbsolute(environment.HOME ?? "") || !isAbsolute(environment.CODEX_HOME ?? "")) {
      throw new Error("Hosted workers require an explicit clean environment and private HOME/CODEX_HOME.");
    }
    const sceneKey = sceneSourceKey({ kind: "shared-file", id: options.scan.id, name: options.scan.conversion.previewName ?? "scan" });
    const verify = async (): Promise<void> => { await options.authorize(); await options.verifyIsolation(); };
    const launch: ProcessLauncher = (command, args, spawnOptions) => {
      const dynamic = spawnOptions.env ?? {};
      return options.launch(command, args, { ...spawnOptions, env: {
        ...environment, CADGROUND_BROWSER_MODE: "managed",
        CADGROUND_MCP_ROOT: PROJECT_ROOT, CADGROUND_WORKSPACE_ID: this.workspaceId,
        CADGROUND_SCENE_ID: `upload:${options.scan.id}`,
        CADGROUND_TASK_COMMAND_TOKEN: dynamic.CADGROUND_TASK_COMMAND_TOKEN,
      } });
    };
    this.managedTaskWorker = { verify, launch, sceneKey };
    return options.createEngine({
      scan: options.scan, authorize: verify,
      setCommandToken: token => { this.taskCommandToken = token; },
      verifyQuiescent: async () => {
        if (this.hasActiveWork) throw new Error("Hosted task still owns background work; completion/cancellation is unconfirmed.");
      },
      service: () => this.codexConversationService(),
      prepare: async () => {
        const scan = options.scan, result = scan.conversion;
        await verify();
        if (result.manifest.status !== "ready" || !result.previewPath || !result.previewName || !result.manifest.preview) {
          throw new Error("Hosted analysis requires an actually converted, renderable scan.");
        }
        const preview = await realpath(result.previewPath);
        const conversion = await realpath(this.conversionRoot);
        if (!preview.startsWith(conversion + sep) || !(await stat(preview)).isFile()) throw new Error("Prepared scan is outside this worker's conversion storage.");
        this.registerConversion(scan.id, result);
        await this.managedRenderer!.ensure(`upload:${scan.id}`);
        await verify();
        if (this.activeSceneKey !== sceneKey || !this.session || this.session.document.source.kind !== "shared-file") {
          throw new Error("The managed renderer did not load the prepared scan.");
        }
        // Real camera and calibration, supplied by Chromium. No human viewport
        // is fabricated; hosted viewpoint replies are labelled saved-scene.
        await this.call({ type: "viewport.getUserViewpoint", args: { includePicture: false } }, 15_000, sceneKey);
      },
    });
  }

  setManagedTaskAccess(origin: string, fetchRequest?: typeof fetch, checkMs?: number): void {
    if (this.managedTaskWorker || this.taskAccess || !this.managedRenderer) throw new Error("Configure Pro task authorization once, after its managed renderer.");
    this.taskAccess = new BackgroundTaskAccess({
      origin, fetchRequest, checkMs, isBusy: () => this.hasInternalWork,
      onFinish: async () => {
        const stops = await Promise.allSettled([...this.codexConversationServices.values()].map((service) => service.finishAuthorizedTask()));
        this.taskCommandToken = undefined;
        this.taskViewpoint = undefined;
        const failures = stops.filter((result) => result.status === "rejected");
        if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Pro AI task completion cleanup failed.");
      },
      onRevoke: async (error) => {
        this.taskStopping = true;
        this.taskViewpoint = undefined;
        this.taskCommandToken = undefined;
        for (const pending of this.pendingCalls.values()) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.pendingCalls.clear();
        this.poissonAbort?.abort();
        if (this.reconstructionProcess && this.reconstruction && ["running", "paused"].includes(this.reconstruction.status)) {
          this.controlReconstruction("stop");
        }
        const stops = await Promise.allSettled([
          ...[...this.codexConversationServices.values()].map((service) => service.stopForAccessLoss(error.message)),
          this.managedRenderer!.stop(),
        ]);
        const failures = stops.filter((result) => result.status === "rejected");
        if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Pro task access revocation failed.");
        this.taskStopping = false;
      },
    });
  }

  setExternalMcpAccess(origin: string, fetchRequest?: typeof fetch, checkMs?: number): void {
    if (this.managedTaskWorker || !this.managedRenderer || this.externalMcp) throw new Error("Configure external MCP once on a managed Pro renderer.");
    this.externalGatewayOrigin = origin;
    this.externalFetch = fetchRequest;
    this.externalCheckMs = checkMs;
    this.externalMcp = new ExternalMcpServer(new ExternalResources([
      resolve(fileURLToPath(new URL("../../", import.meta.url)), "artifacts", "mcp", "captures"),
      resolve(fileURLToPath(new URL("../../", import.meta.url)), "artifacts", "mcp", "reconstruction"),
      this.projectOutputsRoot,
      this.geometryRoot,
    ]), new ProjectFiles(this.projectRoot), () => {
      if (this.stopping || this.projectSetupPromise) throw new WorkspaceFileError(409, "Project setup or shutdown is in progress. Retry after it finishes.");
      this.projectWrites++;
      return () => { this.projectWrites--; };
    });
  }

  private async acquireExternalScene(access: ExternalMcpAccess, sceneId: string): Promise<void> {
    access.signal.throwIfAborted();
    if (this.externalLease?.access === access) return;
    if (this.externalLease || this.hasActiveWork || this.poissonDone || this.taskStopping) throw new Error("CADground is busy with another AI task. Try again when it finishes.");
    if (!this.activeSceneKey || !this.session) throw new Error("Open or upload a project scene before connecting external AI.");
    if (sceneUrlValue(this.session.document.source) !== sceneId) throw new Error("The project scene changed while external AI was starting. Retry the request.");
    const lease = { access, sceneKey: this.activeSceneKey, cancel: () => {}, stopping: undefined as Promise<void> | undefined };
    lease.cancel = () => {
      for (const [id, pending] of this.pendingCalls) {
        if (pending.externalToken === access.token) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(id);
          pending.reject(new Error("External MCP command was cancelled."));
        }
      }
      // The lease excluded all internal work before starting this renderer/job.
      if (this.poissonOwner === access) this.poissonAbort?.abort();
      lease.stopping = Promise.all([this.managedRenderer!.stop(), this.poissonOwner === access ? this.poissonDone : undefined]).then(() => undefined);
      void lease.stopping.catch((error) => console.error("External MCP renderer cancellation failed:", error));
    };
    this.externalLease = lease;
    access.signal.addEventListener("abort", lease.cancel, { once: true });
    await this.taskAccess!.finishIdle();
    await this.ensureManagedRenderer(lease.sceneKey);
    access.signal.throwIfAborted();
  }

  private async releaseExternalScene(access: ExternalMcpAccess): Promise<void> {
    const lease = this.externalLease;
    if (lease?.access !== access) return;
    access.signal.removeEventListener("abort", lease.cancel);
    try { await lease.stopping; }
    finally { if (this.externalLease === lease) this.externalLease = undefined; }
  }

  private async handleExternalMcp(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (!this.externalMcp || !this.externalGatewayOrigin || this.workspaceId !== DEFAULT_WORKSPACE_ID) {
      this.sendJson(response, 404, { ok: false, error: "External MCP is not enabled on this Pro runtime." });
      return;
    }
    const forbidden = Object.keys(request.headers).some((name) => ["origin", "referer", "cookie", "authorization", "forwarded"].includes(name) || name.startsWith("x-forwarded-") || name.startsWith("sec-fetch-") || (name.startsWith("x-cadground-") && !["x-cadground-external-mcp-token", "x-cadground-mcp-context"].includes(name)));
    if (forbidden || url.search || !["POST", "GET", "DELETE"].includes(request.method ?? "")) {
      this.sendJson(response, 403, { ok: false, error: "External MCP requires the private CADground Cloud gateway." });
      return;
    }
    const token = request.headers["x-cadground-external-mcp-token"];
    const encoded = request.headers["x-cadground-mcp-context"];
    let access: ExternalMcpAccess;
    try {
      if (typeof token !== "string" || typeof encoded !== "string" || encoded.length > 8192) throw new Error("Missing external MCP binding.");
      if (this.externalRequests.has(token)) throw new Error("External MCP request grant was already used.");
      const context = parseExternalMcpContext(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
      access = new ExternalMcpAccess(token, context, this.externalGatewayOrigin, this.externalFetch, this.externalCheckMs);
      await access.begin();
    } catch {
      this.sendJson(response, 403, { ok: false, error: "External MCP project access could not be confirmed." });
      return;
    }
    if (this.externalRequests.has(access.token)) {
      await access.close();
      this.sendJson(response, 409, { ok: false, error: "External MCP request grant was already used." });
      return;
    }
    this.externalRequests.set(access.token, access);
    const sceneId = this.session ? sceneUrlValue(this.session.document.source) : "unopened";
    try {
      await this.externalMcp.handle(request, response, {
        access, sceneId,
        hubPort: Number(new URL(request.headers.host ? `http://${request.headers.host}` : this.origin).port),
        acquire: () => this.acquireExternalScene(access, sceneId), release: () => this.releaseExternalScene(access),
      });
    } finally { this.externalRequests.delete(access.token); access.cancel(); await access.close(); }
  }

  private async prepareManagedTask(request: IncomingMessage, viewpoint: unknown, sceneKey: string | undefined, busy: boolean): Promise<void> {
    if (!this.managedRenderer) return;
    if (this.externalLease) throw new Error("CADground is busy with an external AI request. Try again when it finishes.");
    if (!this.taskAccess || this.taskStopping) throw new Error("Pro AI task authorization is unavailable.");
    if (!sceneKey) throw new Error("Open a project scene before starting a Pro AI task.");
    if (this.activeSceneKey !== sceneKey) throw new Error("The project scene changed while the AI request was being prepared. Send the task again.");
    const snapshot = normalizeTaskViewpoint(viewpoint, sceneKey);
    await this.taskAccess.begin(request.headers["x-cadground-task-token"], busy);
    this.taskViewpoint = snapshot.viewpoint;
    this.taskCommandToken = randomBytes(32).toString("hex");
    try {
      await this.codexConversationService().beginAuthorizedTask(this.taskCommandToken);
      await this.ensureManagedRenderer(sceneKey);
    } catch (error) {
      await this.taskAccess.release();
      throw error;
    }
  }

  private get hasInternalWork(): boolean {
    return (!this.externalLease && (this.preparingManagedWork > 0 || this.executingCommands > 0)) ||
      this.backgroundJobs > 0 || [...this.pendingCalls.values()].some((pending) => !pending.externalToken) ||
      this.isReconstructionActive() || [...this.codexConversationServices.values()].some((service) => service.hasActiveTurns);
  }

  get hasActiveWork(): boolean {
    return this.externalLease !== undefined || this.preparingManagedWork > 0 || this.executingCommands > 0 || this.backgroundJobs > 0 || this.pendingCalls.size > 0 ||
      this.isReconstructionActive() ||
      [...this.codexConversationServices.values()].some((service) => service.hasActiveTurns);
  }

  private async ensureManagedRenderer(expectedSceneKey = this.activeSceneKey): Promise<void> {
    if (this.stopping) {
      throw new Error("The CADground session hub is stopping.");
    }
    if (!this.managedRenderer) {
      return;
    }
    if (this.managedTaskWorker) {
      await this.managedTaskWorker.verify();
      if (!this.session || this.activeSceneKey !== this.managedTaskWorker.sceneKey || expectedSceneKey !== this.managedTaskWorker.sceneKey) {
        throw new Error("Hosted command belongs to a different worker scene.");
      }
      await this.managedRenderer.ensure(sceneUrlValue(this.session.document.source));
      await this.managedTaskWorker.verify();
      return;
    }
    if (!this.taskAccess || this.taskStopping) throw new Error("Pro AI task authorization is unavailable.");
    const external = this.externalLease;
    external?.access.signal.throwIfAborted();
    const task = external ?? this.taskAccess.assertActive();
    if (!this.session) {
      throw new Error("Open a project scene before starting the managed renderer.");
    }
    if (this.activeSceneKey !== expectedSceneKey) {
      throw new Error("The project scene changed while the AI request was being prepared. Send the task again.");
    }
    const sceneKey = this.activeSceneKey;
    const ready = this.managedRenderer.ensure(sceneUrlValue(this.session.document.source));
    this.preparingManagedWork++;
    try {
      await ready;
      if (this.stopping) {
        throw new Error("The CADground session hub stopped while its renderer was starting.");
      }
      if (this.activeSceneKey !== sceneKey) {
        throw new Error("The project scene changed while the managed renderer was starting.");
      }
      if (external) {
        external.access.signal.throwIfAborted();
        if (this.externalLease !== task) throw new Error("External MCP renderer authorization changed.");
      } else if (this.taskAccess.assertActive() !== task) throw new Error("The Pro AI task changed while its renderer was starting.");
    } finally {
      this.preparingManagedWork--;
    }
  }

  get managedState(): ManagedWorkspaceState {
    const scene = this.session?.document.scene;
    const reconstruction = this.reconstruction;
    return {
      workspaceId: this.workspaceId,
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      browserCount: this.browserCount,
      rendererMode: this.managedRenderer ? "managed" : "user",
      revision: this.session?.revision ?? 0,
      activeSceneKey: this.activeSceneKey,
      sceneCount: this.sceneSessions.size,
      source: this.session
        ? structuredClone(this.session.document.source)
        : undefined,
      pointCloudName: scene?.pointCloud.name,
      modelRevision: scene?.modelRevision,
      reconstruction: reconstruction
        ? {
            id: reconstruction.id,
            status: reconstruction.status,
            message: reconstruction.message,
            updatedAt: reconstruction.updatedAt,
          }
        : undefined,
    };
  }

  private currentRenderers(): BrowserConnection[] {
    const byPage = new Map<string, BrowserConnection>();
    for (const browser of this.browsers) {
      const { pageId, protocolVersion, socket } = browser;
      if (
        pageId === undefined ||
        protocolVersion !== BROWSER_PROTOCOL_VERSION ||
        (this.activeSceneKey !== undefined &&
          browser.sceneKey !== this.activeSceneKey) ||
        socket.readyState !== WebSocket.OPEN
      ) {
        continue;
      }
      if (browser.role === "managed" &&
          !this.managedRenderer?.authenticates(browser.managedToken, sceneUrlValue(this.session!.document.source))) {
        continue;
      }
      byPage.set(`${browser.role}:${pageId}`, browser);
    }
    return [...byPage.values()].sort(
      (left, right) =>
        left.connectedSequence - right.connectedSequence,
    );
  }

  async start(): Promise<void> {
    await this.initializeManaged();
    await new Promise<void>((resolveStart, rejectStart) => {
      const onError = (error: Error): void => {
        this.server.off("listening", onListening);
        rejectStart(error);
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        const address = this.server.address() as AddressInfo;
        this.listeningPort = address.port;
        resolveStart();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.requestedPort, this.host);
    });
  }

  async stop(): Promise<void> {
    await this.stopManaged();

    await new Promise<void>((resolveClose) => {
      this.webSockets.close(() => resolveClose());
    });
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolveClose, rejectClose) => {
      this.server.close((error) => {
        if (error) {
          rejectClose(error);
        } else {
          resolveClose();
        }
      });
      this.server.closeAllConnections();
    });
  }

  async initializeManaged(): Promise<void> {
    if (this.managedInitialized) {
      return;
    }
    this.managedInitialized = true;
    if (this.workspaceStateRoot) {
      await Promise.all([
        mkdir(this.projectFilesRoot, { recursive: true }),
        mkdir(this.projectOutputsRoot, { recursive: true }),
        mkdir(this.projectConversionRoot, { recursive: true }),
      ]);
    }
    await this.restorePersistedSession();
    await this.restorePersistedAtlas();
    await this.restoreConversions();
    await this.restoreStoredSharedClouds();
    await this.restoreArchivedSharedClouds();
    if (this.workspaceStateRoot) {
      this.projectDemo = await readProjectDemo(this.workspaceStateRoot);
      if (this.projectDemo) {
        this.registerConversion(this.projectDemo.setup.source!.id, this.projectDemo.conversion);
      }
    }
  }

  async stopManaged(): Promise<void> {
    this.stopping = true;
    this.freeBrowserPresence.stop();
    for (const jobs of this.surfaceExtractionJobs.values()) {
      for (const controller of jobs.keys()) controller.abort(new Error("CADground session hub stopped."));
    }
    await this.externalMcp?.stop();
    await this.taskAccess?.stop();
    const stops = await Promise.allSettled([
      ...[...this.codexConversationServices.values()].map((service) => service.stop()),
      ...[...this.surfaceExtractionJobs.values()].flatMap(jobs => [...jobs].map(([controller, done]) =>
        done.catch(error => { if (error !== controller.signal.reason) throw error; }))),
      ...(this.managedRenderer ? [this.managedRenderer.stop()] : []),
    ]);
    this.poissonAbort?.abort();
    this.poissonAbort = undefined;
    if (this.reconstructionProcess) {
      try {
        this.signalReconstruction("SIGTERM");
      } catch {
        // The process may already have exited.
      }
    }
    if (this.reconstructionStopTimer) {
      clearTimeout(this.reconstructionStopTimer);
      this.reconstructionStopTimer = undefined;
    }
    this.reconstructionProcess = undefined;
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("CADground session hub stopped."));
    }
    this.pendingCalls.clear();
    for (const browser of this.browsers) {
      browser.socket.close(1_001, "Session hub shutting down");
    }
    this.browsers.clear();
    this.queueSessionSave();
    try {
      await this.sessionSavePromise;
    } catch (error) {
      console.error(
        `[CADground workspace ${this.workspaceId}] Final scene save failed. Retrying once before shutdown.`,
        error,
      );
      this.queueSessionSave();
      await this.sessionSavePromise;
    }
    await this.atlasSavePromise;
    await this.reconstructionArchive?.flush().catch((error: unknown) => {
      console.error(
        `[CADground archive] ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    const failures = stops.filter((result) => result.status === "rejected");
    if (failures.length > 0) {
      throw new AggregateError(failures.map((result) => result.reason), "CADground stopped with service shutdown failures.");
    }
  }

  async call(command: BrowserCommand, timeoutMs = 15_000, expectedSceneKey = this.activeSceneKey): Promise<unknown> {
    await this.ensureManagedRenderer(expectedSceneKey);
    if (expectedSceneKey !== undefined && this.activeSceneKey !== expectedSceneKey) {
      throw new Error(`Scene ${expectedSceneKey} is no longer active. Retry the command in its owning scene.`);
    }
    this.executingCommands++;
    try {
      return await this.executeCommand(command, timeoutMs);
    } finally {
      this.executingCommands--;
    }
  }

  private async executeCommand(command: BrowserCommand, timeoutMs: number): Promise<unknown> {
    if (command.type === "chat.askQuestion") {
      const binding = /^(codex|claude|kimi|opencode|hermes):([^:]+)$/.exec(command.args.conversationId);
      if (!binding || !binding[1] || !isChatProvider(binding[1])) throw new Error("Use the exact conversation_id provided in this chat's instructions.");
      return this.codexConversationService(binding[1]).askQuestion(binding[2]!, command.args);
    }
    if (command.type === "scene.get") {
      if (!this.session) {
        throw new Error(
          "No CADground scene is available. Open http://127.0.0.1:5173/ first.",
        );
      }
      const scene = command.args?.meshTopology === "summary"
        ? this.compactScene(this.session.document.scene)
        : structuredClone(this.session.document.scene);
      return this.sceneSelectionAssets(scene);
    }
    if (command.type === "scene.export") {
      if (!this.session) {
        throw new Error("Open a CADground project before exporting its geometry.");
      }
      const document = structuredClone(this.session.document);
      const sceneRevision = this.session.revision;
      const scope = command.args.scope ?? "visible";
      const exported = await this.exportSceneGeometry(document, command.args.format, scope);
      const path = command.args.projectFilePath ?? `outputs/cadground-${new Date().toISOString().replaceAll(":", "-")}.${command.args.format}`;
      if (!path.toLowerCase().endsWith(`.${command.args.format}`)) throw new Error("The export file extension must match its format.");
      await mkdir(this.projectOutputsRoot, { recursive: true });
      const storage = await this.reserveUploadStorage({ headers: { "content-length": String(exported.bytes.length) } } as IncomingMessage);
      try {
        await writeSceneOutput(this.projectRoot, path, exported.bytes);
      } finally {
        storage.release();
      }
      return { projectFilePath: path, url: `/project-files/content?path=${encodeURIComponent(path)}&download=1`, format: exported.extension,
        scope, sceneRevision, modelRevision: document.scene.modelRevision, bytes: exported.bytes.length, counts: exported.counts,
        units: command.args.format === "glb" ? "meters" : "millimeters" };
    }
    if (command.type === "trace.record") {
      this.recordTrace(command.args.entry);
      return null;
    }
    if (command.type === "registration.review") {
      return this.recordRegistrationReview(command.args);
    }
    if (command.type === "relationship.review") {
      return this.recordRelationshipReview(command.args);
    }
    if (command.type === "reconstructionGate.get") {
      return this.reconstructionGateState();
    }
    if (command.type === "sceneAtlas.get") {
      return this.currentSceneAtlasSummary();
    }
    if (command.type === "sceneAtlas.observe") {
      return this.observeAtlasPicture(command.args.pictureId);
    }
    if (command.type === "picture.get") {
      const picture = this.pictures.find(
        (candidate) => candidate.pictureId === command.args.pictureId,
      );
      if (!picture) {
        throw new Error(`Unknown or expired picture: ${command.args.pictureId}`);
      }
      return structuredClone(picture);
    }
    if (command.type === "surface.extractPotential") {
      return this.extractPotentialSurface(command.args);
    }

    let surfaceExtractionInput:
      | ObjectSurfaceExtractionInput
      | undefined;
    const surfaceSceneKey = this.activeSceneKey!;
    const surfaceGeneration = this.freeBrowserPresence.generation(surfaceSceneKey);
    let browserCommand: BrowserCommand = command;
    if ((command.type === "region.add" || command.type === "region.update") && command.args.selection && "project_file_path" in command.args.selection) {
      browserCommand = { ...command, args: { ...command.args, selection: await readSelectionFile(this.projectRoot, command.args.selection.project_file_path) } } as BrowserCommand;
    }
    if (command.type === "viewport.getUserViewpoint" && this.managedRenderer && !this.externalLease && !this.managedTaskWorker) {
      if (!this.taskViewpoint) throw new Error("The Pro AI task has no saved user viewpoint.");
      browserCommand = { ...command, args: { ...command.args, viewpoint: structuredClone(this.taskViewpoint) } };
    }
    if (command.type === "object.create") {
      if (command.args.object.surfaceExtraction) {
        const discoveryPictureIds =
          command.args.object.discoveryPictureIds ?? [];
        if (this.isReconstructionActive()) {
          const atlasPictureIds = new Set(this.sceneAtlas?.pictureIds ?? []);
          const unknownPictureIds = discoveryPictureIds.filter(
            (pictureId) => !atlasPictureIds.has(pictureId),
          );
          if (unknownPictureIds.length > 0) {
            throw new Error(
              `Scene object ${command.args.object.id} references pictures outside the current scene atlas: ${unknownPictureIds.join(", ")}.`,
            );
          }
        }
        surfaceExtractionInput = this.objectSurfaceExtractionInput(
          command.args.object,
          discoveryPictureIds,
        );
      }
    }

    const browser = this.rendererForCommand(browserCommand);
    if (!browser) {
      throw new Error(
        this.managedRenderer
          ? "The managed CADground renderer did not connect. The command was not sent to a user browser."
          : "No CADground browser is connected. Open http://127.0.0.1:5173/ and wait for the “MCP ready” badge.",
      );
    }

    const id = randomUUID();
    const request: BridgeRequest = {
      kind: "request",
      id,
      command: browserCommand,
    };

    const result = await new Promise<unknown>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        rejectCall(
          new Error(
            `Browser command timed out: ${browserCommand.type}`,
          ),
        );
      }, timeoutMs);
      this.pendingCalls.set(id, {
        socket: browser.socket,
        command,
        externalToken: this.externalLease?.access.token,
        resolve: resolveCall,
        reject: rejectCall,
        timer,
      });
      browser.socket.send(JSON.stringify(request), (error) => {
        if (!error) {
          return;
        }
        const pending = this.pendingCalls.get(id);
        if (!pending) {
          return;
        }
        clearTimeout(pending.timer);
        this.pendingCalls.delete(id);
        pending.reject(error);
      });
    });
    if (surfaceExtractionInput) {
      this.queueObjectSurfaceExtraction(surfaceExtractionInput, surfaceSceneKey, surfaceGeneration);
    }
    if (command.type === "viewport.getUserViewpoint") {
      return { ...(result as object), renderer: browser.role, ...(this.externalLease || this.managedTaskWorker ? { source: "saved-scene" } : {}) };
    }
    return result;
  }

  private objectSurfaceExtractionInput(
    object: SceneObjectState,
    extractionPictureIds: string[],
  ): ObjectSurfaceExtractionInput {
    if (!object.surfaceExtraction) {
      throw new Error(
        `Scene object ${object.id} has no surface extraction state.`,
      );
    }
    if (
      !object.objectDescription ||
      !object.discoveryPictureIds ||
      object.discoveryPictureIds.length === 0
    ) {
      throw new Error(
        `Scene object ${object.id} surface extraction is missing its description or discovery pictures.`,
      );
    }
    if (object.surfaceExtraction.status !== "queued") {
      throw new Error(
        `New scene object ${object.id} surface extraction must start queued.`,
      );
    }
    return this.surfaceExtractionInput(
      object.id,
      object.objectDescription,
      extractionPictureIds,
      resolve(
        this.activeSceneDataRoot(),
        "object-surfaces",
        encodeURIComponent(object.id).replaceAll(".", "%2E"),
      ),
    );
  }

  private surfaceExtractionInput(
    id: string,
    objectDescription: string,
    pictureIds: string[],
    outputDirectory: string,
  ): ObjectSurfaceExtractionInput {
    if (!objectDescription.trim()) {
      throw new Error("Object description cannot be empty.");
    }
    if (pictureIds.length === 0) {
      throw new Error(
        "Potential surface extraction needs at least one picture.",
      );
    }
    const reconstructedCadObjectCount = this.cadEntityIds().length;
    const pictures = pictureIds.map((pictureId) => {
      const picture = this.validationPicture(pictureId);
      this.assertCurrentSceneSourcePicture(picture);
      const cadLayerContainsVisibleContent = picture.visibleObjects.some(
        ({ kind }) => kind !== "point-cloud",
      );
      if (
        !picture.geometry.visiblePoints ||
        !picture.visibility.pointCloud ||
        picture.visibility.sourceMesh === true ||
        (picture.visibility.cad &&
          (reconstructedCadObjectCount > 0 ||
            cadLayerContainsVisibleContent)) ||
        picture.visibility.residualHeatmap
      ) {
        throw new Error(
          `Discovery picture ${pictureId} must be a clean point-cloud-only picture.`,
        );
      }
      if (
        !picture.dataUrl.startsWith("data:image/png;base64,")
      ) {
        throw new Error(
          `Discovery picture ${pictureId} does not contain a PNG.`,
        );
      }
      const png = Buffer.from(
        picture.dataUrl.split(",", 2)[1] ?? "",
        "base64",
      );
      if (png.length === 0) {
        throw new Error(
          `Discovery picture ${pictureId} contains an empty PNG.`,
        );
      }
      return {
        pictureId,
        png,
        visiblePointsPath: picture.geometry.visiblePoints.path,
      };
    });
    return {
      objectId: id,
      objectDescription,
      pictures,
      outputDirectory,
      aiProvider: (Object.keys(chatProviders) as ChatProvider[]).find(provider => provider !== "codex" &&
        this.codexConversationServices.get(`${provider}:${this.activeSceneKey}`)?.hasActiveTurns),
    };
  }

  private async extractPotentialSurface(
    input: {
      pictureId: string;
      objectDescription: string;
    },
  ): Promise<PotentialSurfaceExtractionResult> {
    const id = `potential-surface-${randomUUID()}`;
    const sceneKey = this.activeSceneKey!;
    const request = this.surfaceExtractionInput(
      id,
      input.objectDescription,
      [input.pictureId],
      resolve(this.activeSceneDataRoot(), "potential-surfaces", id),
    );
    const extraction = await this.trackSurfaceExtraction(sceneKey, this.freeBrowserPresence.generation(sceneKey), async signal => {
      signal.throwIfAborted();
      const output = await this.objectSurfaceExtractor({ ...request, signal });
      signal.throwIfAborted();
      return output;
    });
    const coloredImagePath = extraction.pictures[0]?.coloredImagePath;
    if (!coloredImagePath || extraction.pictures.length !== 1) {
      throw new Error(
        `Potential surface extraction ${id} did not return exactly one colored image.`,
      );
    }
    return {
      id,
      classification: "potential",
      pictureId: input.pictureId,
      objectDescription: input.objectDescription,
      coloredImagePath,
      pointIds: extraction.pointIds,
      pointCount: extraction.pointIds.length,
      volume: extraction.volume,
    };
  }

  private queueObjectSurfaceExtraction(
    input: ObjectSurfaceExtractionInput,
    sceneKey = this.activeSceneKey!,
    generation = this.freeBrowserPresence.generation(sceneKey),
  ): void {
    this.backgroundJobs++;
    void this.trackSurfaceExtraction(sceneKey, generation, signal =>
      this.runObjectSurfaceExtraction({ ...input, signal }, sceneKey)).finally(() => {
      this.backgroundJobs--;
    }).catch(
      (error: unknown) => {
        console.error(
          `[CADground workspace ${this.workspaceId}] Object surface extraction crashed for ${input.objectId}.`,
          error,
        );
      },
    );
  }

  private trackSurfaceExtraction<T>(sceneKey: string, generation: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    if (this.stopping) {
      controller.abort(new Error("CADground session hub stopped."));
    } else if (!this.managedRenderer) {
      try {
        this.freeBrowserPresence.assertConnected(sceneKey, generation);
      } catch (error) {
        controller.abort(error);
      }
    }
    let jobs = this.surfaceExtractionJobs.get(sceneKey);
    if (!jobs) {
      jobs = new Map();
      this.surfaceExtractionJobs.set(sceneKey, jobs);
    }
    const pending = jobs;
    const done = work(controller.signal).catch(error => {
      if (controller.signal.aborted && error instanceof Error && error.name === "AbortError") throw controller.signal.reason;
      throw error;
    }).finally(() => {
      pending.delete(controller);
      if (pending.size === 0) this.surfaceExtractionJobs.delete(sceneKey);
    });
    pending.set(controller, done);
    return done;
  }

  private async persistExtractionPatch(sceneKey: string, objectId: string, patch: Partial<SceneObjectState>): Promise<void> {
    // A live browser can have CAD edits in flight. Apply only the object patch
    // there; broadcasting an older full snapshot would erase those edits.
    const command: BrowserCommand = { type: "object.update", args: { id: objectId, patch } };
    if (!this.stopping && !this.managedRenderer && this.activeSceneKey === sceneKey && this.rendererForCommand(command)) {
      await this.call(command, 15_000, sceneKey);
      await this.sessionSavePromise;
      return;
    }
    const session = this.sceneSessions.get(sceneKey);
    if (!session) return;
    const document = structuredClone(session.document);
    const object = document.scene.objects.find(candidate => candidate.id === objectId);
    if (!object) return;
    const selections = document.scene.objects.flatMap(owner => objectRegionElements(owner, document.scene.regions));
    let geometry: BufferGeometry | null = null;
    if (selections.some(item => item.kind === "point-mask") && selections.some(item => item.kind === "face-mask")) {
      const source = document.source;
      const cloud = this.sharedClouds.get(source.kind === "builtin" ? this.builtinCloudId(source.id) : source.id);
      if (!cloud) {
        throw new Error(`Source geometry for ${sceneKey} is required to validate its point/face ownership.`);
      }
      const bytes = new Uint8Array(await readFile(cloud.path));
      if (/\.glb$/i.test(cloud.name)) {
        const loaded = await loadGlbExportSource({ bytes, name: cloud.name });
        geometry = loaded.geometry;
        for (const instance of loaded.instances) {
          instance.geometry.dispose();
        }
      } else {
        const loaded = await loadSceneAssetData(bytes.buffer, cloud.name);
        geometry = loaded.geometry;
        loaded.sourceMesh?.traverse(object => {
          if (object instanceof Mesh) {
            object.geometry.dispose();
          }
        });
      }
    }
    // Loading topology yields to newer scene edits or a reconnecting renderer.
    // Reapply just this patch to that current state instead of publishing the old snapshot.
    if (this.sceneSessions.get(sceneKey) !== session ||
      (!this.stopping && !this.managedRenderer && this.activeSceneKey === sceneKey && this.rendererForCommand(command))) {
      geometry?.dispose();
      return this.persistExtractionPatch(sceneKey, objectId, patch);
    }
    try {
      const engine = new CadgroundEngine(geometry);
      engine.restore(document.scene);
      engine.updateObject(objectId, patch);
      document.scene.objects = engine.snapshot().objects;
    } finally {
      geometry?.dispose();
    }
    if (this.activeSceneKey === sceneKey) {
      this.commitDocument(document);
    } else {
      const updated = { revision: session.revision + 1, document };
      this.sceneSessions.set(sceneKey, updated);
      this.queueSessionSave(updated);
      this.broadcast({ kind: "session.apply", session: updated }, undefined, sceneKey);
    }
    await this.sessionSavePromise;
  }

  private async runObjectSurfaceExtraction(
    input: ObjectSurfaceExtractionInput,
    sceneKey: string,
  ): Promise<void> {
    console.log(
      `[CADground workspace ${this.workspaceId}] Object surface extraction started for ${input.objectId} from ${input.pictures.length} picture(s).`,
    );
    try {
      input.signal!.throwIfAborted();
      const running: Partial<SceneObjectState> = {
        surfaceExtraction: { status: "running", pictures: [], pointIds: [] },
      };
      if (this.activeSceneKey === sceneKey) {
        await this.call({ type: "object.update", args: { id: input.objectId, patch: running } }, 15_000, sceneKey);
      } else {
        await this.persistExtractionPatch(sceneKey, input.objectId, running);
      }
      input.signal!.throwIfAborted();
      const result = await this.objectSurfaceExtractor(input);
      input.signal!.throwIfAborted();
      const objectWasDeleted =
        !this.sceneSessions.get(sceneKey)?.document.scene.objects.some(
          ({ id }) => id === input.objectId,
        );
      if (objectWasDeleted) {
        console.log(
          `[CADground workspace ${this.workspaceId}] Object surface extraction result discarded for deleted object ${input.objectId}.`,
        );
        return;
      }
      const patch: Partial<SceneObjectState> = {
        planningVolume: result.volume,
        surfaceExtraction: {
          status: "ready",
          pictures: result.pictures,
          pointIds: result.pointIds,
        },
      };
      if (this.activeSceneKey === sceneKey) {
        await this.call({ type: "object.update", args: { id: input.objectId, patch } }, 15_000, sceneKey);
      } else {
        await this.persistExtractionPatch(sceneKey, input.objectId, patch);
      }
      this.contactSheetPromise = this.contactSheetPromise
        .catch((error: unknown) => {
          console.error(
            `[CADground workspace ${this.workspaceId}] Previous atlas contact-sheet generation failed. Retrying with current object evidence.`,
            error,
          );
        })
        .then(() => {
          if (this.activeSceneKey === sceneKey && !input.signal!.aborted) return this.regenerateAtlasContactSheet();
        });
      await this.contactSheetPromise;
      console.log(
        `[CADground workspace ${this.workspaceId}] Object surface extraction completed for ${input.objectId}: ${result.pointIds.length} unique point ID(s).`,
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Unknown object surface extraction error.";
      if (input.signal!.aborted) {
        const object = this.sceneSessions.get(sceneKey)?.document.scene.objects.find(candidate => candidate.id === input.objectId);
        if (object?.surfaceExtraction?.status !== "ready") {
          await this.persistExtractionPatch(sceneKey, input.objectId, {
            surfaceExtraction: { status: "failed", pictures: [], pointIds: [], error: message },
          });
        }
        if (error !== input.signal!.reason && !(error instanceof Error && error.name === "AbortError")) throw error;
        return;
      }
      console.error(
        `[CADground workspace ${this.workspaceId}] Object surface extraction failed for ${input.objectId}: ${message}`,
      );
      const objectWasDeleted =
        !this.sceneSessions.get(sceneKey)?.document.scene.objects.some(
          ({ id }) => id === input.objectId,
        );
      if (objectWasDeleted) {
        console.log(
          `[CADground workspace ${this.workspaceId}] Failed extraction state discarded for deleted object ${input.objectId}.`,
        );
        return;
      }
      try {
        await this.persistExtractionPatch(sceneKey, input.objectId, {
          surfaceExtraction: { status: "failed", pictures: [], pointIds: [], error: message },
        });
      } catch (stateError) {
        throw new Error(
          `Object surface extraction failed for ${input.objectId}, and CADground could not persist the failed state.`,
          { cause: stateError },
        );
      }
    }
  }

  private atlasObjectColor(objectId: string): string {
    const digest = createHash("sha256").update(objectId).digest();
    const hue = digest.readUInt16BE(0) % 360;
    return `hsl(${hue}, 88%, 52%)`;
  }

  private xmlText(value: string): string {
    return value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  private async coloredMaskOverlay(
    maskPath: string,
    width: number,
    height: number,
    color: string,
  ): Promise<Buffer> {
    const mask = await sharp(maskPath)
      .resize(width, height, { fit: "fill" })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const parsed = /^hsl\((\d+),\s*(\d+)%,\s*(\d+)%\)$/.exec(color);
    if (!parsed) {
      throw new Error(`Invalid atlas object color: ${color}`);
    }
    const hue = Number(parsed[1]) / 360;
    const saturation = Number(parsed[2]) / 100;
    const lightness = Number(parsed[3]) / 100;
    const hueChannel = (offset: number): number => {
      let value = hue + offset;
      if (value < 0) value += 1;
      if (value > 1) value -= 1;
      if (value < 1 / 6) return 6 * value;
      if (value < 1 / 2) return 1;
      if (value < 2 / 3) return (2 / 3 - value) * 6;
      return 0;
    };
    const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
    const minimum = lightness - chroma / 2;
    const rgb = [
      Math.round((minimum + chroma * hueChannel(1 / 3)) * 255),
      Math.round((minimum + chroma * hueChannel(0)) * 255),
      Math.round((minimum + chroma * hueChannel(-1 / 3)) * 255),
    ];
    const output = Buffer.alloc(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const sourceOffset = pixel * mask.info.channels;
      const targetOffset = pixel * 4;
      const membership = Math.max(
        mask.data[sourceOffset] ?? 0,
        mask.data[sourceOffset + 1] ?? 0,
        mask.data[sourceOffset + 2] ?? 0,
        mask.data[sourceOffset + 3] ?? 0,
      );
      output[targetOffset] = rgb[0]!;
      output[targetOffset + 1] = rgb[1]!;
      output[targetOffset + 2] = rgb[2]!;
      output[targetOffset + 3] = Math.round(membership * 0.55);
    }
    return sharp(output, {
      raw: { width, height, channels: 4 },
    })
      .png()
      .toBuffer();
  }

  private async regenerateAtlasContactSheet(): Promise<void> {
    if (!this.sceneAtlas || !this.workspaceStateRoot || !this.session) {
      return;
    }
    const objects = this.session.document.scene.objects.filter(
      (object) => object.surfaceExtraction?.status === "ready",
    );
    if (objects.length === 0 || this.sceneAtlas.pictureIds.length === 0) {
      return;
    }
    const directory = resolve(this.activeSceneDataRoot(), "scene-atlas");
    await mkdir(directory, { recursive: true });
    const annotated: Array<{ pictureId: string; path: string }> = [];
    for (const pictureId of this.sceneAtlas.pictureIds) {
      const picture = this.pictures.find(
        (candidate) => candidate.pictureId === pictureId,
      );
      if (!picture) {
        continue;
      }
      const evidence = objects.flatMap((object) =>
        (object.surfaceExtraction?.pictures ?? [])
          .filter((entry) => entry.pictureId === pictureId)
          .map((entry) => ({ object, entry })),
      );
      if (evidence.length === 0) {
        continue;
      }
      const original = this.picturePngBuffer(picture);
      const metadata = await sharp(original).metadata();
      if (!metadata.width || !metadata.height) {
        throw new Error(`Atlas picture ${pictureId} has no dimensions.`);
      }
      const overlays = await Promise.all(
        evidence.map(async ({ object, entry }) => ({
          input: await this.coloredMaskOverlay(
            entry.maskImagePath,
            metadata.width!,
            metadata.height!,
            this.atlasObjectColor(object.id),
          ),
          blend: "over" as const,
        })),
      );
      const legendHeight = 28 + evidence.length * 24;
      const legend = Buffer.from(
        `<svg width="${metadata.width}" height="${legendHeight}">
          <rect width="100%" height="100%" fill="rgba(0,0,0,0.72)"/>
          ${evidence.map(({ object }, index) => {
            const y = 22 + index * 24;
            return `<rect x="12" y="${y - 13}" width="14" height="14" fill="${this.atlasObjectColor(object.id)}"/><text x="34" y="${y}" fill="white" font-family="sans-serif" font-size="16">${this.xmlText(object.id)} · ${this.xmlText(object.name)}</text>`;
          }).join("")}
        </svg>`,
      );
      const outputPath = resolve(
        directory,
        `${encodeURIComponent(pictureId).replaceAll(".", "%2E")}-annotated.png`,
      );
      await sharp(original)
        .composite([
          ...overlays,
          { input: legend, top: 0, left: 0, blend: "over" },
        ])
        .png()
        .toFile(outputPath);
      annotated.push({ pictureId, path: outputPath });
    }
    if (annotated.length === 0) {
      return;
    }
    const thumbnailWidth = 480;
    const thumbnailHeight = 270;
    const columns = Math.min(2, annotated.length);
    const rows = Math.ceil(annotated.length / columns);
    const tiles = await Promise.all(
      annotated.map(async ({ path }, index) => ({
        input: await sharp(path)
          .resize(thumbnailWidth, thumbnailHeight, { fit: "contain" })
          .png()
          .toBuffer(),
        left: (index % columns) * thumbnailWidth,
        top: Math.floor(index / columns) * thumbnailHeight,
      })),
    );
    const contactSheetPath = resolve(directory, "contact-sheet.png");
    await sharp({
      create: {
        width: columns * thumbnailWidth,
        height: rows * thumbnailHeight,
        channels: 4,
        background: "#101820",
      },
    })
      .composite(tiles)
      .png()
      .toFile(contactSheetPath);
    this.sceneAtlas = {
      ...this.sceneAtlas,
      contactSheetPath,
      updatedAt: new Date().toISOString(),
    };
    this.queueAtlasSave();
  }

  attachManagedBrowser(socket: WebSocket): void {
    this.attachBrowser(socket);
  }

  private attachBrowser(socket: WebSocket): void {
    const browser: BrowserConnection = {
      socket,
      connectedSequence: this.nextBrowserSequence++,
      role: "user",
    };
    this.browsers.add(browser);

    socket.on("error", () => socket.close());
    socket.on("message", (data) => {
      void this.handleBrowserMessage(browser, data.toString()).then(() => {
        if (!this.managedRenderer) {
          for (const viewer of this.browsers) {
            if (viewer.role === "user" && viewer.pageId && viewer.sceneKey &&
                viewer.protocolVersion === BROWSER_PROTOCOL_VERSION) {
              this.freeBrowserPresence.observe(viewer.socket, viewer.sceneKey);
            }
          }
        }
      }).catch(
        (error: unknown) => {
          console.error(
            `[CADground workspace ${this.workspaceId}] Browser message failed.`,
            error,
          );
          socket.close(1_011, "CADground browser message failed");
        },
      );
    });
    socket.on("close", () => {
      this.browsers.delete(browser);
      for (const [pictureId, renderer] of this.pictureRenderers) {
        if (renderer === socket) {
          this.pictureRenderers.delete(pictureId);
        }
      }
      for (const [id, pending] of this.pendingCalls) {
        if (pending.socket !== socket) {
          continue;
        }
        clearTimeout(pending.timer);
        this.pendingCalls.delete(id);
        pending.reject(new Error("The CADground renderer page disconnected."));
      }
    });
  }

  private activateScene(
    document: BrowserSceneDocument,
    browser: BrowserConnection,
  ): void {
    const key = sceneSourceKey(document.source);
    const existing = this.sceneSessions.get(key);
    const session = existing ?? {
      revision: 1,
      document: structuredClone(document),
    };
    browser.sceneKey = key;
    this.useSceneSession(session);
    if (!existing) {
      this.queueSessionSave();
    }
  }

  private useBrowserScene(browser: BrowserConnection): void {
    if (!browser.sceneKey) {
      throw new Error("The browser has not selected a CADground scene.");
    }
    const session = this.sceneSessions.get(browser.sceneKey);
    if (!session) {
      throw new Error(
        `CADground has no session for browser scene ${browser.sceneKey}.`,
      );
    }
    this.useSceneSession(session);
  }

  private validateManagedScene(browser: BrowserConnection, source: BrowserSceneDocument["source"]): void {
    if (browser.role === "managed" &&
        !this.managedRenderer?.authenticates(browser.managedToken, sceneUrlValue(source))) {
      throw new Error("The managed renderer cannot switch away from its task scene.");
    }
  }

  private assertCanOpenScene(key: string): void {
    if (
      this.activeSceneKey !== undefined &&
      this.activeSceneKey !== key &&
      (this.isReconstructionActive() || (this.managedRenderer && this.hasActiveWork))
    ) {
      throw new Error(
        `Scene ${this.activeSceneKey} has active work. Stop it before opening ${key}.`,
      );
    }
  }

  private useSceneSession(session: SharedSessionSnapshot): void {
    const key = sceneSourceKey(session.document.source);
    this.assertCanOpenScene(key);
    if (this.activeSceneKey !== undefined && this.activeSceneKey !== key) {
      this.sceneAtlas = undefined;
      this.reconstruction = undefined;
      this.reconstructionArchive = undefined;
    }
    this.activeSceneKey = key;
    this.session = session;
    this.sceneSessions.set(key, session);
    this.serializedSessionDocument = JSON.stringify(session.document);
  }

  private async handleBrowserMessage(
    browser: BrowserConnection,
    raw: string,
  ): Promise<void> {
    let message: BrowserClientMessage;
    try {
      message = JSON.parse(raw) as BrowserClientMessage;
    } catch {
      return;
    }

    switch (message.kind) {
      case "hello":
        if (browser.role === "managed" && message.managedToken === undefined) {
          throw new Error("Managed renderer credentials are required on every handshake.");
        }
        if (message.managedToken !== undefined) {
          if (!this.managedRenderer?.authenticates(message.managedToken, sceneUrlValue(message.document.source))) {
            throw new Error("Invalid managed renderer credential or scene.");
          }
          browser.role = "managed";
          browser.managedToken = message.managedToken;
        }
        browser.pageId = message.pageId;
        browser.protocolVersion = message.protocolVersion;
        if (browser.protocolVersion === BROWSER_PROTOCOL_VERSION) {
          const requestedSceneKey = message.sceneId
            ? sceneKeyFromUrlValue(message.sceneId)
            : undefined;
          browser.scenePinned = requestedSceneKey !== undefined;
          const documentSceneKey = sceneSourceKey(message.document.source);
          if (
            requestedSceneKey !== undefined &&
            requestedSceneKey !== documentSceneKey
          ) {
            throw new Error(
              `Requested scene ${requestedSceneKey} does not match the browser document ${documentSceneKey}.`,
            );
          }
          if (requestedSceneKey !== undefined || !this.session) {
            this.activateScene(message.document, browser);
          } else {
            browser.sceneKey = this.activeSceneKey;
          }
          this.send(browser.socket, {
            kind: "protocol.accepted",
            protocolVersion: BROWSER_PROTOCOL_VERSION,
          });
        } else if (!this.session) {
          browser.scenePinned = false;
          this.activateScene(message.document, browser);
        }
        if (!this.session) {
          return;
        }
        this.send(browser.socket, {
          kind: "session.bootstrap",
          session: structuredClone(this.session),
          traces: structuredClone(this.traces),
          pictures: structuredClone(this.pictures),
          reconstruction: this.reconstruction
            ? structuredClone(this.reconstruction)
            : undefined,
        });
        return;
      case "scene.publish":
        this.validateManagedScene(browser, message.document.source);
        if (
          browser.protocolVersion === BROWSER_PROTOCOL_VERSION &&
          browser.pageId === message.pageId
        ) {
          const publishedSceneKey = sceneSourceKey(message.document.source);
          if (browser.sceneKey !== publishedSceneKey) {
            const existing = this.sceneSessions.get(publishedSceneKey);
            browser.sceneKey = publishedSceneKey;
            this.followSceneOnUnpinnedBrowsers(publishedSceneKey);
            if (existing) {
              this.useSceneSession(existing);
            } else {
              this.activateScene(message.document, browser);
            }
            const session = this.session!;
            if (await this.confirmSceneSave(browser, session)) {
              this.broadcast(
                { kind: "session.apply", session: structuredClone(session), sourcePageId: existing ? undefined : message.pageId },
                existing ? undefined : browser.socket,
                publishedSceneKey,
              );
            }
            return;
          } else {
            this.useBrowserScene(browser);
          }
          if (!this.acceptSceneRevision(browser, message.baseRevision)) {
            return;
          }
          this.commitDocument(message.document, message.pageId);
          await this.confirmSceneSave(browser, this.session!);
        }
        return;
      case "scene.patch":
        this.validateManagedScene(browser, message.document.source);
        if (
          browser.protocolVersion === BROWSER_PROTOCOL_VERSION &&
          browser.pageId === message.pageId
        ) {
          this.useBrowserScene(browser);
          if (!this.acceptSceneRevision(browser, message.baseRevision)) {
            return;
          }
          this.commitScenePatch(message.document, message.pageId);
          await this.confirmSceneSave(browser, this.session!);
        }
        return;
      case "picture.publish":
        if (
          browser.protocolVersion === BROWSER_PROTOCOL_VERSION &&
          browser.pageId === message.pageId
        ) {
          this.recordPicture(message.picture, browser.socket);
        }
        return;
      case "response":
        if (browser.protocolVersion === BROWSER_PROTOCOL_VERSION) {
          this.handleResponse(browser, message);
        }
        return;
    }
  }

  private async waitForSceneSave(session: SharedSessionSnapshot): Promise<void> {
    const key = sceneSourceKey(session.document.source);
    if (!this.sessionSaveQueued && this.pendingSessionSaves.has(key)) {
      this.queueSessionSave(session);
    }
    if (this.sessionSaveQueued) {
      await this.sessionSavePromise;
    }
  }

  private async confirmSceneSave(browser: BrowserConnection, session: SharedSessionSnapshot): Promise<boolean> {
    const key = sceneSourceKey(session.document.source);
    try {
      await this.waitForSceneSave(session);
    } catch (error) {
      if (browser.sceneKey !== key || this.sceneSessions.get(key) !== session) {
        return false;
      }
      const reason = quotaExceeded(error) ? this.storageErrorMessage() : (error as Error).message;
      this.send(browser.socket, { kind: "scene.saveFailed", revision: session.revision, error: `Scene changes were not saved. ${reason}` });
      return false;
    }
    if (browser.sceneKey !== key || this.sceneSessions.get(key) !== session) {
      return false;
    }
    this.send(browser.socket, { kind: "scene.saved", revision: session.revision });
    return true;
  }

  private followSceneOnUnpinnedBrowsers(sceneKey: string): void {
    for (const browser of this.browsers) {
      if (browser.scenePinned === false) {
        browser.sceneKey = sceneKey;
      }
    }
  }

  private handleResponse(
    browser: BrowserConnection,
    response: BridgeResponse,
  ): void {
    const pending = this.pendingCalls.get(response.id);
    if (!pending || pending.socket !== browser.socket) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingCalls.delete(response.id);

    if (!response.ok) {
      pending.reject(new Error(response.error));
      return;
    }
    const highlights = this.pointHighlightsForResult(
      pending.command,
      response.result,
    );
    if (highlights.length > 0) {
      this.broadcast({
        kind: "point.highlight",
        highlights,
      });
    }
    pending.resolve(response.result);
  }

  private pointHighlightsForResult(
    command: BrowserCommand,
    result: unknown,
  ): PointHighlightEvent[] {
    if (
      command.type !== "picture.pick" &&
      command.type !== "picture.pickMany" &&
      command.type !== "picture.pickNearestVisible"
    ) {
      return [];
    }
    const candidates = Array.isArray(result) ? result : [result];
    const startedAt = Date.now();
    const seen = new Set<number>();
    const highlights: PointHighlightEvent[] = [];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") {
        continue;
      }
      const pick = candidate as Partial<ObjectPickResult>;
      if (
        !Number.isInteger(pick.pointId) ||
        pick.pointId === undefined ||
        pick.pointId < 0 ||
        !Array.isArray(pick.worldPoint) ||
        pick.worldPoint.length !== 3 ||
        !pick.worldPoint.every(
          (coordinate) =>
            typeof coordinate === "number" &&
            Number.isFinite(coordinate),
        ) ||
        seen.has(pick.pointId)
      ) {
        continue;
      }
      seen.add(pick.pointId);
      highlights.push({
        pointId: pick.pointId,
        worldPoint: [...pick.worldPoint] as [
          number,
          number,
          number,
        ],
        startedAt,
        durationMs: POINT_HIGHLIGHT_DURATION_MS,
      });
    }
    return highlights;
  }

  private async sceneExportSource(document: BrowserSceneDocument): Promise<GlbSource | undefined> {
    if (document.scene.pointCloud.pointCount === 0) return undefined;
    const cloud = this.sharedClouds.get(document.source.kind === "builtin" ? this.builtinCloudId(document.source.id) : document.source.id);
    if (cloud) {
      if (!/\.(glb|ply|pcd)$/i.test(cloud.path)) {
        throw new Error("This streamed scan cannot be included in a GLB. Choose CAD only (.glb), or Download CADground (.json) to continue editing on another machine.");
      }
      return { bytes: new Uint8Array(await readFile(cloud.path)), name: cloud.name };
    }
    const asset = await this.executeCommand({ type: "pointCloud.getAsset" }, 120_000) as PointGeometryAsset;
    if (!asset.path || asset.format === "copc") throw new Error("The complete resident source geometry is required for GLB export.");
    return { bytes: new Uint8Array(await readFile(asset.path)), name: "scene-points.ply", coordinateSpace: "scene" };
  }

  private async exportSceneGeometry(document: BrowserSceneDocument, format: "glb" | "step" | "stl", scope?: ExportScope, includeSource = true) {
    if (format === "glb") {
      const source = includeSource && (scope === "all" || document.scene.visibility.sourceMesh || document.scene.visibility.pointCloud)
        ? await this.sceneExportSource(document) : undefined;
      return exportGlbScene(document, scope ?? "visible", source, includeSource);
    }
    const exported = await exportCadScene(document, format, async projectFilePath => {
      if (!isProjectModelPath(projectFilePath) || !/\.(stp|step)$/i.test(projectFilePath)) throw new Error("The original STEP must be a project file under files/.");
      const path = await resolveWorkspacePath(this.projectRoot, projectFilePath);
      return new Blob([new Uint8Array(await readFile(path))]);
    }, scope);
    const cad = scope ? scopedCadDocument(document, scope) : document;
    const groups = cadTriangleGroups(cad.scene);
    return { ...exported, counts: { sourceFaces: 0, sourcePoints: 0, cadTriangles: groups.reduce((count, group) => count + group.triangles.length, 0), meshes: groups.length } };
  }

  private selectionSourceAsset?: { key: string; asset: { projectFilePath: string; url: string } };

  private async sceneSelectionAssets<T extends SharedSceneState | CompactSharedSceneState>(scene: T): Promise<T> {
    await mkdir(this.projectOutputsRoot, { recursive: true });
    const source = this.session!.document.source;
    const sourceKey = sceneSourceKey(source);
    const cloud = this.sharedClouds.get(source.kind === "builtin" ? this.builtinCloudId(source.id) : source.id);
    if (cloud && /\.glb$/i.test(cloud.name)) {
      const details = await stat(cloud.path);
      const key = `${sourceKey}:${details.size}:${details.mtimeMs}:${JSON.stringify(scene.pointCloud.sourceTransform)}`;
      if (this.selectionSourceAsset?.key !== key) {
        const loaded = await loadGlbExportSource({ bytes: new Uint8Array(await readFile(cloud.path)), name: cloud.name }, scene.pointCloud.sourceTransform);
        const position = loaded.geometry.getAttribute("position");
        const index = loaded.geometry.getIndex();
        const asset = await writeSelectionAsset(this.projectRoot, {
          sourceKey, coordinateSpace: "scene", topologyKey: scene.pointCloud.topology?.topologyKey,
          pointCount: position.count, faceCount: (index?.count ?? 0) / 3,
          positions: Array.from(position.array), indices: index ? Array.from(index.array) : [],
          primitives: loaded.instances.map(instance => ({ name: instance.mesh.name, instance: instance.instance,
            vertexStart: instance.vertexStart, vertexCount: instance.geometry.getAttribute("position").count, faceStart: instance.faceStart, faceCount: instance.faceCount, matrix: instance.matrix.toArray() })),
        });
        loaded.geometry.dispose();
        for (const instance of loaded.instances) instance.geometry.dispose();
        this.selectionSourceAsset = { key, asset };
      }
      scene.pointCloud.geometryAsset = this.selectionSourceAsset.asset;
    } else if (cloud) {
      scene.pointCloud.geometryAsset = { url: `/clouds/${encodeURIComponent(source.id)}/${encodeURIComponent(cloud.name)}` };
    }
    scene.pointCloud.sourceKey = sourceKey;
    for (const region of scene.regions) {
      if (region.membership && region.membership.kind !== "volume") {
        region.membershipAsset = await writeSelectionAsset(this.projectRoot, { membership: region.membership });
      }
    }
    for (const mesh of scene.meshes) {
      const original = this.session!.document.scene.meshes.find(candidate => candidate.id === mesh.id)!;
      mesh.topologyKey = meshTopologyKey(original);
      mesh.geometryAsset = await writeSelectionAsset(this.projectRoot, { meshId: original.id, topologyKey: mesh.topologyKey,
        coordinateSpace: "scene", vertices: original.vertices, faces: original.faces,
        renderedTriangleFaceIds: original.faces.flatMap((face, id) => meshFaceTriangles(original.vertices, face).map(() => id)) });
    }
    return scene;
  }

  private compactScene(
    scene: BrowserSceneDocument["scene"],
  ): CompactSharedSceneState {
    const { meshes, ...compact } = scene;
    return {
      ...structuredClone(compact),
      meshes: meshes.map((mesh) => {
        const volume = spatialVolumeFromPoints(mesh.vertices);
        if (!volume) {
          throw new Error(`Mesh ${mesh.id} has no measurable OBB.`);
        }
        const { vertices, faces, ...metadata } = mesh;
        return {
          ...structuredClone(metadata),
          vertexCount: vertices.length,
          faceCount: faces.length,
          volume,
        };
      }),
    };
  }

  private meshBounds(
    mesh: MeshState,
  ): { min: [number, number, number]; max: [number, number, number] } {
    const cached = this.meshBoundsCache.get(mesh.vertices);
    if (cached) {
      return cached;
    }
    const first = mesh.vertices[0] ?? [0, 0, 0];
    const min: [number, number, number] = [...first];
    const max: [number, number, number] = [...first];
    for (const vertex of mesh.vertices.slice(1)) {
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis]!, vertex[axis]!);
        max[axis] = Math.max(max[axis]!, vertex[axis]!);
      }
    }
    const bounds = { min, max };
    this.meshBoundsCache.set(mesh.vertices, bounds);
    return bounds;
  }

  private acceptSceneRevision(browser: BrowserConnection, revision: number): boolean {
    if (!this.session) {
      throw new Error("Cannot save before the scene is initialized.");
    }
    if (revision === this.session.revision) {
      return true;
    }
    this.send(browser.socket, {
      kind: "scene.conflict",
      session: structuredClone(this.session),
      error: "Another editor saved a newer scene. Your changes were not saved; the latest saved scene has been restored. Review it and retry.",
    });
    return false;
  }

  private commitDocument(
    document: BrowserSceneDocument,
    sourcePageId?: string,
  ): void {
    const key = sceneSourceKey(document.source);
    if (this.activeSceneKey !== undefined && this.activeSceneKey !== key) {
      throw new Error(
        `Cannot commit ${key} while ${this.activeSceneKey} is active.`,
      );
    }
    const serialized = JSON.stringify(document);
    if (this.session && this.serializedSessionDocument === serialized) {
      return;
    }
    this.session = {
      revision: (this.session?.revision ?? 0) + 1,
      document: structuredClone(document),
    };
    this.activeSceneKey = key;
    this.sceneSessions.set(key, this.session);
    this.serializedSessionDocument = serialized;
    this.queueSessionSave();
    this.reconstructionArchive?.saveScene(
      document,
      this.session.revision,
    );
    const source = sourcePageId
      ? [...this.browsers].find(
          (browser) => browser.pageId === sourcePageId,
        )?.socket
      : undefined;
    this.broadcast(
      {
        kind: "session.apply",
        session: this.session,
        sourcePageId,
      },
      source,
    );
  }

  private recordTrace(entry: McpToolTraceEntry): void {
    this.reconstructionArchive?.appendTrace(entry);
    this.accumulateStageToolUsage(entry);
    this.traces.push(structuredClone(entry));
    if (this.traces.length > MAX_TRACE_EVENTS) {
      this.traces.splice(0, this.traces.length - MAX_TRACE_EVENTS);
    }
    this.broadcast({
      kind: "trace.record",
      entry: structuredClone(entry),
    });
  }

  private accumulateStageToolUsage(entry: McpToolTraceEntry): void {
    if (
      !this.reconstruction ||
      entry.phase === "started" ||
      entry.runId !== this.reconstruction.id ||
      !entry.stageId
    ) {
      return;
    }
    const stageIndex = this.reconstruction.stages.findIndex(
      (stage) => stage.id === entry.stageId,
    );
    if (stageIndex < 0) {
      return;
    }
    const stages = [...this.reconstruction.stages];
    const stage = stages[stageIndex]!;
    const durationMs = Math.max(0, entry.durationMs ?? 0);
    const failed = entry.phase === "failed" ? 1 : 0;
    const previousTool = stage.toolUsage.byTool[entry.tool] ?? {
      callCount: 0,
      failedCallCount: 0,
      durationMs: 0,
    };
    const timestamp = new Date().toISOString();
    stages[stageIndex] = {
      ...stage,
      updatedAt: timestamp,
      toolUsage: {
        callCount: stage.toolUsage.callCount + 1,
        failedCallCount:
          stage.toolUsage.failedCallCount + failed,
        durationMs: stage.toolUsage.durationMs + durationMs,
        byTool: {
          ...stage.toolUsage.byTool,
          [entry.tool]: {
            callCount: previousTool.callCount + 1,
            failedCallCount:
              previousTool.failedCallCount + failed,
            durationMs: previousTool.durationMs + durationMs,
          },
        },
      },
    };
    this.reconstruction = {
      ...this.reconstruction,
      stages,
      updatedAt: timestamp,
    };
    this.publishReconstruction();
  }

  private recordPicture(
    picture: CameraCapture,
    source?: WebSocket,
  ): void {
    const exists = this.pictures.some(
      (candidate) => candidate.pictureId === picture.pictureId,
    );
    if (!exists) {
      this.reconstructionArchive?.savePicture(picture);
      this.pictures.push(structuredClone(picture));
      if (this.pictures.length > MAX_PICTURES) {
        const removed = this.pictures.splice(
          0,
          this.pictures.length - MAX_PICTURES,
        );
        for (const expired of removed) {
          this.pictureRenderers.delete(expired.pictureId);
        }
      }
    }
    if (source) {
      this.pictureRenderers.set(picture.pictureId, source);
    }
    this.broadcast(
      {
        kind: "picture.record",
        picture: structuredClone(picture),
      },
      source,
    );
  }

  private commitScenePatch(
    patch: BrowserScenePatchDocument,
    sourcePageId?: string,
  ): void {
    const currentSession = this.session;
    if (!currentSession) {
      throw new Error("Cannot apply a scene patch before a full scene.");
    }
    const current = currentSession.document;
    if (
      current.source.kind !== patch.source.kind ||
      current.source.id !== patch.source.id
    ) {
      throw new Error("Cannot apply a scene patch to a different source.");
    }
    const currentMeshes = new Map(
      current.scene.meshes.map((mesh) => [mesh.id, mesh]),
    );
    const meshes = patch.scene.meshes.map((metadata) => {
      const currentMesh = currentMeshes.get(metadata.id);
      if (
        !currentMesh ||
        currentMesh.vertices.length !== metadata.vertexCount ||
        currentMesh.faces.length !== metadata.faceCount
      ) {
        throw new Error(
          `Scene patch changed mesh topology for ${metadata.id}.`,
        );
      }
      const { vertexCount, faceCount, ...mesh } = metadata;
      return {
        ...structuredClone(mesh),
        vertices: currentMesh.vertices,
        faces: currentMesh.faces,
      };
    });
    const document: BrowserSceneDocument = {
      source: structuredClone(patch.source),
      scene: {
        ...structuredClone(patch.scene),
        meshes,
      },
    };
    this.session = {
      revision: currentSession.revision + 1,
      document,
    };
    this.sceneSessions.set(
      sceneSourceKey(document.source),
      this.session,
    );
    this.serializedSessionDocument = undefined;
    this.queueSessionSave();
    this.reconstructionArchive?.saveScene(
      document,
      this.session.revision,
    );
    const source = sourcePageId
      ? [...this.browsers].find(
          (browser) => browser.pageId === sourcePageId,
        )?.socket
      : undefined;
    this.broadcast(
      {
        kind: "session.patch",
        revision: this.session.revision,
        document: structuredClone(patch),
        sourcePageId,
      },
      source,
    );
  }

  private queueSessionSave(
    session = this.session,
  ): void {
    if (!this.workspaceStateRoot || !session) {
      return;
    }
    const key = sceneSourceKey(session.document.source);
    this.pendingSessionSaves.set(key, session);
    if (this.sessionSaveQueued) {
      return;
    }
    this.sessionSaveQueued = true;
    this.sessionSavePromise = this.sessionSavePromise
      .catch((error: unknown) => {
        console.error(
          `[CADground workspace ${this.workspaceId}] A previous scene save failed. Retrying with the newest scene.`,
          error,
        );
      })
      .then(() => this.flushPendingSessionSaves());
    void this.sessionSavePromise.catch((error: unknown) => {
      console.error(
        `[CADground workspace ${this.workspaceId}] Scene persistence failed.`,
        error,
      );
    });
  }

  private async flushPendingSessionSaves(): Promise<void> {
    try {
      while (this.pendingSessionSaves.size > 0) {
        const pending = this.pendingSessionSaves.entries().next().value as
          | [string, SharedSessionSnapshot]
          | undefined;
        if (!pending) {
          return;
        }
        const [key, snapshot] = pending;
        this.pendingSessionSaves.delete(key);
        try {
          await this.persistSession(snapshot);
        } catch (error) {
          const pendingRevision = this.pendingSessionSaves.get(key)?.revision;
          if (
            pendingRevision === undefined ||
            pendingRevision < snapshot.revision
          ) {
            this.pendingSessionSaves.set(key, snapshot);
          }
          throw error;
        }
      }
    } finally {
      this.sessionSaveQueued = false;
    }
  }

  private async prepareModelScene(filename: string, inputPath: string, scene: string): Promise<SharedSessionSnapshot> {
    const { createModelProject } = await import("../import/modelProject");
    const file = new File([new Uint8Array(await readFile(inputPath))], filename);
    const document = await createModelProject(file);
    if (Buffer.byteLength(JSON.stringify(document)) + 1024 > MAX_BROWSER_MESSAGE_BYTES) {
      throw new WorkspaceFileError(413, "The display geometry exceeds the editor’s 64 MiB scene-message limit. Export a smaller selection to open it as a model.");
    }
    const existing = this.sceneSessions.get(scene);
    if (existing) {
      return existing;
    }
    // A failed first save must never appear in setup, the catalog or a
    // later browser session. A retry will prepare the original upload again.
    this.assertCanOpenScene(scene);
    const snapshot = { revision: 1, document };
    await this.persistSession(snapshot);
    return snapshot;
  }

  // Keep the existing format across restarts and Free-to-Pro moves.
  private async sceneFileSuffix(directory: string, compressNew = false): Promise<string> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (this.isMissingPath(error)) {
        return ".json";
      }
      throw error;
    }
    if (names.includes("latest.json.gz") || names.includes("previous.json.gz")) {
      return ".json.gz";
    }
    if (compressNew && !names.includes("latest.json") && !names.includes("previous.json")) {
      return ".json.gz";
    }
    return ".json";
  }

  private async persistSession(snapshot: SharedSessionSnapshot): Promise<void> {
    if (!this.workspaceStateRoot) {
      return;
    }
    const { source, scene } = snapshot.document;
    const directory = this.sceneStateDirectory(source);
    await mkdir(directory, { recursive: true });
    const suffix = source.kind === "model"
      ? await this.sceneFileSuffix(directory, this.uploadPolicy.tier === "free")
      : ".json";
    const options = { sessionRevision: snapshot.revision };
    const bytes = suffix === ".json.gz"
      ? await compressScene(JSON.stringify(createSceneExport(snapshot.document, options)), { level: 1 })
      : serializeSceneExport(snapshot.document, options);
    const temporary = resolve(directory, `.latest-${randomUUID()}.tmp`);
    const key = sceneSourceKey(source);
    const checkpoint = this.checkpointModelRevisions.get(key) !== scene.modelRevision;
    const checkpointDir = resolve(directory, "model-checkpoints");
    const checkpointTemp = resolve(checkpointDir, basename(temporary));
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      if (checkpoint) {
        // Both paths are replaced by rename, so later camera saves leave
        // the checkpoint intact without charging for the same mesh twice.
        await mkdir(checkpointDir, { recursive: true });
        if (this.uploadPolicy.tier === "free") {
          await link(temporary, checkpointTemp);
        } else {
          await writeFile(checkpointTemp, bytes, { flag: "wx" });
        }
        await this.rotateSceneFile(checkpointDir, suffix, checkpointTemp);
      }
      await this.rotateSceneFile(directory, suffix, temporary);
      this.checkpointModelRevisions.set(key, scene.modelRevision);
    } catch (error) {
      await rm(temporary, { force: true });
      if (checkpoint) {
        await rm(checkpointTemp, { force: true });
      }
      throw error;
    }
  }

  private async rotateSceneFile(directory: string, suffix: string, temporary: string): Promise<void> {
    const latest = resolve(directory, "latest" + suffix);
    try {
      await rename(latest, resolve(directory, "previous" + suffix));
    } catch (error) {
      if (!this.isMissingPath(error)) {
        throw error;
      }
    }
    await rename(temporary, latest);
  }

  private sceneRoot(
    source: BrowserSceneDocument["source"],
  ): string {
    if (!this.workspaceStateRoot) {
      throw new Error(
        `CADground workspace ${this.workspaceId} has no persistent state root.`,
      );
    }
    return resolve(
      this.workspaceStateRoot,
      "scenes",
      sceneStorageId(source),
    );
  }

  private activeSceneDataRoot(): string {
    if (!this.session) {
      throw new Error(
        `CADground workspace ${this.workspaceId} has no active scene.`,
      );
    }
    const workspaceRoot =
      this.workspaceStateRoot ??
      resolve(DEFAULT_WORKSPACE_STATE_ROOT, this.workspaceId);
    return resolve(
      workspaceRoot,
      "scenes",
      sceneStorageId(this.session.document.source),
    );
  }

  private sceneStateDirectory(
    source: BrowserSceneDocument["source"],
  ): string {
    return resolve(this.sceneRoot(source), "scene");
  }

  private atlasPath(): string | undefined {
    if (!this.workspaceStateRoot || !this.session) {
      return undefined;
    }
    return resolve(
      this.sceneRoot(this.session.document.source),
      "scene-atlas",
      "latest.json",
    );
  }

  private queueAtlasSave(): void {
    const path = this.atlasPath();
    const snapshot = this.sceneAtlas
      ? structuredClone(this.sceneAtlas)
      : undefined;
    if (!path) {
      return;
    }
    this.atlasSavePromise = this.atlasSavePromise.then(async () => {
      await mkdir(resolve(path, ".."), { recursive: true });
      if (!snapshot) {
        await unlink(path).catch((error: unknown) => {
          if (!this.isMissingPath(error)) {
            throw error;
          }
        });
        return;
      }
      const temporaryPath = `${path}.${randomUUID()}.tmp`;
      await writeFile(
        temporaryPath,
        `${JSON.stringify(snapshot)}\n`,
        "utf8",
      );
      await rename(temporaryPath, path);
    });
    void this.atlasSavePromise.catch((error: unknown) => {
      console.error(
        `[CADground workspace ${this.workspaceId}] Scene-atlas persistence failed.`,
        error,
      );
    });
  }

  private async restorePersistedAtlas(): Promise<void> {
    const path = this.atlasPath();
    if (!path) {
      return;
    }
    let contents: string;
    try {
      contents = await readFile(path, "utf8");
    } catch (error) {
      if (this.isMissingPath(error)) {
        return;
      }
      throw error;
    }
    const parsed = JSON.parse(contents) as SceneAtlasState;
    if (
      parsed.version !== 1 ||
      !parsed.key?.trim() ||
      !parsed.scenePointAssetId?.trim() ||
      !Array.isArray(parsed.pictureIds) ||
      !Array.isArray(parsed.patches)
    ) {
      throw new Error(`Persisted scene atlas is invalid: ${path}`);
    }
    this.sceneAtlas = parsed;
  }

  private currentSceneAtlasSummary(): SceneAtlasSummary {
    return summarizeSceneAtlas(this.sceneAtlas);
  }

  private async observeAtlasPicture(
    pictureId: string,
  ): Promise<SceneAtlasSummary> {
    const picture = this.validationPicture(pictureId);
    this.assertCurrentValidationPicture(picture);
    if (
      !picture.geometry.scenePoints ||
      !picture.visibility.pointCloud ||
      picture.visibility.sourceMesh === true ||
      picture.visibility.cad ||
      picture.visibility.residualHeatmap ||
      picture.focus ||
      picture.regionBoundsImage ||
      (picture.projection?.kind === "orthographic" &&
        picture.projection.sectionThickness !== undefined)
    ) {
      throw new Error(
        `Scene-atlas picture ${pictureId} must be an unfocused clean full-depth point-cloud-only picture.`,
      );
    }
    const asset = picture.geometry.scenePoints;
    const key = `${picture.scene.source.kind}:${picture.scene.source.id}:${asset.id}`;
    if (!this.sceneAtlas || this.sceneAtlas.key !== key) {
      this.sceneAtlas = await createSceneAtlas(
        key,
        asset.id,
        asset.path,
      );
    }
    this.sceneAtlas = await observeSceneAtlas(
      this.sceneAtlas,
      picture.pictureId,
      picture.geometry.visiblePoints.path,
      picture.camera.forward,
    );
    this.queueAtlasSave();
    return this.currentSceneAtlasSummary();
  }

  private async restorePersistedSession(): Promise<void> {
    if (!this.workspaceStateRoot) {
      return;
    }
    const candidates: Array<{
      session: SharedSessionSnapshot;
      path: string;
      modifiedAt: number;
    }> = [];
    const scenesRoot = resolve(this.workspaceStateRoot, "scenes");
    let sceneDirectories: Dirent[];
    try {
      sceneDirectories = await readdir(scenesRoot, { withFileTypes: true });
    } catch (error) {
      if (!this.isMissingPath(error)) {
        throw error;
      }
      sceneDirectories = [];
    }
    for (const entry of sceneDirectories) {
      if (!entry.isDirectory()) {
        continue;
      }
      const restored = await this.readPersistedSession(
        resolve(scenesRoot, entry.name, "scene"),
      );
      if (!restored) {
        continue;
      }
      const expectedDirectory = sceneStorageId(
        restored.session.document.source,
      );
      if (entry.name !== expectedDirectory) {
        throw new Error(
          `Scene directory ${entry.name} contains ${sceneSourceKey(restored.session.document.source)}; expected ${expectedDirectory}.`,
        );
      }
      const key = sceneSourceKey(restored.session.document.source);
      if (this.sceneSessions.has(key)) {
        throw new Error(
          `CADground workspace ${this.workspaceId} contains duplicate persisted scene ${key}.`,
        );
      }
      this.sceneSessions.set(key, restored.session);
      // When recovering a previous save, the latest checkpoint can be
      // the same damaged file. Rebuild it on the next save.
      if (basename(restored.path).startsWith("latest.")) {
        await this.restoreModelCheckpointRevision(restored.path, key);
      }
      candidates.push({
        ...restored,
        modifiedAt: (await stat(restored.path)).mtimeMs,
      });
    }

    const legacy = await this.readPersistedSession(
      resolve(this.workspaceStateRoot, "scene"),
    );
    if (legacy) {
      const legacyKey = sceneSourceKey(legacy.session.document.source);
      if (!this.sceneSessions.has(legacyKey)) {
        this.sceneSessions.set(legacyKey, legacy.session);
        await this.persistSession(legacy.session);
        const directory = this.sceneStateDirectory(legacy.session.document.source);
        const migratedPath = resolve(directory, "latest" + await this.sceneFileSuffix(directory));
        candidates.push({
          session: legacy.session,
          path: migratedPath,
          modifiedAt: (await stat(migratedPath)).mtimeMs,
        });
        console.log(
          `[CADground workspace ${this.workspaceId}] migrated ${legacyKey} from ${legacy.path} into per-scene storage.`,
        );
      }
    }

    const active = candidates.sort(
      (left, right) => right.modifiedAt - left.modifiedAt,
    )[0];
    if (!active) {
      return;
    }
    this.useSceneSession(active.session);
    console.log(
      `[CADground workspace ${this.workspaceId}] restored ${this.activeSceneKey} at session revision ${active.session.revision}, model revision ${active.session.document.scene.modelRevision} from ${active.path}.`,
    );
  }

  private async readPersistedSession(
    sceneDirectory: string,
  ): Promise<
    | { session: SharedSessionSnapshot; path: string }
    | undefined
  > {
    const suffix = await this.sceneFileSuffix(sceneDirectory);
    const latestPath = resolve(sceneDirectory, "latest" + suffix);
    const previousPath = resolve(sceneDirectory, "previous" + suffix);
    let contents: string;
    let restoredPath = latestPath;
    try {
      contents = await readSceneFile(latestPath);
    } catch (error) {
      if (!this.isMissingPath(error)) {
        console.error(
          `[CADground workspace ${this.workspaceId}] Could not read ${latestPath}. Trying the previous scene.`,
          error,
        );
      }
      try {
        contents = await readSceneFile(previousPath);
        restoredPath = previousPath;
      } catch (previousError) {
        if (
          this.isMissingPath(error) &&
          this.isMissingPath(previousError)
        ) {
          return;
        }
        throw new Error(
          `Could not restore CADground workspace ${this.workspaceId} scene from ${latestPath} or ${previousPath}.`,
          { cause: previousError },
        );
      }
    }

    let restored;
    try {
      restored = parseSceneExport(contents);
    } catch (error) {
      if (restoredPath === previousPath) {
        throw new Error(
          `The previous scene at ${previousPath} for CADground workspace ${this.workspaceId} is invalid.`,
          { cause: error },
        );
      }
      console.error(
        `[CADground workspace ${this.workspaceId}] ${latestPath} is invalid. Trying the previous scene.`,
        error,
      );
      const previousContents = await readSceneFile(previousPath);
      restored = parseSceneExport(previousContents);
      restoredPath = previousPath;
    }
    const revision = restored.sessionRevision ?? 1;
    if (!Number.isInteger(revision) || revision < 1) {
      throw new Error(
        `Persisted CADground scene ${restoredPath} has invalid session revision ${revision}.`,
      );
    }
    return {
      session: {
        revision,
        document: structuredClone(restored.document),
      },
      path: restoredPath,
    };
  }

  private async restoreModelCheckpointRevision(
    scenePath: string,
    key: string,
  ): Promise<void> {
    const path = resolve(
      dirname(scenePath),
      "model-checkpoints",
      scenePath.endsWith(".gz") ? "latest.json.gz" : "latest.json",
    );
    let contents: string;
    try {
      contents = await readSceneFile(path);
    } catch (error) {
      if (this.isMissingPath(error)) {
        return;
      }
      throw error;
    }
    const checkpoint = parseSceneExport(contents);
    const checkpointKey = sceneSourceKey(checkpoint.document.source);
    if (checkpointKey !== key) {
      throw new Error(
        `Model checkpoint ${path} belongs to ${checkpointKey}, not ${key}.`,
      );
    }
    this.checkpointModelRevisions.set(
      key,
      checkpoint.document.scene.modelRevision,
    );
  }

  private isMissingPath(error: unknown): boolean {
    return (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    );
  }

  private async restoreConversions(): Promise<void> {
    const roots = [...new Set([
      this.conversionRoot,
      this.projectConversionRoot,
    ])];
    for (const root of roots) {
      await this.restoreConversionsFrom(root);
    }
  }

  private async restoreConversionsFrom(conversionRoot: string): Promise<void> {
    let directories;
    try {
      directories = await readdir(conversionRoot, {
        withFileTypes: true,
      });
    } catch (error) {
      if (this.isMissingPath(error)) {
        return;
      }
      throw new Error(
        `Could not inspect point-cloud conversions in ${conversionRoot}.`,
        { cause: error },
      );
    }

    for (const entry of directories) {
      if (
        !entry.isDirectory() ||
        entry.name.startsWith(".") ||
        entry.name === "workspaces"
      ) {
        continue;
      }
      const directory = resolve(conversionRoot, entry.name);
      const manifestPath = resolve(directory, "manifest.json");
      let manifest: PointCloudConversionManifest;
      try {
        const parsed = JSON.parse(
          await readFile(manifestPath, "utf8"),
        ) as Partial<PointCloudConversionManifest>;
        if (
          parsed.schemaVersion !== 1 ||
          typeof parsed.createdAt !== "string" ||
          !["ready", "preserved-only", "failed"].includes(
            parsed.status ?? "",
          ) ||
          typeof parsed.source?.name !== "string"
        ) {
          throw new Error("The conversion manifest has an invalid shape.");
        }
        manifest = parsed as PointCloudConversionManifest;
      } catch (error) {
        if (this.isMissingPath(error)) {
          console.error(
            `[CADground workspace ${this.workspaceId}] Conversion ${entry.name} is missing its manifest ${manifestPath}.`,
            error,
          );
          continue;
        }
        console.error(
          `[CADground workspace ${this.workspaceId}] Could not restore conversion ${entry.name} from ${manifestPath}.`,
          error,
        );
        continue;
      }

      this.sharedConversions.set(entry.name, {
        manifest: structuredClone(manifest),
        outputDirectory: directory,
        manifestPath,
      });
      if (manifest.status !== "ready" || !manifest.preview) {
        continue;
      }
      const previewPath = resolve(directory, manifest.preview.path);
      if (!previewPath.startsWith(`${directory}${sep}`)) {
        console.error(
          `[CADground workspace ${this.workspaceId}] Conversion ${entry.name} has a preview path outside its conversion directory: ${manifest.preview.path}`,
        );
        continue;
      }
      try {
        const details = await stat(previewPath);
        if (!details.isFile()) {
          throw new Error(`${previewPath} is not a file.`);
        }
      } catch (error) {
        console.error(
          `[CADground workspace ${this.workspaceId}] Conversion ${entry.name} is missing its preview ${previewPath}.`,
          error,
        );
        continue;
      }
      if (this.uploadPolicy.tier === "free" && conversionRoot === this.projectConversionRoot &&
          manifest.backend?.name === "passthrough" && manifest.preview.path === `source/${manifest.source.name}`) {
        try {
          await this.shareExistingScan(entry.name, manifest.source);
        } catch (error) {
          // A scan can still be opened if reclaiming its duplicate storage failed.
          console.error(`[CADground workspace ${this.workspaceId}] Could not share scan ${entry.name}.`, error);
        }
      }
      this.sharedClouds.set(entry.name, {
        path: previewPath,
        name: manifest.preview.name,
      });
    }
  }

  // Older Free projects stored a second complete copy. Only replace the
  // managed copy when both files still match the original conversion.
  private async shareExistingScan(id: string, source: PointCloudConversionManifest["source"]): Promise<void> {
    if (basename(source.name) !== source.name) {
      return;
    }
    let upload: string;
    try {
      upload = await resolveWorkspacePath(this.projectRoot, `files/${source.name}`);
    } catch (error) {
      if (this.isMissingPath(error)) {
        return; // The user removed the upload. The conversion is the only copy.
      }
      throw error;
    }
    const preserved = await resolveWorkspacePath(this.projectRoot, `.cadground/conversions/${id}/source/${source.name}`);
    const original = await lstat(upload);
    const copy = await lstat(preserved);
    if (!original.isFile() || !copy.isFile() || original.dev !== copy.dev || original.ino === copy.ino ||
        original.size !== source.byteLength || copy.size !== source.byteLength) {
      return;
    }
    const temporary = resolve(dirname(preserved), `.share-${randomUUID()}.tmp`);
    await link(upload, temporary);
    try {
      if (await sha256File(temporary) === source.sha256 && await sha256File(preserved) === source.sha256) {
        await rename(temporary, preserved);
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async restoreStoredSharedClouds(): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.cloudRoot, { withFileTypes: true });
    } catch (error) {
      if (this.isMissingPath(error)) {
        return;
      }
      throw error;
    }
    const files = new Set(
      entries.filter(entry => entry.isFile()).map(entry => entry.name),
    );
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const names = new Map<string, string>();
    for (const file of files) {
      const id = file.slice(0, -5);
      if (!file.endsWith(".json") || !uuid.test(id)) {
        continue;
      }
      const metadata = JSON.parse(
        await readFile(resolve(this.cloudRoot, file), "utf8"),
      );
      if (
        typeof metadata?.name !== "string" ||
        ![".pcd", ".ply"].includes(extname(metadata.name).toLowerCase())
      ) {
        throw new Error(`Shared point-cloud metadata ${file} has an invalid filename.`);
      }
      names.set(id, metadata.name);
    }
    // Older uploads have no sidecar; a saved scene still records their original name.
    for (const session of this.sceneSessions.values()) {
      const source = session.document.source;
      if (source.kind === "shared-file" && !names.has(source.id)) {
        names.set(source.id, source.name);
      }
    }
    for (const [id, name] of names) {
      const extension = extname(name).toLowerCase();
      const file = `${id}${extension}`;
      if (
        !uuid.test(id) || ![".pcd", ".ply"].includes(extension) ||
        !files.has(file) || this.sharedClouds.has(id)
      ) {
        continue;
      }
      this.sharedClouds.set(id, { path: resolve(this.cloudRoot, file), name });
    }
  }

  private async restoreArchivedSharedClouds(): Promise<void> {
    if (!this.reconstructionRoot) {
      return;
    }
    const runs = await readdir(this.reconstructionRoot, {
      withFileTypes: true,
    }).catch(() => []);
    for (const run of runs) {
      if (!run.isDirectory()) {
        continue;
      }
      const directory = resolve(this.reconstructionRoot, run.name);
      const sceneContents = await readFile(
        resolve(directory, "scene", "latest.json"),
        "utf8",
      ).catch(() => undefined);
      if (!sceneContents) {
        continue;
      }
      let source: BrowserSceneDocument["source"];
      try {
        source = parseSceneExport(sceneContents).document.source;
      } catch {
        continue;
      }
      if (
        source.kind !== "shared-file" ||
        this.sharedClouds.has(source.id)
      ) {
        continue;
      }
      const sourceDirectory = resolve(directory, "source");
      const files = await readdir(sourceDirectory, {
        withFileTypes: true,
      }).catch(() => []);
      const archived = files.find(
        (file) =>
          file.isFile() &&
          [".pcd", ".ply", ".glb"].includes(
            extname(file.name).toLowerCase(),
          ),
      );
      if (!archived) {
        continue;
      }
      this.sharedClouds.set(source.id, {
        path: resolve(sourceDirectory, archived.name),
        name: source.name,
      });
    }
  }

  private picturePngBuffer(picture: CameraCapture): Buffer {
    const match = /^data:image\/png;base64,(.+)$/s.exec(
      picture.dataUrl,
    );
    if (!match?.[1]) {
      throw new Error(
        `Picture ${picture.pictureId} does not contain a PNG data URL.`,
      );
    }
    return Buffer.from(match[1], "base64");
  }

  private async measureRegistrationImages(
    targetId: string,
    empty: CameraCapture,
    cloudOnly: CameraCapture,
    cadOnly: CameraCapture,
    visibleTargetIds: string[],
  ): Promise<RegistrationImageMetrics> {
    const decoded = await Promise.all(
      [empty, cloudOnly, cadOnly].map((picture) =>
        sharp(this.picturePngBuffer(picture))
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true }),
      ),
    );
    const background = decoded[0]!;
    const cloud = decoded[1]!;
    const cad = decoded[2]!;
    const width = background.info.width;
    const height = background.info.height;
    const channels = background.info.channels;
    for (const image of [cloud, cad]) {
      if (
        image.info.width !== width ||
        image.info.height !== height ||
        image.info.channels !== channels
      ) {
        throw new Error(
          "Registration pictures must have identical pixel dimensions.",
        );
      }
    }

    const targetBounds = cadOnly.visibleObjects
      .filter(({ id }) => visibleTargetIds.includes(id))
      .map(({ screenBounds }) => screenBounds);
    if (targetBounds.length === 0) {
      throw new Error(
        `No screen bounds are available for registration target ${targetId}.`,
      );
    }
    const rawMinX = Math.min(
      ...targetBounds.map(({ min }) => min[0]),
    );
    const rawMinY = Math.min(
      ...targetBounds.map(({ min }) => min[1]),
    );
    const rawMaxX = Math.max(
      ...targetBounds.map(({ max }) => max[0]),
    );
    const rawMaxY = Math.max(
      ...targetBounds.map(({ max }) => max[1]),
    );
    const padding = Math.max(
      12,
      Math.round(
        Math.max(rawMaxX - rawMinX, rawMaxY - rawMinY) * 0.25,
      ),
    );
    const minX = Math.max(0, Math.floor(rawMinX - padding));
    const minY = Math.max(0, Math.floor(rawMinY - padding));
    const maxX = Math.min(width - 1, Math.ceil(rawMaxX + padding));
    const maxY = Math.min(height - 1, Math.ceil(rawMaxY + padding));
    const roiWidth = maxX - minX + 1;
    const roiHeight = maxY - minY + 1;
    if (
      !Number.isFinite(roiWidth) ||
      !Number.isFinite(roiHeight) ||
      roiWidth <= 0 ||
      roiHeight <= 0
    ) {
      throw new Error(
        `Registration target ${targetId} has invalid screen bounds.`,
      );
    }

    const foregroundMask = (
      image: Buffer,
    ): Uint8Array => {
      const mask = new Uint8Array(roiWidth * roiHeight);
      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          const sourceIndex = (y * width + x) * channels;
          let maximumDifference = 0;
          for (
            let channel = 0;
            channel < Math.min(3, channels);
            channel += 1
          ) {
            maximumDifference = Math.max(
              maximumDifference,
              Math.abs(
                image[sourceIndex + channel]! -
                  background.data[sourceIndex + channel]!,
              ),
            );
          }
          if (
            maximumDifference >= REGISTRATION_PIXEL_DIFFERENCE
          ) {
            mask[(y - minY) * roiWidth + (x - minX)] = 1;
          }
        }
      }
      return mask;
    };

    const dilate = (
      mask: Uint8Array,
      radius: number,
    ): Uint8Array => {
      const stride = roiWidth + 1;
      const integral = new Uint32Array(
        stride * (roiHeight + 1),
      );
      for (let y = 0; y < roiHeight; y += 1) {
        let rowSum = 0;
        for (let x = 0; x < roiWidth; x += 1) {
          rowSum += mask[y * roiWidth + x]!;
          integral[(y + 1) * stride + x + 1] =
            integral[y * stride + x + 1]! + rowSum;
        }
      }
      const expanded = new Uint8Array(mask.length);
      for (let y = 0; y < roiHeight; y += 1) {
        const top = Math.max(0, y - radius);
        const bottom = Math.min(roiHeight - 1, y + radius);
        for (let x = 0; x < roiWidth; x += 1) {
          const left = Math.max(0, x - radius);
          const right = Math.min(roiWidth - 1, x + radius);
          const sum =
            integral[(bottom + 1) * stride + right + 1]! -
            integral[top * stride + right + 1]! -
            integral[(bottom + 1) * stride + left]! +
            integral[top * stride + left]!;
          if (sum > 0) {
            expanded[y * roiWidth + x] = 1;
          }
        }
      }
      return expanded;
    };

    const cloudMask = foregroundMask(cloud.data);
    const cadMask = foregroundMask(cad.data);
    const cloudDilated = dilate(
      cloudMask,
      REGISTRATION_DILATION_RADIUS,
    );
    const cadDilated = dilate(
      cadMask,
      REGISTRATION_DILATION_RADIUS,
    );
    let cloudPixelCount = 0;
    let cadPixelCount = 0;
    let supportedCadPixels = 0;
    let coveredCloudPixels = 0;
    let dilatedIntersection = 0;
    let dilatedUnion = 0;
    let cloudX = 0;
    let cloudY = 0;
    let cadX = 0;
    let cadY = 0;
    for (let index = 0; index < cloudMask.length; index += 1) {
      const x = index % roiWidth;
      const y = Math.floor(index / roiWidth);
      if (cloudMask[index]) {
        cloudPixelCount += 1;
        cloudX += x;
        cloudY += y;
        if (cadDilated[index]) {
          coveredCloudPixels += 1;
        }
      }
      if (cadMask[index]) {
        cadPixelCount += 1;
        cadX += x;
        cadY += y;
        if (cloudDilated[index]) {
          supportedCadPixels += 1;
        }
      }
      if (cloudDilated[index] && cadDilated[index]) {
        dilatedIntersection += 1;
      }
      if (cloudDilated[index] || cadDilated[index]) {
        dilatedUnion += 1;
      }
    }

    const cadSupport =
      cadPixelCount > 0 ? supportedCadPixels / cadPixelCount : 0;
    const cloudCoverage =
      cloudPixelCount > 0
        ? coveredCloudPixels / cloudPixelCount
        : 0;
    const silhouetteIou =
      dilatedUnion > 0 ? dilatedIntersection / dilatedUnion : 0;
    const roiDiagonal = Math.hypot(roiWidth, roiHeight);
    const centroidOffset =
      cloudPixelCount > 0 && cadPixelCount > 0
        ? Math.hypot(
            cloudX / cloudPixelCount - cadX / cadPixelCount,
            cloudY / cloudPixelCount - cadY / cadPixelCount,
          ) / roiDiagonal
        : 1;
    const areaRatio =
      cloudPixelCount > 0 ? cadPixelCount / cloudPixelCount : 0;

    const scene = this.session?.document.scene;
    const object =
      scene?.objects.find((candidate) => candidate.id === targetId) ??
      scene?.objects.find((candidate) =>
        [targetId, ...visibleTargetIds].some((id) =>
          this.objectComponentIds(candidate).includes(id),
        ),
      );
    let minimumCadSupport = 0.58;
    let minimumCloudCoverage = 0.35;
    let minimumSilhouetteIou = 0.25;
    let maximumCentroidOffset = 0.18;
    let minimumAreaRatio = 0.2;
    let maximumAreaRatio = 5;
    if (
      object?.representation === "regional-poisson" ||
      object?.representation === "source-topology"
    ) {
      minimumCadSupport = 0.68;
      minimumCloudCoverage = 0.55;
      minimumSilhouetteIou = 0.4;
      maximumCentroidOffset = 0.12;
      minimumAreaRatio = 0.4;
      maximumAreaRatio = 2.5;
    } else if (object?.class === "opening") {
      minimumCadSupport = 0.58;
      minimumCloudCoverage = 0.12;
      minimumSilhouetteIou = 0.12;
      maximumCentroidOffset = 0.2;
      minimumAreaRatio = 0.05;
      maximumAreaRatio = 10;
    } else if (object?.class === "context") {
      minimumCadSupport = 0.48;
      minimumCloudCoverage = 0.25;
      minimumSilhouetteIou = 0.18;
      maximumCentroidOffset = 0.2;
      minimumAreaRatio = 0.1;
      maximumAreaRatio = 8;
    } else if (
      object?.class === "fixture" ||
      object?.class === "manufactured" ||
      object?.class === "freeform"
    ) {
      minimumCadSupport = 0.62;
      minimumCloudCoverage = 0.42;
      minimumSilhouetteIou = 0.3;
      maximumCentroidOffset = 0.14;
      minimumAreaRatio = 0.25;
      maximumAreaRatio = 4;
    }

    const reasons: string[] = [];
    if (cloudPixelCount < 64) {
      reasons.push("Cloud-only picture has too little target evidence.");
    }
    if (cadPixelCount < 64) {
      reasons.push("CAD-only picture has too little visible geometry.");
    }
    if (cadSupport < minimumCadSupport) {
      reasons.push(
        `Measured CAD support ${cadSupport.toFixed(3)} is below ${minimumCadSupport.toFixed(3)}.`,
      );
    }
    if (cloudCoverage < minimumCloudCoverage) {
      reasons.push(
        `Measured cloud coverage ${cloudCoverage.toFixed(3)} is below ${minimumCloudCoverage.toFixed(3)}.`,
      );
    }
    if (silhouetteIou < minimumSilhouetteIou) {
      reasons.push(
        `Measured silhouette IoU ${silhouetteIou.toFixed(3)} is below ${minimumSilhouetteIou.toFixed(3)}.`,
      );
    }
    if (centroidOffset > maximumCentroidOffset) {
      reasons.push(
        `Measured centroid offset ${centroidOffset.toFixed(3)} exceeds ${maximumCentroidOffset.toFixed(3)}.`,
      );
    }
    if (
      areaRatio < minimumAreaRatio ||
      areaRatio > maximumAreaRatio
    ) {
      reasons.push(
        `Measured CAD/cloud pixel-area ratio ${areaRatio.toFixed(3)} is outside ${minimumAreaRatio.toFixed(3)}–${maximumAreaRatio.toFixed(3)}.`,
      );
    }
    const rounded = (value: number): number =>
      Number(value.toFixed(6));
    return {
      differenceThreshold: REGISTRATION_PIXEL_DIFFERENCE,
      dilationRadius: REGISTRATION_DILATION_RADIUS,
      cloudPixelCount,
      cadPixelCount,
      cadSupport: rounded(cadSupport),
      cloudCoverage: rounded(cloudCoverage),
      silhouetteIou: rounded(silhouetteIou),
      centroidOffset: rounded(centroidOffset),
      areaRatio: rounded(areaRatio),
      passed: reasons.length === 0,
      reasons,
    };
  }

  private async recordRegistrationReview(
    input: RegistrationReviewInput,
  ): Promise<{
    review: RegistrationReviewRecord;
    target: ReconstructionGateState["registrationTargets"][number];
  }> {
    const scene = this.session?.document.scene;
    const source = this.session?.document.source;
    if (!scene || !source) {
      throw new Error("The shared scene is unavailable.");
    }
    const componentIds = this.registrationTargetComponents(input.targetId);
    const empty = this.validationPicture(input.emptyPictureId);
    const cloudOnly = this.validationPicture(input.cloudOnlyPictureId);
    const cadOnly = this.validationPicture(input.cadOnlyPictureId);
    const overlay = this.validationPicture(input.overlayPictureId);
    if (
      new Set([
        empty.pictureId,
        cloudOnly.pictureId,
        cadOnly.pictureId,
        overlay.pictureId,
      ]).size !== 4
    ) {
      throw new Error(
        "A registration review requires four distinct pictures.",
      );
    }
    for (const picture of [
      empty,
      cloudOnly,
      cadOnly,
      overlay,
    ]) {
      this.assertCurrentValidationPicture(picture);
      if (picture.visibility.residualHeatmap) {
        throw new Error(
          "Registration pictures must hide the residual heatmap.",
        );
      }
      if (picture.visibility.sourceMesh === true) {
        throw new Error(
          "Registration pictures must hide the textured source mesh.",
        );
      }
    }
    if (
      empty.visibility.sourceMesh === true ||
      empty.visibility.pointCloud ||
      empty.visibility.cad
    ) {
      throw new Error(
        "The empty registration picture must hide both the point cloud and CAD.",
      );
    }
    if (
      !cloudOnly.visibility.pointCloud ||
      cloudOnly.visibility.cad
    ) {
      throw new Error(
        "The cloud-only picture must show the point cloud and hide CAD.",
      );
    }
    if (
      cadOnly.visibility.pointCloud ||
      !cadOnly.visibility.cad
    ) {
      throw new Error(
        "The CAD-only picture must hide the point cloud and show CAD.",
      );
    }
    if (!overlay.visibility.pointCloud || !overlay.visibility.cad) {
      throw new Error(
        "The overlay picture must show both point cloud and CAD.",
      );
    }
    if (
      !this.sameCamera(empty, cloudOnly) ||
      !this.sameCamera(empty, cadOnly) ||
      !this.sameCamera(empty, overlay)
    ) {
      throw new Error(
        "Registration pictures must use exactly the same camera pose and field of view.",
      );
    }
    const focus = empty.focus;
    if (
      !focus ||
      JSON.stringify(focus) !== JSON.stringify(cloudOnly.focus) ||
      JSON.stringify(focus) !== JSON.stringify(cadOnly.focus) ||
      JSON.stringify(focus) !== JSON.stringify(overlay.focus)
    ) {
      throw new Error(
        "Registration pictures must share one unchanged focus volume.",
      );
    }
    if (!focus.objectIds?.includes(input.targetId)) {
      throw new Error(
        `Focus object_ids must explicitly include registration target ${input.targetId}.`,
      );
    }
    if (
      !cloudOnly.visibleObjects.some(
        (object) => object.kind === "point-cloud",
      ) ||
      !overlay.visibleObjects.some(
        (object) => object.kind === "point-cloud",
      )
    ) {
      throw new Error(
        "The cloud-only and overlay pictures must contain visible point-cloud evidence.",
      );
    }
    const cadVisible = new Set(
      cadOnly.visibleObjects.map((object) => object.id),
    );
    const overlayVisible = new Set(
      overlay.visibleObjects.map((object) => object.id),
    );
    const visibleTargetIds = componentIds.filter(
      (id) => cadVisible.has(id) && overlayVisible.has(id),
    );
    if (visibleTargetIds.length === 0) {
      throw new Error(
        `No member of registration target ${input.targetId} is visible in both the CAD-only and overlay pictures.`,
      );
    }
    const notes = input.notes.trim();
    if (notes.length < 8) {
      throw new Error(
        "Registration review notes must describe the checked boundaries or remaining mismatch.",
      );
    }
    const imageMetrics = await this.measureRegistrationImages(
      input.targetId,
      empty,
      cloudOnly,
      cadOnly,
      visibleTargetIds,
    );
    const passed =
      Object.values(input.agreement).every(Boolean) &&
      imageMetrics.passed;
    const review: RegistrationReviewRecord = {
      ...structuredClone(input),
      notes,
      id: `registration-${randomUUID()}`,
      reviewedAt: new Date().toISOString(),
      modelRevision: scene.modelRevision,
      sceneSource: structuredClone(source),
      camera: structuredClone(overlay.camera),
      focus: structuredClone(focus),
      visibleTargetIds,
      imageMetrics,
      passed,
    };
    this.registrationReviews.push(review);
    this.reconstructionArchive?.appendRegistrationReview(review);
    this.trimValidationReviews(this.registrationReviews);
    const target = this.reconstructionGateState().registrationTargets.find(
      (candidate) => candidate.id === input.targetId,
    );
    if (!target) {
      throw new Error(
        `Registration target ${input.targetId} is no longer present.`,
      );
    }
    return {
      review: structuredClone(review),
      target: structuredClone(target),
    };
  }

  private recordRelationshipReview(
    input: RelationshipReviewInput,
  ): {
    review: RelationshipReviewRecord;
    relationship: PotentialRelationship;
    resolved: boolean;
  } {
    const scene = this.session?.document.scene;
    const source = this.session?.document.source;
    if (!scene || !source) {
      throw new Error("The shared scene is unavailable.");
    }
    const entityIds = new Set(this.cadEntityIds());
    if (
      input.leftId === input.rightId ||
      !entityIds.has(input.leftId) ||
      !entityIds.has(input.rightId)
    ) {
      throw new Error(
        "Relationship reviews require two distinct current CAD entity IDs.",
      );
    }
    const normalizedPairId = this.relationshipPairId(
      input.leftId,
      input.rightId,
    );
    const relationship = analyzeRelationships(scene).potentialRelationships.find(
      (candidate) => candidate.pairId === normalizedPairId,
    );
    if (!relationship) {
      throw new Error(
        `No current cross-target contact or intersection exists for ${normalizedPairId}.`,
      );
    }
    if (
      relationship.kind === "intersection" &&
      input.relationship !== "intentional-penetration" &&
      input.relationship !== "false-positive"
    ) {
      throw new Error(
        "A volumetric intersection may only be accepted as intentional-penetration or false-positive.",
      );
    }
    const first = this.validationPicture(input.pictureIds[0]);
    const second = this.validationPicture(input.pictureIds[1]);
    if (first.pictureId === second.pictureId) {
      throw new Error(
        "Relationship review pictures must be distinct.",
      );
    }
    for (const picture of [first, second]) {
      this.assertCurrentValidationPicture(picture);
      if (
        !picture.visibility.pointCloud ||
        picture.visibility.sourceMesh === true ||
        !picture.visibility.cad ||
        picture.visibility.residualHeatmap
      ) {
        throw new Error(
          "Relationship review pictures must be clean point-cloud/CAD overlays.",
        );
      }
      const visibleIds = new Set(
        picture.visibleObjects.map((object) => object.id),
      );
      if (
        !visibleIds.has(input.leftId) ||
        !visibleIds.has(input.rightId)
      ) {
        throw new Error(
          "Both relationship entities must be visible in every review picture.",
        );
      }
    }
    if (
      !this.sufficientlyDifferentViews(
        first,
        second,
        scene.pointCloud.volume.halfExtents.map(
          (extent) => extent * 2,
        ) as [number, number, number],
      )
    ) {
      throw new Error(
        "Relationship review pictures must use meaningfully different camera positions and directions.",
      );
    }
    const notes = input.notes.trim();
    if (notes.length < 8) {
      throw new Error(
        "Relationship review notes must explain why the contact is intentional or a false positive.",
      );
    }
    const review: RelationshipReviewRecord = {
      ...structuredClone(input),
      leftId: relationship.leftId,
      rightId: relationship.rightId,
      pictureIds: [first.pictureId, second.pictureId],
      notes,
      id: `relationship-${randomUUID()}`,
      reviewedAt: new Date().toISOString(),
      modelRevision: scene.modelRevision,
      sceneSource: structuredClone(source),
      pairId: normalizedPairId,
      cameras: [
        structuredClone(first.camera),
        structuredClone(second.camera),
      ],
    };
    this.relationshipReviews.push(review);
    this.reconstructionArchive?.appendRelationshipReview(review);
    this.trimValidationReviews(this.relationshipReviews);
    return {
      review: structuredClone(review),
      relationship: structuredClone(relationship),
      resolved: this.relationshipReviewResolves(
        relationship,
        review,
      ),
    };
  }

  private objectTree(object: SceneObjectState): SceneObjectState[] {
    const scene = this.session?.document.scene;
    if (!scene) {
      return [];
    }
    const objectsById = new Map(
      scene.objects.map((candidate) => [candidate.id, candidate]),
    );
    const result: SceneObjectState[] = [];
    const visited = new Set<string>();
    const visit = (candidate: SceneObjectState): void => {
      if (visited.has(candidate.id)) {
        return;
      }
      visited.add(candidate.id);
      result.push(candidate);
      for (const childId of candidate.childObjectIds ?? []) {
        const child = objectsById.get(childId);
        if (child) {
          visit(child);
        }
      }
    };
    visit(object);
    return result;
  }

  private objectComponentIds(
    object: SceneObjectState,
    includeInferred = true,
  ): string[] {
    const tree = this.objectTree(object);
    const inferred = new Set(
      tree.flatMap((candidate) => candidate.inferredComponentIds ?? []),
    );
    return [
      ...new Set(
        tree
          .flatMap((candidate) => candidate.componentIds)
          .filter((id) => includeInferred || !inferred.has(id)),
      ),
    ];
  }

  private objectAtlasEvidenceState(
    object: SceneObjectState,
    finalEvidence?: ObjectFinalEvidence,
  ): {
    measurementPassed: boolean;
    finalPassed: boolean;
    measurementReasons: string[];
    finalReasons: string[];
  } {
    const scene = this.session?.document.scene;
    const source = this.session?.document.source;
    if (!scene || !source) {
      return {
        measurementPassed: false,
        finalPassed: false,
        measurementReasons: ["Evidence: the shared scene is unavailable."],
        finalReasons: ["Evidence: the shared scene is unavailable."],
      };
    }

    const measurementReasons: string[] = [];
    const finalReasons: string[] = [];
    const pictureById = new Map(
      this.pictures.map((picture) => [picture.pictureId, picture]),
    );
    const sourceMatches = (picture: CameraCapture): boolean =>
      JSON.stringify(picture.scene.source) === JSON.stringify(source);
    const currentRunMatches = (picture: CameraCapture): boolean =>
      !this.reconstruction ||
      picture.capturedAt >= this.reconstruction.startedAt;

    const discoveryPictureIds = object.discoveryPictureIds ?? [];
    if (discoveryPictureIds.length === 0) {
      measurementReasons.push(
        "Evidence: the object has no bound scene-atlas pictures.",
      );
    }
    const atlasPictureIds = new Set(this.sceneAtlas?.pictureIds ?? []);
    for (const pictureId of discoveryPictureIds) {
      const picture = pictureById.get(pictureId);
      if (!picture) {
        measurementReasons.push(
          `Evidence: atlas picture ${pictureId} is unavailable.`,
        );
        continue;
      }
      if (!atlasPictureIds.has(pictureId)) {
        measurementReasons.push(
          `Evidence: picture ${pictureId} is not part of the current scene atlas.`,
        );
      }
      if (!sourceMatches(picture)) {
        measurementReasons.push(
          `Evidence: atlas picture ${pictureId} belongs to another scene source.`,
        );
      }
      if (!currentRunMatches(picture)) {
        measurementReasons.push(
          `Evidence: atlas picture ${pictureId} predates the current reconstruction run.`,
        );
      }
      if (
        !picture.visibility.pointCloud ||
        picture.visibility.sourceMesh === true ||
        picture.visibility.cad ||
        picture.visibility.residualHeatmap ||
        picture.focus ||
        picture.regionBoundsImage ||
        (picture.projection?.kind === "orthographic" &&
          picture.projection.sectionThickness !== undefined)
      ) {
        measurementReasons.push(
          `Evidence: atlas picture ${pictureId} is not an unfocused clean full-depth point-cloud-only picture.`,
        );
      }
    }

    const extraction = object.surfaceExtraction;
    if (extraction?.status !== "ready") {
      measurementReasons.push(
        `Evidence: potential surface extraction is ${extraction?.status ?? "missing"}; use the detailed region workflow if it does not become ready.`,
      );
    } else {
      if (extraction.pointIds.length < 4) {
        measurementReasons.push(
          "Evidence: potential surface extraction contains fewer than four source points.",
        );
      }
      const extractionByPicture = new Map(
        extraction.pictures.map((picture) => [picture.pictureId, picture]),
      );
      for (const pictureId of discoveryPictureIds) {
        const pictureExtraction = extractionByPicture.get(pictureId);
        if (!pictureExtraction || pictureExtraction.pointIds.length === 0) {
          measurementReasons.push(
            `Evidence: atlas picture ${pictureId} has no mapped target-surface points.`,
          );
        }
      }
    }

    if (!object.planningVolume) {
      measurementReasons.push(
        "Evidence: the atlas-derived planning volume is unavailable.",
      );
    }
    if (object.evidence !== "observed" || object.confidence < 0.8) {
      measurementReasons.push(
        "Evidence: the atlas short path requires a directly observed object with confidence of at least 0.8; use the detailed region workflow.",
      );
    }

    if (!finalEvidence) {
      finalReasons.push(
        "Evidence: no shared final overlay evidence is attached.",
      );
    } else if (!("sharedOverlayPictureIds" in finalEvidence)) {
      finalReasons.push(
        "Evidence: orthogonal final evidence requires the detailed region workflow.",
      );
    } else {
      const currentGeometrySignature = objectGeometrySignature(
        scene,
        object.id,
      );
      if (finalEvidence.modelRevision !== scene.modelRevision) {
        finalReasons.push(
          "Evidence: shared final overlays do not reference the current model revision.",
        );
      }
      const overlayPictures: CameraCapture[] = [];
      const visibleComponents = new Set<string>();
      for (const pictureId of finalEvidence.sharedOverlayPictureIds) {
        const picture = pictureById.get(pictureId);
        if (!picture) {
          finalReasons.push(
            `Evidence: shared final overlay ${pictureId} is unavailable.`,
          );
          continue;
        }
        overlayPictures.push(picture);
        if (!sourceMatches(picture)) {
          finalReasons.push(
            `Evidence: shared final overlay ${pictureId} belongs to another scene source.`,
          );
        }
        if (!currentRunMatches(picture)) {
          finalReasons.push(
            `Evidence: shared final overlay ${pictureId} predates the current reconstruction run.`,
          );
        }
        if (
          picture.modelRevision !== scene.modelRevision ||
          picture.objectGeometrySignatures?.[object.id] !==
            currentGeometrySignature ||
          picture.visibility.sourceMesh === true ||
          !picture.visibility.pointCloud ||
          !picture.visibility.cad ||
          picture.visibility.residualHeatmap
        ) {
          finalReasons.push(
            `Evidence: shared final overlay ${pictureId} is not a clean cloud/CAD view of the current target geometry.`,
          );
        }
        for (const visible of picture.visibleObjects) {
          if (object.componentIds.includes(visible.id)) {
            visibleComponents.add(visible.id);
          }
        }
      }

      const missingComponents = object.componentIds.filter(
        (componentId) => !visibleComponents.has(componentId),
      );
      if (missingComponents.length > 0) {
        finalReasons.push(
          `Evidence: shared final overlays never show target components ${missingComponents.join(", ")}.`,
        );
      }
      let hasDiversePair = false;
      const maximumParallelDot = Math.cos((20 * Math.PI) / 180);
      for (let left = 0; left < overlayPictures.length; left += 1) {
        for (let right = left + 1; right < overlayPictures.length; right += 1) {
          const leftForward = overlayPictures[left]!.camera.forward;
          const rightForward = overlayPictures[right]!.camera.forward;
          const dot =
            leftForward[0] * rightForward[0] +
            leftForward[1] * rightForward[1] +
            leftForward[2] * rightForward[2];
          if (dot < maximumParallelDot) {
            hasDiversePair = true;
          }
        }
      }
      if (!hasDiversePair) {
        finalReasons.push(
          "Evidence: shared final overlays need at least two materially different camera directions.",
        );
      }

      const fitSummaries = overlayPictures
        .map((picture) => picture.fitEvaluation)
        .filter(
          (fit): fit is NonNullable<CameraCapture["fitEvaluation"]> =>
            fit !== undefined,
        );
      if (fitSummaries.length !== overlayPictures.length) {
        finalReasons.push(
          "Evidence: every shared final overlay must follow the same global point-cloud/CAD comparison.",
        );
      }
      if (
        new Set(fitSummaries.map(({ evaluatedAt }) => evaluatedAt)).size > 1
      ) {
        finalReasons.push(
          "Evidence: shared final overlays do not use one global point-cloud/CAD comparison.",
        );
      }
      const fit = fitSummaries[0];
      if (fit) {
        if (fit.focus) {
          finalReasons.push(
            "Evidence: shared final overlays require a global, not focused, point-cloud/CAD comparison.",
          );
        }
        if (
          fit.modelRevision !== scene.modelRevision ||
          fit.targetGeometrySignatures?.[object.id] !==
            currentGeometrySignature
        ) {
          finalReasons.push(
            "Evidence: the global point-cloud/CAD comparison does not match the current target geometry.",
          );
        }
        for (const picture of overlayPictures) {
          if (picture.capturedAt < fit.evaluatedAt) {
            finalReasons.push(
              `Evidence: shared final overlay ${picture.pictureId} predates the global point-cloud/CAD comparison.`,
            );
          }
        }
      }
    }

    return {
      measurementPassed: measurementReasons.length === 0,
      finalPassed:
        measurementReasons.length === 0 && finalReasons.length === 0,
      measurementReasons: [...new Set(measurementReasons)],
      finalReasons: [...new Set(finalReasons)],
    };
  }

  private objectReconstructionEvidenceState(
    object: SceneObjectState,
  ): {
    measurementPassed: boolean;
    finalPassed: boolean;
    measurementReasons: string[];
    finalReasons: string[];
  } {
    const scene = this.session?.document.scene;
    const source = this.session?.document.source;
    if (!scene || !source) {
      return {
        measurementPassed: false,
        finalPassed: false,
        measurementReasons: ["Evidence: the shared scene is unavailable."],
        finalReasons: ["Evidence: the shared scene is unavailable."],
      };
    }
    const evidence = object.reconstructionEvidence;
    if (!evidence?.measurement) {
      return this.objectAtlasEvidenceState(object, evidence?.final);
    }
    const measurement = evidence.measurement;

    const measurementReasons: string[] = [];
    const finalReasons: string[] = [];
    const region = scene.regions.find(
      ({ id }) => id === measurement.regionId,
    );
    if (!region || region.mode !== "inspect") {
      measurementReasons.push(
        `Evidence: exact inspect region ${measurement.regionId} is missing.`,
      );
    }
    if (object.regionId !== measurement.regionId) {
      measurementReasons.push(
        "Evidence: the object no longer uses the region bound to its measurement pictures.",
      );
    }
    if (
      region &&
      !spatialVolumesEqual(
        region.volume,
        measurement.regionVolume,
      )
    ) {
      measurementReasons.push(
        "Evidence: the exact region volume changed after its measurement pictures were attached.",
      );
    }

    const pictureById = new Map(
      this.pictures.map((picture) => [picture.pictureId, picture]),
    );
    const viewDefinitions: Array<{
      key: keyof OrthogonalPictureIds;
      label: string;
      axis: number;
      sign: number;
    }> = [
      { key: "positiveX", label: "+X", axis: 0, sign: 1 },
      { key: "negativeX", label: "-X", axis: 0, sign: -1 },
      { key: "positiveY", label: "+Y", axis: 1, sign: 1 },
      { key: "negativeY", label: "-Y", axis: 1, sign: -1 },
      { key: "positiveZ", label: "+Z", axis: 2, sign: 1 },
      { key: "negativeZ", label: "-Z", axis: 2, sign: -1 },
    ];
    const sourceMatches = (picture: CameraCapture): boolean =>
      JSON.stringify(picture.scene.source) === JSON.stringify(source);
    const currentRunMatches = (picture: CameraCapture): boolean =>
      !this.reconstruction ||
      picture.capturedAt >= this.reconstruction.startedAt;
    const directionMatches = (
      picture: CameraCapture,
      definition: (typeof viewDefinitions)[number],
    ): boolean => {
      if (!region) {
        return false;
      }
      const axis = region.volume.axes[definition.axis]!;
      const outward: [number, number, number] = [
        axis[0] * definition.sign,
        axis[1] * definition.sign,
        axis[2] * definition.sign,
      ];
      const fromCenter: [number, number, number] = [
        picture.camera.position[0] - region.volume.center[0],
        picture.camera.position[1] - region.volume.center[1],
        picture.camera.position[2] - region.volume.center[2],
      ];
      const length = Math.hypot(...fromCenter);
      if (length <= 1e-9) {
        return false;
      }
      const cameraSide =
        (fromCenter[0] * outward[0] +
          fromCenter[1] * outward[1] +
          fromCenter[2] * outward[2]) /
        length;
      const inwardAlignment =
        picture.camera.forward[0] * -outward[0] +
        picture.camera.forward[1] * -outward[1] +
        picture.camera.forward[2] * -outward[2];
      const minimumAlignment = Math.cos((20 * Math.PI) / 180);
      return (
        cameraSide >= minimumAlignment &&
        inwardAlignment >= minimumAlignment
      );
    };
    const commonPictureReasons = (
      picture: CameraCapture | undefined,
      pictureId: string,
      definition: (typeof viewDefinitions)[number],
    ): string[] => {
      const reasons: string[] = [];
      if (!picture) {
        return [
          `Evidence: ${definition.label} picture ${pictureId} is unavailable.`,
        ];
      }
      if (!sourceMatches(picture)) {
        reasons.push(
          `Evidence: ${definition.label} picture ${pictureId} belongs to another scene source.`,
        );
      }
      if (!currentRunMatches(picture)) {
        reasons.push(
          `Evidence: ${definition.label} picture ${pictureId} predates the current reconstruction run.`,
        );
      }
      if (
        object.assignedDroneId &&
        picture.droneId !== object.assignedDroneId
      ) {
        reasons.push(
          `Evidence: ${definition.label} picture ${pictureId} was not taken by assigned drone ${object.assignedDroneId}.`,
        );
      }
      if (!directionMatches(picture, definition)) {
        reasons.push(
          `Evidence: ${definition.label} picture ${pictureId} is not within 20 degrees of the region-local ${definition.label} view looking inward.`,
        );
      }
      return reasons;
    };

    const likelyClippedFaces = new Set<
      "-x" | "+x" | "-y" | "+y" | "-z" | "+z"
    >();
    const crossingClusters = new Map<
      string,
      {
        face: RegionBoundaryCrossingFace["face"];
        cluster: RegionBoundaryCrossingCluster;
      }
    >();
    for (const definition of viewDefinitions) {
      const unfocusedId =
        measurement.unfocusedCloudPictureIds[definition.key];
      const unfocused = pictureById.get(unfocusedId);
      measurementReasons.push(
        ...commonPictureReasons(unfocused, unfocusedId, definition),
      );
      if (unfocused) {
        if (
          !unfocused.visibility.pointCloud ||
          unfocused.visibility.sourceMesh === true ||
          unfocused.visibility.cad ||
          unfocused.visibility.residualHeatmap
        ) {
          measurementReasons.push(
            `Evidence: ${definition.label} picture ${unfocusedId} is not clean cloud-only evidence.`,
          );
        }
        if (
          unfocused.focus !== undefined &&
          unfocused.focus !== null
        ) {
          measurementReasons.push(
            `Evidence: ${definition.label} picture ${unfocusedId} is focused; Gate 1 must be unfocused.`,
          );
        }
      }

      const boundsId =
        measurement.regionBoundsPictureIds[definition.key];
      const boundsPicture = pictureById.get(boundsId);
      measurementReasons.push(
        ...commonPictureReasons(boundsPicture, boundsId, definition),
      );
      if (boundsPicture) {
        if (
          !boundsPicture.visibility.pointCloud ||
          boundsPicture.visibility.sourceMesh === true ||
          boundsPicture.visibility.cad ||
          boundsPicture.visibility.residualHeatmap
        ) {
          measurementReasons.push(
            `Evidence: ${definition.label} picture ${boundsId} is not clean cloud-only region evidence.`,
          );
        }
        if (
          boundsPicture.focus?.regionId !==
            measurement.regionId ||
          !boundsPicture.focus.objectIds?.includes(object.id) ||
          !spatialVolumesEqual(
            boundsPicture.focus.volume,
            measurement.regionVolume,
          )
        ) {
          measurementReasons.push(
            `Evidence: ${definition.label} picture ${boundsId} is not focused on this object and exact region revision.`,
          );
        }
        const boundsObservation =
          boundsPicture.regionBoundsImage?.regionBounds.find(
            ({ id }) => id === measurement.regionId,
          );
        if (
          !boundsObservation ||
          !boundsObservation.requested ||
          !spatialVolumesEqual(
            boundsObservation.volume,
            measurement.regionVolume,
          )
        ) {
          measurementReasons.push(
            `Evidence: ${definition.label} picture ${boundsId} has no requested bounds overlay for the exact region revision.`,
          );
        } else {
          for (const crossing of boundsObservation.boundaryCrossing) {
            if (!crossing.likelyClipped) {
              continue;
            }
            likelyClippedFaces.add(crossing.face);
            if (!boundsPicture.regionBoundsImage?.contextUnclipped) {
              measurementReasons.push(
                `Evidence: ${definition.label} picture ${boundsId} hides the surrounding cloud outside region ${measurement.regionId}; it cannot resolve boundary crossings.`,
              );
            }
            const clusters = crossing.crossingClusters ?? [];
            if (clusters.length === 0) {
              measurementReasons.push(
                `Evidence: ${definition.label} picture ${boundsId} reports likely clipping on ${crossing.face} without structured crossing clusters. Recapture the current region with unclipped bounds context.`,
              );
              continue;
            }
            for (const cluster of clusters) {
              const key = `${crossing.face}:${cluster.id}`;
              const current = crossingClusters.get(key);
              if (
                current &&
                JSON.stringify(current.cluster) !==
                  JSON.stringify(cluster)
              ) {
                measurementReasons.push(
                  `Evidence: crossing cluster ${key} changed between bounds pictures for the same region revision.`,
                );
                continue;
              }
              crossingClusters.set(key, {
                face: crossing.face,
                cluster,
              });
            }
          }
        }
      }
    }

    const boundaryReviews = measurement.boundaryReviews ?? [];
    const reviewByCluster = new Map(
      boundaryReviews.map((review) => [
        `${review.face}:${review.clusterId ?? "legacy"}`,
        review,
      ]),
    );
    const boundsViewByPictureId = new Map(
      viewDefinitions.map((definition) => [
        measurement.regionBoundsPictureIds[definition.key],
        definition,
      ]),
    );
    const faceAxis = (
      face: RegionBoundaryCrossingFace["face"],
    ): number => {
      if (face.endsWith("x")) {
        return 0;
      }
      if (face.endsWith("y")) {
        return 1;
      }
      return 2;
    };
    for (const [key, crossing] of crossingClusters) {
      const review = reviewByCluster.get(key);
      if (!review) {
        measurementReasons.push(
          `Evidence: crossing cluster ${key} is unresolved. Classify it from two side-on unclipped bounds pictures before fitting.`,
        );
        continue;
      }
      if (review.classification === "target-continuation") {
        measurementReasons.push(
          `Evidence: crossing cluster ${key} is target continuation. Region ${measurement.regionId} clips ${object.id} and must be replaced.`,
        );
        continue;
      }
      if (review.classification === "unrelated-crossing") {
        measurementReasons.push(
          `Evidence: crossing cluster ${key} uses a legacy prose-only review. Recapture and attach structured attachment-interface or other-object evidence.`,
        );
        continue;
      }
      if (
        !review.relatedObjectId ||
        review.relatedObjectId === object.id ||
        !scene.objects.some(
          (candidate) => candidate.id === review.relatedObjectId,
        )
      ) {
        measurementReasons.push(
          `Evidence: crossing cluster ${key} does not identify a distinct related inventory object.`,
        );
      }
      const evidencePictureIds = review.evidencePictureIds ?? [];
      const evidenceViews = evidencePictureIds
        .map((pictureId) => boundsViewByPictureId.get(pictureId))
        .filter(
          (
            definition,
          ): definition is (typeof viewDefinitions)[number] =>
            definition !== undefined,
        );
      if (
        evidencePictureIds.length !== 2 ||
        evidenceViews.length !== 2 ||
        evidenceViews.some(
          (definition) => definition.axis === faceAxis(crossing.face),
        ) ||
        new Set(evidenceViews.map(({ axis }) => axis)).size !== 2
      ) {
        measurementReasons.push(
          `Evidence: crossing cluster ${key} requires two bound side-on pictures from the two different axes tangent to face ${crossing.face}.`,
        );
      }
      for (const pictureId of evidencePictureIds) {
        const picture = pictureById.get(pictureId);
        if (!picture?.regionBoundsImage?.contextUnclipped) {
          measurementReasons.push(
            `Evidence: boundary picture ${pictureId} for ${key} does not show the unclipped surrounding cloud.`,
          );
        }
      }
      const crossingPointIds = review.crossingPointIds ?? [];
      const availablePointIds = new Set(
        crossing.cluster.outsidePointIds,
      );
      if (
        crossingPointIds.length < 3 ||
        crossingPointIds.some(
          (pointId) => !availablePointIds.has(pointId),
        )
      ) {
        measurementReasons.push(
          `Evidence: crossing cluster ${key} requires at least three exact point IDs reported for that cluster.`,
        );
      }
    }
    for (const review of boundaryReviews) {
      const key = `${review.face}:${review.clusterId ?? "legacy"}`;
      if (!crossingClusters.has(key)) {
        measurementReasons.push(
          `Evidence: boundary review ${key} does not match a current crossing cluster in region ${measurement.regionId}.`,
        );
      }
    }
    for (const face of likelyClippedFaces) {
      if (
        ![...crossingClusters.values()].some(
          (crossing) => crossing.face === face,
        )
      ) {
        measurementReasons.push(
          `Evidence: likely-clipped face ${face} has no resolvable current crossing cluster.`,
        );
      }
    }

    const finalEvidence = evidence.final;
    if (!finalEvidence) {
      finalReasons.push(
        "Evidence: no bound six-picture final overlay evidence is attached.",
      );
    } else if ("sharedOverlayPictureIds" in finalEvidence) {
      finalReasons.push(
        "Evidence: a detailed region measurement requires six region-local final overlays.",
      );
    } else {
      const currentGeometrySignature = objectGeometrySignature(
        scene,
        object.id,
      );
      if (finalEvidence.regionId !== measurement.regionId) {
        finalReasons.push(
          "Evidence: final overlays reference a different region.",
        );
      }
      const visibleComponents = new Set<string>();
      const overlayPictures: CameraCapture[] = [];
      for (const definition of viewDefinitions) {
        const overlayId = finalEvidence.overlayPictureIds[definition.key];
        const overlay = pictureById.get(overlayId);
        finalReasons.push(
          ...commonPictureReasons(overlay, overlayId, definition),
        );
        if (!overlay) {
          continue;
        }
        overlayPictures.push(overlay);
        if (
          overlay.objectGeometrySignatures?.[object.id] !==
            currentGeometrySignature ||
          overlay.visibility.sourceMesh === true ||
          !overlay.visibility.pointCloud ||
          !overlay.visibility.cad ||
          overlay.visibility.residualHeatmap
        ) {
          finalReasons.push(
            `Evidence: ${definition.label} picture ${overlayId} is not a clean cloud/CAD overlay of the current target geometry.`,
          );
        }
        if (
          overlay.focus?.regionId !== measurement.regionId ||
          !overlay.focus.objectIds?.includes(object.id) ||
          !spatialVolumesEqual(
            overlay.focus.volume,
            measurement.regionVolume,
          )
        ) {
          finalReasons.push(
            `Evidence: ${definition.label} picture ${overlayId} is not focused on this object and exact region revision.`,
          );
        }
        for (const visible of overlay.visibleObjects) {
          if (object.componentIds.includes(visible.id)) {
            visibleComponents.add(visible.id);
          }
        }
      }
      const missingComponents = object.componentIds.filter(
        (componentId) => !visibleComponents.has(componentId),
      );
      if (missingComponents.length > 0) {
        finalReasons.push(
          `Evidence: final overlays never show target components ${missingComponents.join(", ")}.`,
        );
      }
      const fitSummaries = overlayPictures
        .map((overlay) => overlay.fitEvaluation)
        .filter(
          (fit): fit is NonNullable<CameraCapture["fitEvaluation"]> =>
            fit !== undefined,
        );
      if (fitSummaries.length !== viewDefinitions.length) {
        finalReasons.push(
          "Evidence: every final overlay must carry the same target-bound automated point-cloud/CAD distance comparison that preceded visual inspection.",
        );
      }
      const fitTimestamps = new Set(
        fitSummaries.map(({ evaluatedAt }) => evaluatedAt),
      );
      if (fitTimestamps.size > 1) {
        finalReasons.push(
          "Evidence: final overlays do not share one target-bound automated point-cloud/CAD distance comparison.",
        );
      }
      const fit = fitSummaries[0];
      if (fit) {
        if (
          fit.targetGeometrySignatures?.[object.id] !==
          currentGeometrySignature
        ) {
          finalReasons.push(
            "Evidence: the automated point-cloud/CAD distance comparison does not match the current target geometry.",
          );
        }
        if (fit.focus?.regionId !== measurement.regionId) {
          finalReasons.push(
            "Evidence: the automated point-cloud/CAD distance comparison targets another region.",
          );
        }
        for (const overlayId of Object.values(
          finalEvidence.overlayPictureIds,
        )) {
          const overlay = pictureById.get(overlayId);
          if (overlay && overlay.capturedAt < fit.evaluatedAt) {
            finalReasons.push(
              `Evidence: final overlay ${overlayId} predates the current automated point-cloud/CAD distance comparison and cannot show the geometry inspected after that comparison.`,
            );
          }
        }
      }
    }

    return {
      measurementPassed: measurementReasons.length === 0,
      finalPassed:
        measurementReasons.length === 0 && finalReasons.length === 0,
      measurementReasons: [...new Set(measurementReasons)],
      finalReasons: [...new Set(finalReasons)],
    };
  }

  private objectReconstructionGateState(): ObjectReconstructionGateStatus[] {
    const scene = this.session?.document.scene;
    if (!scene) {
      return [];
    }
    const cadIds = new Set(this.cadEntityIds());
    const shapeIds = new Set(scene.shapes.map(({ id }) => id));
    const surfaceIds = new Set(
      scene.surfaces.map(({ id }) => id),
    );
    const meshById = new Map(
      scene.meshes.map((mesh) => [mesh.id, mesh]),
    );
    const objectsById = new Map(
      scene.objects.map((object) => [object.id, object]),
    );
    const componentOwners = new Map<string, string[]>();
    for (const object of scene.objects) {
      for (const componentId of new Set(object.componentIds)) {
        const owners = componentOwners.get(componentId) ?? [];
        if (!owners.includes(object.id)) {
          owners.push(object.id);
        }
        componentOwners.set(componentId, owners);
      }
    }
    return scene.objects.map((object) => {
      const reasons: string[] = [];
      const componentIds = this.objectComponentIds(object);
      const directComponentIds = [...new Set(object.componentIds)];
      const children = (object.childObjectIds ?? [])
        .map((id) => objectsById.get(id))
        .filter((child): child is SceneObjectState => child !== undefined);
      const requiresReconstructionEvidence =
        object.class !== "noise" &&
        object.class !== "unresolved" &&
        !(children.length > 0 && directComponentIds.length === 0);
      const reconstructionEvidence = requiresReconstructionEvidence
        ? this.objectReconstructionEvidenceState(object)
        : {
            measurementPassed: true,
            finalPassed: true,
            measurementReasons: [] as string[],
            finalReasons: [] as string[],
          };
      reasons.push(
        ...reconstructionEvidence.measurementReasons,
        ...reconstructionEvidence.finalReasons,
      );

      for (const childId of object.childObjectIds ?? []) {
        const child = objectsById.get(childId);
        if (!child) {
          reasons.push(`Child object ${childId} is missing.`);
        } else if (child.parentObjectId !== object.id) {
          reasons.push(
            `Child object ${childId} does not point back to ${object.id}.`,
          );
        }
      }
      if (object.parentObjectId) {
        const parent = objectsById.get(object.parentObjectId);
        if (!parent) {
          reasons.push(`Parent object ${object.parentObjectId} is missing.`);
        } else if (!(parent.childObjectIds ?? []).includes(object.id)) {
          reasons.push(
            `Parent object ${object.parentObjectId} does not include ${object.id}.`,
          );
        }
      }

      for (const componentId of directComponentIds) {
        const owners = componentOwners.get(componentId) ?? [];
        if (owners.length > 1) {
          reasons.push(
            `${componentId} is owned by multiple objects: ${owners.join(", ")}.`,
          );
        }
        if (!cadIds.has(componentId)) {
          reasons.push(
            `Linked CAD component ${componentId} is missing or reference-only.`,
          );
        }
      }

      if (object.status === "unresolved" || object.class === "unresolved") {
        reasons.push("The object remains explicitly unresolved.");
      } else if (object.class === "noise") {
        const region = object.regionId
          ? scene.regions.find(({ id }) => id === object.regionId)
          : undefined;
        if (
          object.status !== "excluded" ||
          object.representation !== "exclude" ||
          !region ||
          region.mode !== "exclude"
        ) {
          reasons.push(
            "Noise must use the exclude method, link an exclude region, and finish excluded.",
          );
        }
        if (componentIds.length > 0 || children.length > 0) {
          reasons.push("Excluded noise cannot own CAD components or child objects.");
        }
      } else {
        if (object.status === "excluded") {
          reasons.push("Only confirmed noise may finish excluded.");
        }
        const negativeOpening =
          object.class === "opening" &&
          componentIds.length === 0 &&
          children.length === 0 &&
          object.regionId !== undefined &&
          object.relationships.length > 0;
        if (
          componentIds.length === 0 &&
          children.length === 0 &&
          !negativeOpening
        ) {
          reasons.push("No CAD components or child objects are linked.");
        }
        if (negativeOpening) {
          const region = scene.regions.find(
            ({ id }) => id === object.regionId,
          );
          if (!region || region.mode !== "inspect") {
            reasons.push(
              "A negative opening requires a current inspect region.",
            );
          }
        }
      }

      if (
        (object.class === "structure" || object.class === "opening") &&
        object.representation !== "analytic" &&
        object.representation !== "composed"
      ) {
        reasons.push(
          `${object.class} must use analytic or composed editable geometry.`,
        );
      }
      if (children.length > 0 && object.representation !== "composed") {
        reasons.push(
          "An object with child objects must use the composed method.",
        );
      }

      const linkedMeshes = directComponentIds
        .map((id) => meshById.get(id))
        .filter((mesh): mesh is MeshState => mesh !== undefined);
      const linkedShapeIds = directComponentIds.filter((id) =>
        shapeIds.has(id),
      );
      const linkedSurfaceIds = directComponentIds.filter((id) =>
        surfaceIds.has(id),
      );
      if (object.representation === "analytic") {
        if (
          directComponentIds.length > 0 &&
          linkedShapeIds.length + linkedSurfaceIds.length !==
            directComponentIds.length
        ) {
          reasons.push(
            "Analytic reconstruction may link only editable shapes and analytic surfaces.",
          );
        }
      }
      if (object.representation === "composed") {
        for (const mesh of linkedMeshes) {
          if (
            mesh.reference ||
            mesh.reconstruction?.method === "screened-poisson" ||
            mesh.reconstruction?.method === "source-topology"
          ) {
            reasons.push(
              `${mesh.id} does not follow the assigned composed reconstruction method.`,
            );
          }
        }
      }
      if (object.representation === "regional-poisson") {
        if (
          linkedMeshes.length === 0 ||
          linkedMeshes.length !== directComponentIds.length
        ) {
          reasons.push("No regional Poisson mesh is linked.");
        }
        for (const mesh of linkedMeshes) {
          const provenance = mesh.reconstruction;
          if (
            provenance?.method !== "screened-poisson" ||
            provenance.scope !== "local" ||
            provenance.support?.accepted !== true ||
            mesh.reference
          ) {
            reasons.push(
              `${mesh.id} is not an accepted local Poisson reconstruction.`,
            );
          }
        }
      }
      if (object.representation === "source-topology") {
        if (
          linkedMeshes.length === 0 ||
          linkedMeshes.length !== directComponentIds.length ||
          linkedMeshes.some(
            (mesh) =>
              mesh.reconstruction?.method !== "source-topology" ||
              mesh.reference,
          )
        ) {
          reasons.push(
            "Source-topology objects require an editable source-topology mesh.",
          );
        }
      }
      if (
        (object.representation === "exclude" ||
          object.representation === "unresolved") &&
        (componentIds.length > 0 || children.length > 0)
      ) {
        reasons.push(
          `${object.representation} objects cannot link final CAD geometry.`,
        );
      }
      return {
        id: object.id,
        status: object.status,
        componentIds,
        measurementEvidencePassed:
          reconstructionEvidence.measurementPassed,
        finalEvidencePassed: reconstructionEvidence.finalPassed,
        passed: reasons.length === 0,
        reasons: [...new Set(reasons)],
      };
    });
  }

  private meshIntegrity(mesh: MeshState): {
    boundaryEdgeCount: number;
    nonManifoldEdgeCount: number;
  } {
    const counts = new Map<string, number>();
    for (const face of mesh.faces) {
      for (let index = 0; index < face.length; index += 1) {
        const left = face[index]!;
        const right = face[(index + 1) % face.length]!;
        const key =
          left < right ? `${left}:${right}` : `${right}:${left}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    let boundaryEdgeCount = 0;
    let nonManifoldEdgeCount = 0;
    for (const count of counts.values()) {
      if (count === 1) {
        boundaryEdgeCount += 1;
      } else if (count > 2) {
        nonManifoldEdgeCount += 1;
      }
    }
    return { boundaryEdgeCount, nonManifoldEdgeCount };
  }

  private surfaceIntegrityState(): SurfaceIntegrityStatus[] {
    const scene = this.session?.document.scene;
    if (!scene) {
      return [];
    }
    const shapeById = new Map(
      scene.shapes.map((shape) => [shape.id, shape]),
    );
    const surfaceById = new Map(
      scene.surfaces.map((surface) => [surface.id, surface]),
    );
    const meshById = new Map(
      scene.meshes.map((mesh) => [mesh.id, mesh]),
    );
    return scene.objects.map((object) => {
      const reasons: string[] = [];
      const componentIds = this.objectComponentIds(object);
      if (object.surfacePolicy === "watertight") {
        if (componentIds.length === 0) {
          reasons.push("A watertight object has no linked CAD geometry.");
        }
        for (const id of componentIds) {
          const shape = shapeById.get(id);
          if (shape) {
            if (shape.cut) {
              reasons.push(`${id} is sliced and is not a closed solid.`);
            }
            continue;
          }
          if (surfaceById.has(id)) {
            reasons.push(`${id} is an open analytic surface.`);
            continue;
          }
          const mesh = meshById.get(id);
          if (!mesh || mesh.reference) {
            reasons.push(`${id} is missing or reference-only.`);
            continue;
          }
          const topology = this.meshIntegrity(mesh);
          if (topology.boundaryEdgeCount > 0) {
            reasons.push(
              `${id} has ${topology.boundaryEdgeCount} open boundary edges.`,
            );
          }
          if (topology.nonManifoldEdgeCount > 0) {
            reasons.push(
              `${id} has ${topology.nonManifoldEdgeCount} non-manifold edges.`,
            );
          }
        }
      } else if (
        object.surfacePolicy === "continuous" &&
        object.class !== "noise" &&
        object.class !== "opening" &&
        componentIds.length === 0 &&
        (object.childObjectIds?.length ?? 0) === 0
      ) {
        reasons.push("A continuous surface object has no linked CAD geometry.");
      }
      return {
        objectId: object.id,
        policy: object.surfacePolicy,
        componentIds,
        passed: reasons.length === 0,
        reasons,
      };
    });
  }

  private reconstructionGateState(): ReconstructionGateState {
    const scene = this.session?.document.scene;
    const source = this.session?.document.source;
    if (!scene || !source) {
      throw new Error("The shared scene is unavailable.");
    }
    const registrationReviews = this.registrationReviews.filter(
      (review) =>
        review.modelRevision === scene.modelRevision &&
        JSON.stringify(review.sceneSource) === JSON.stringify(source),
    );
    const relationshipReviews = this.relationshipReviews.filter(
      (review) =>
        review.modelRevision === scene.modelRevision &&
        JSON.stringify(review.sceneSource) === JSON.stringify(source),
    );
    const registrationTargets = this.registrationTargets().map(
      ({ id, componentIds }) => {
        const passedReviews = registrationReviews.filter(
          (review) => review.targetId === id && review.passed,
        );
        const coveredComponentIds = componentIds.filter((componentId) =>
          passedReviews.some((review) =>
            review.visibleTargetIds.includes(componentId),
          ),
        );
        const diverse = this.hasDiverseRegistrationTriple(passedReviews);
        return {
          id,
          componentIds,
          qualifyingReviewIds: passedReviews.map((review) => review.id),
          coveredComponentIds,
          passed:
            diverse &&
            coveredComponentIds.length === componentIds.length,
        };
      },
    );
    const relationshipAnalysis = analyzeRelationships(scene);
    const unresolvedRelationships =
      relationshipAnalysis.potentialRelationships.filter(
        (relationship) =>
          !relationshipReviews.some(
            (review) =>
              review.pairId === relationship.pairId &&
              this.relationshipReviewResolves(
                relationship,
                review,
              ),
          ),
      );
    const objects = this.objectReconstructionGateState();
    const ownedComponentIds = new Set(
      scene.objects.flatMap((object) => object.componentIds),
    );
    const unownedComponentIds = this.cadEntityIds().filter(
      (id) => !ownedComponentIds.has(id),
    );
    const surfaceIntegrity = this.surfaceIntegrityState();
    return {
      modelRevision: scene.modelRevision,
      objects,
      unownedComponentIds,
      surfaceIntegrity,
      registrationTargets,
      relationshipAnalysis,
      unresolvedRelationships,
      registrationReviews: structuredClone(registrationReviews),
      relationshipReviews: structuredClone(relationshipReviews),
    };
  }

  private registrationTargets(): Array<{
    id: string;
    componentIds: string[];
  }> {
    const scene = this.session?.document.scene;
    if (!scene) {
      return [];
    }
    const objectsById = new Map(
      scene.objects.map((object) => [object.id, object]),
    );
    const cadIds = new Set(this.cadEntityIds());
    return scene.objects
      .filter(
        (object) =>
          !object.parentObjectId ||
          !objectsById.has(object.parentObjectId),
      )
      .map((object) => ({
        id: object.id,
        componentIds: this.objectComponentIds(object, false).filter((id) =>
          cadIds.has(id),
        ),
      }))
      .filter(({ componentIds }) => componentIds.length > 0);
  }

  private registrationTargetComponents(targetId: string): string[] {
    const target = this.registrationTargets().find(
      (candidate) => candidate.id === targetId,
    );
    if (!target) {
      throw new Error(
        `Unknown top-level registration target: ${targetId}.`,
      );
    }
    return target.componentIds;
  }

  private cadEntityIds(): string[] {
    const scene = this.session?.document.scene;
    return scene
      ? [
          ...scene.shapes.map(({ id }) => id),
          ...scene.surfaces.map(({ id }) => id),
          ...scene.meshes
            .filter(
              ({ name, reference }) =>
                !reference &&
                !name.startsWith("Experimental Poisson ·") &&
                !name.startsWith("Poisson scene reference ·"),
            )
            .map(({ id }) => id),
        ]
      : [];
  }

  private validationPicture(pictureId: string): CameraCapture {
    const picture = this.pictures.find(
      (candidate) => candidate.pictureId === pictureId,
    );
    if (!picture) {
      throw new Error(
        `Picture ${pictureId} is unavailable; record the review immediately after taking its evidence pictures.`,
      );
    }
    return picture;
  }

  private assertCurrentSceneSourcePicture(
    picture: CameraCapture,
  ): void {
    const scene = this.session?.document.scene;
    const source = this.session?.document.source;
    if (
      !scene ||
      !source ||
      JSON.stringify(picture.scene.source) !== JSON.stringify(source)
    ) {
      throw new Error(
        `Picture ${picture.pictureId} does not match the current scene source.`,
      );
    }
    if (
      this.reconstruction &&
      picture.capturedAt < this.reconstruction.startedAt
    ) {
      throw new Error(
        `Picture ${picture.pictureId} predates the current reconstruction run.`,
      );
    }
  }

  private assertCurrentValidationPicture(
    picture: CameraCapture,
  ): void {
    this.assertCurrentSceneSourcePicture(picture);
    const scene = this.session?.document.scene;
    if (
      !scene ||
      picture.modelRevision !== scene.modelRevision
    ) {
      throw new Error(
        `Picture ${picture.pictureId} does not match the current model revision.`,
      );
    }
  }

  private sameCamera(
    left: CameraCapture,
    right: CameraCapture,
  ): boolean {
    const positionDistance = Math.hypot(
      left.camera.position[0] - right.camera.position[0],
      left.camera.position[1] - right.camera.position[1],
      left.camera.position[2] - right.camera.position[2],
    );
    const directionDegrees = this.directionDegrees(
      left.camera.forward,
      right.camera.forward,
    );
    const upDegrees = this.directionDegrees(
      left.camera.up,
      right.camera.up,
    );
    const rightDegrees = this.directionDegrees(
      left.camera.right,
      right.camera.right,
    );
    const leftFieldOfView =
      left.projection?.kind === "perspective"
        ? left.projection.verticalFieldOfViewDegrees
        : left.fieldOfViewDegrees;
    const rightFieldOfView =
      right.projection?.kind === "perspective"
        ? right.projection.verticalFieldOfViewDegrees
        : right.fieldOfViewDegrees;
    return (
      positionDistance <= 1e-6 &&
      directionDegrees <= 0.01 &&
      upDegrees <= 0.01 &&
      rightDegrees <= 0.01 &&
      leftFieldOfView !== undefined &&
      rightFieldOfView !== undefined &&
      Math.abs(leftFieldOfView - rightFieldOfView) <= 1e-6
    );
  }

  private sufficientlyDifferentRegistrationViews(
    left: RegistrationReviewRecord,
    right: RegistrationReviewRecord,
  ): boolean {
    const size: [number, number, number] = [
      Math.max(
        left.focus.volume.halfExtents[0] * 2,
        right.focus.volume.halfExtents[0] * 2,
      ),
      Math.max(
        left.focus.volume.halfExtents[1] * 2,
        right.focus.volume.halfExtents[1] * 2,
      ),
      Math.max(
        left.focus.volume.halfExtents[2] * 2,
        right.focus.volume.halfExtents[2] * 2,
      ),
    ];
    return this.sufficientlyDifferentCameraSnapshots(
      left.camera,
      right.camera,
      size,
    );
  }

  private hasDiverseRegistrationTriple(
    reviews: RegistrationReviewRecord[],
  ): boolean {
    for (let first = 0; first < reviews.length - 2; first += 1) {
      for (let second = first + 1; second < reviews.length - 1; second += 1) {
        if (
          !this.sufficientlyDifferentRegistrationViews(
            reviews[first]!,
            reviews[second]!,
          )
        ) {
          continue;
        }
        for (let third = second + 1; third < reviews.length; third += 1) {
          if (
            this.sufficientlyDifferentRegistrationViews(
              reviews[first]!,
              reviews[third]!,
            ) &&
            this.sufficientlyDifferentRegistrationViews(
              reviews[second]!,
              reviews[third]!,
            )
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private sufficientlyDifferentViews(
    left: CameraCapture,
    right: CameraCapture,
    size: [number, number, number],
  ): boolean {
    return this.sufficientlyDifferentCameraSnapshots(
      left.camera,
      right.camera,
      size,
    );
  }

  private sufficientlyDifferentCameraSnapshots(
    left: CameraCapture["camera"],
    right: CameraCapture["camera"],
    size: [number, number, number],
  ): boolean {
    const positionDistance = Math.hypot(
      left.position[0] - right.position[0],
      left.position[1] - right.position[1],
      left.position[2] - right.position[2],
    );
    const minimumPositionDistance = Math.max(
      Math.hypot(...size) * 0.05,
      0.05,
    );
    return (
      positionDistance >= minimumPositionDistance &&
      this.directionDegrees(left.forward, right.forward) >= 30
    );
  }

  private directionDegrees(
    left: [number, number, number],
    right: [number, number, number],
  ): number {
    const leftLength = Math.hypot(...left);
    const rightLength = Math.hypot(...right);
    if (leftLength === 0 || rightLength === 0) {
      return 180;
    }
    const dot = Math.max(
      -1,
      Math.min(
        1,
        (left[0] * right[0] +
          left[1] * right[1] +
          left[2] * right[2]) /
          (leftLength * rightLength),
      ),
    );
    return Math.acos(dot) * 180 / Math.PI;
  }

  private relationshipPairId(
    leftId: string,
    rightId: string,
  ): string {
    return [leftId, rightId].sort().join("::");
  }

  private relationshipReviewResolves(
    relationship: PotentialRelationship,
    review: RelationshipReviewRecord,
  ): boolean {
    return relationship.kind === "intersection"
      ? review.relationship === "intentional-penetration" ||
          review.relationship === "false-positive"
      : true;
  }

  private trimValidationReviews<T>(reviews: T[]): void {
    if (reviews.length > MAX_VALIDATION_REVIEWS) {
      reviews.splice(0, reviews.length - MAX_VALIDATION_REVIEWS);
    }
  }

  private resetWorkspaceHistory(): {
    traces: number;
    pictures: number;
    registrationReviews: number;
    relationshipReviews: number;
    reconstruction: boolean;
  } {
    const cleared = {
      traces: this.traces.length,
      pictures: this.pictures.length,
      registrationReviews: this.registrationReviews.length,
      relationshipReviews: this.relationshipReviews.length,
      reconstruction: Boolean(this.reconstruction),
    };
    this.traces.splice(0);
    this.pictures.splice(0);
    this.registrationReviews.splice(0);
    this.relationshipReviews.splice(0);
    this.pictureRenderers.clear();
    this.reconstruction = undefined;
    const previousArchive = this.reconstructionArchive;
    this.reconstructionArchive = undefined;
    void previousArchive?.flush().catch((error: unknown) => {
      console.error(
        `[CADground archive] ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    this.reconstructionLineBuffer = "";
    this.reconstructionStageMessage = "";
    this.reconstructionBuilderSessionId = undefined;
    this.reconstructionErrorText = "";
    this.reconstructionFailureMessage = undefined;
    this.reconstructionStopRequested = false;
    if (this.reconstructionStopTimer) {
      clearTimeout(this.reconstructionStopTimer);
      this.reconstructionStopTimer = undefined;
    }
    this.broadcast({ kind: "workspace.reset" });
    return cleared;
  }

  private chooseRenderer(): BrowserConnection | undefined {
    const role = this.managedRenderer ? "managed" : "user";
    const candidates = this.currentRenderers().filter((browser) => browser.role === role);
    if (candidates.length === 0) {
      return undefined;
    }
    return candidates.at(-1);
  }

  private rendererForCommand(
    command: BrowserCommand,
  ): BrowserConnection | undefined {
    if (
      command.type === "picture.pick" ||
      command.type === "picture.pickMany" ||
      command.type === "picture.pickNearestVisible"
    ) {
      const owner = this.pictureRenderers.get(command.args.pictureId);
      const browser = owner
        ? [...this.browsers].find(
            (candidate) =>
              candidate.socket === owner &&
              candidate.protocolVersion === BROWSER_PROTOCOL_VERSION &&
              candidate.socket.readyState === WebSocket.OPEN,
          )
        : undefined;
      if (browser) {
        return browser;
      }
    }
    return this.chooseRenderer();
  }

  private broadcast(
    message: HubBrowserMessage,
    except?: WebSocket,
    sceneKey = this.activeSceneKey,
  ): void {
    const serialized = JSON.stringify(message);
    for (const browser of this.browsers) {
      if (
        browser.socket === except ||
        (sceneKey !== undefined && browser.sceneKey !== sceneKey) ||
        browser.socket.readyState !== WebSocket.OPEN
      ) {
        continue;
      }
      browser.socket.send(serialized);
    }
  }

  private send(socket: WebSocket, message: HubBrowserMessage): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  async handleManagedHttp(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    await this.handleHttp(request, response);
  }

  private codexConversationService(provider: ChatProvider = "codex"): CodexConversationService {
    if (provider !== "codex" && process.env.CADGROUND_LOCAL_MODE !== "1") {
      throw new Error("Alternative AI harnesses are only available in local mode.");
    }
    if (!this.session) {
      throw new Error(
        `CADground workspace ${this.workspaceId} has no active scene.`,
      );
    }
    const source = this.session.document.source;
    const key = sceneSourceKey(source);
    const serviceKey = provider === "codex" ? key : `${provider}:${key}`;
    const existing = this.codexConversationServices.get(serviceKey);
    if (existing) {
      return existing;
    }
    const service = new CodexConversationService({
      provider,
      cwd: this.workspaceStateRoot ? this.projectRoot : PROJECT_ROOT,
      mcpRoot: PROJECT_ROOT,
      workspaceId: this.workspaceId,
      sceneId: sceneUrlValue(source),
      sceneKey: key,
      projectRoot: this.projectRoot,
      model: process.env.CADGROUND_LOCAL_MODE === "1" ? process.env.CADGROUND_CODEX_MODEL : CODEX_MODEL,
      reasoningEffort: process.env.CADGROUND_LOCAL_MODE === "1" ? process.env.CADGROUND_CODEX_REASONING_EFFORT : CODEX_REASONING_EFFORT,
      launch: this.managedTaskWorker?.launch ?? this.processLauncher,
      approvalPolicy: this.managedTaskWorker ? "never" : undefined,
      taskStatePath: resolve(this.workspaceStateRoot ?? this.projectRoot, provider, sceneStorageId(source), "browser-tasks.json"),
    });
    this.codexConversationServices.set(serviceKey, service);
    return service;
  }

  private async handleCodexHttp(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (this.managedTaskWorker && url.pathname.startsWith("/codex")) {
      this.sendJson(response, 403, { ok: false, error: "Hosted jobs use the private worker control plane." });
      return true;
    }
    if (!url.pathname.startsWith("/codex")) {
      return false;
    }
    if (this.stopping) {
      throw new Error("The CADground session hub is stopping.");
    }
    if (!this.isAllowedBrowserOrigin(request)) {
      this.sendJson(response, 403, {
        ok: false,
        error: "Codex tasks may only be managed from localhost.",
      });
      return true;
    }
    const provider = url.searchParams.get("provider") ?? "codex";
    if (!isChatProvider(provider)) throw new Error("Unknown AI harness.");
    const codexConversations = this.codexConversationService(provider);
    const taskSceneKey = this.activeSceneKey!;
    const browserGeneration = this.freeBrowserPresence.generation(taskSceneKey);
    const assertFreeBrowser = (): void => {
      if (this.managedRenderer) return;
      if (taskSceneKey !== this.activeSceneKey) {
        throw new Error("The project scene changed while the Free AI request was starting.");
      }
      this.freeBrowserPresence.assertConnected(taskSceneKey, browserGeneration);
    };

    if (request.method === "GET" && url.pathname === "/codex/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
        "X-Accel-Buffering": "no",
      });
      response.flushHeaders();
      const sendEvent = (event: CodexStreamEvent): void => {
        if (!response.destroyed) {
          response.write(`data: ${JSON.stringify(event)}\n\n`);
        }
      };
      const unsubscribe = codexConversations.subscribe(sendEvent);
      const heartbeat = setInterval(() => {
        if (!response.destroyed) {
          response.write(": keepalive\n\n");
        }
      }, 15_000);
      response.once("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      return true;
    }

    if (request.method === "GET" && url.pathname === "/codex/models") {
      const options = await codexConversations.modelOptions(url.searchParams.get("threadId") ?? undefined);
      this.sendJson(response, 200, { ok: true, ...options });
      return true;
    }

    if (request.method === "GET" && url.pathname === "/codex/threads") {
      const search = url.searchParams.get("search")?.trim();
      const threads = await codexConversations.listThreads(search);
      this.sendJson(response, 200, { ok: true, ...threads });
      return true;
    }

    const threadMatch =
      /^\/codex\/threads\/([^/]+)(?:\/(turns|interrupt|archive))?$/.exec(url.pathname);
    const threadId = threadMatch?.[1] ? decodeURIComponent(threadMatch[1]) : null;
    const action = threadMatch?.[2];
    if (request.method === "POST" && (url.pathname === "/codex/threads" || (threadId && action === "turns"))) {
      const body = await this.readJson<{
        message?: unknown;
        imagePaths?: unknown;
        filePaths?: unknown;
        taskViewpoint?: unknown;
        model?: unknown;
        modelMode?: unknown;
        effort?: unknown;
        questionId?: unknown;
      }>(request, {});
      const answeredQuestion = body.questionId === undefined ? undefined :
        typeof body.questionId === "string" ? codexConversations.questions.get(body.questionId) : undefined;
      if (body.questionId !== undefined && (!answeredQuestion || answeredQuestion.threadId !== threadId || answeredQuestion.answer === undefined)) {
        throw new WorkspaceFileError(400, "A saved answer in this conversation is required.");
      }
      if (answeredQuestion?.delivery === "delivered") {
        this.sendJson(response, 200, { ok: true, question: answeredQuestion });
        return true;
      }
      const settings: ChatSettings = {};
      if (body.modelMode !== undefined) {
        if (process.env.CADGROUND_LOCAL_MODE !== "1" && body.modelMode === "custom") {
          throw new WorkspaceFileError(403, "Custom models are only available in local mode.");
        }
        if (body.modelMode !== "auto" && body.modelMode !== "custom") throw new WorkspaceFileError(400, "Invalid model selection mode.");
        settings.modelMode = body.modelMode;
      }
      for (const key of ["model", "effort"] as const) {
        if (body[key] === undefined) continue;
        if (process.env.CADGROUND_LOCAL_MODE !== "1" && key === "effort") {
          throw new WorkspaceFileError(403, "Custom thinking effort is only available in local mode.");
        }
        if (typeof body[key] !== "string" || !body[key].trim() || body[key].length > 500) {
          throw new WorkspaceFileError(400, `Invalid ${key} selection.`);
        }
        settings[key] = body[key].trim();
      }
      if (settings.modelMode === "custom" && !settings.model) throw new WorkspaceFileError(400, "Enter a custom model ID.");
      const requestId = answeredQuestion?.id ?? request.headers["idempotency-key"] ?? randomUUID();
      if (typeof requestId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) {
        throw new WorkspaceFileError(400, "Invalid chat request ID.");
      }
      const filePaths = await this.normalizeCodexChatFilePaths(body.filePaths);
      const imagePaths = await this.normalizeCodexChatImagePaths(body.imagePaths);
      const message = appendChatFileReferences(
        answeredQuestion ? codexConversations.questions.message(answeredQuestion.id, threadId!) : threadId && !filePaths.length && !imagePaths.length
          ? this.normalizeCodexChatMessage(body.message, true)
          : this.normalizeCodexChatMessage(body.message, false), filePaths,
      ) || undefined;
      if (imagePaths.length + filePaths.length > MAX_CHAT_ATTACHMENTS) {
        throw new WorkspaceFileError(400, `A message cannot contain more than ${MAX_CHAT_ATTACHMENTS} attachments.`);
      }
      if (!threadId && !message && !imagePaths.length) {
        this.sendJson(response, 201, { ok: true, thread: await codexConversations.startThread(settings) });
        return true;
      }
      const reply = await codexConversations.submissions.run(requestId, threadId, message, imagePaths,
        id => codexConversations.readThread(id), async beforeDispatch => {
          const busy = this.hasActiveWork;
          let authorized = false;
          this.preparingManagedWork++;
          try {
            await this.prepareManagedTask(request, body.taskViewpoint, taskSceneKey, busy);
            authorized = !!this.managedRenderer;
            assertFreeBrowser();
            const thread = threadId ? undefined : await codexConversations.startThread(settings);
            assertFreeBrowser();
            if (authorized) this.taskAccess!.assertActive();
            const turn = await codexConversations.startTurn(threadId ?? thread!.id, message, imagePaths, beforeDispatch, settings);
            return { thread, turn };
          } catch (error) {
            if (authorized) await this.taskAccess!.release();
            throw error;
          } finally {
            this.preparingManagedWork--;
          }
        }, settings).catch(error => {
          if (answeredQuestion) codexConversations.questionFailed(answeredQuestion.id, error);
          throw error;
        });
      const question = answeredQuestion && codexConversations.questionDelivered(answeredQuestion.id);
      this.sendJson(response, threadId ? 202 : 201, { ok: true, ...reply, ...(question ? { question } : {}) });
      return true;
    }
    if (threadId) {
      if (request.method === "GET" && !action) {
        const thread = await codexConversations.readThread(threadId);
        this.sendJson(response, 200, { ok: true, thread });
        return true;
      }
      if (request.method === "POST" && action === "interrupt") {
        const body = await this.readJson<{ turnId?: unknown }>(request, {});
        if (typeof body.turnId !== "string" || !body.turnId.trim()) {
          throw new Error("A running Codex turn ID is required.");
        }
        await codexConversations.interruptTurn(
          threadId,
          body.turnId,
        );
        this.sendJson(response, 200, { ok: true });
        return true;
      }
      if (request.method === "POST" && action === "archive") {
        await codexConversations.archiveThread(threadId);
        this.sendJson(response, 200, { ok: true });
        return true;
      }
    }

    const requestMatch = /^\/codex\/requests\/([^/]+)\/respond$/.exec(
      url.pathname,
    );
    if (request.method === "POST" && requestMatch?.[1]) {
      const body = await this.readJson<{ result?: unknown }>(request, {});
      if (!("result" in body)) {
        throw new Error("A Codex request response is required.");
      }
      const questionId = decodeURIComponent(requestMatch[1]);
      if (codexConversations.questions.get(questionId)) {
        assertFreeBrowser();
        if (this.managedRenderer && codexConversations.hasActiveTurns) this.taskAccess!.assertActive();
        const answer = (body.result as { answer?: unknown } | null)?.answer;
        const result = await codexConversations.answerQuestion(questionId, answer);
        this.sendJson(response, 200, { ok: true, ...result });
        return true;
      }
      await codexConversations.respondToRequest(
        decodeURIComponent(requestMatch[1]) as CodexRequestId,
        body.result,
      );
      this.sendJson(response, 200, { ok: true });
      return true;
    }

    this.sendJson(response, 404, {
      ok: false,
      error: "Codex endpoint not found.",
    });
    return true;
  }

  private normalizeCodexChatMessage(
    value: unknown,
    required: true,
  ): string;
  private normalizeCodexChatMessage(
    value: unknown,
    required: false,
  ): string | undefined;
  private normalizeCodexChatMessage(
    value: unknown,
    required: boolean,
  ): string | undefined {
    if (value === undefined || value === null || value === "") {
      if (required) {
        throw new Error("A Codex message is required.");
      }
      return undefined;
    }
    if (typeof value !== "string") {
      throw new Error("The Codex message must be text.");
    }
    const message = value.trim();
    if (!message) {
      if (required) {
        throw new Error("A Codex message is required.");
      }
      return undefined;
    }
    if (message.length > MAX_CODEX_CHAT_MESSAGE) {
      throw new Error(
        `Codex messages cannot exceed ${MAX_CODEX_CHAT_MESSAGE.toLocaleString()} characters.`,
      );
    }
    return message;
  }

  private async normalizeCodexChatFilePaths(value: unknown): Promise<string[]> {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > MAX_CHAT_ATTACHMENTS) {
      throw new WorkspaceFileError(400, `A message can contain up to ${MAX_CHAT_ATTACHMENTS} project files.`);
    }
    const paths: string[] = [];
    for (const valuePath of value) {
      if (typeof valuePath !== "string" || !valuePath.trim()) {
        throw new WorkspaceFileError(400, "Each attachment needs a project file path.");
      }
      let canonicalPath: string;
      try {
        canonicalPath = await this.resolveProjectFile(valuePath);
      } catch (error) {
        if (this.isMissingPath(error)) {
          throw new WorkspaceFileError(404, "The attached project file no longer exists. Remove it and attach the file again.");
        }
        throw error;
      }
      const path = relative(await realpath(this.projectRoot), canonicalPath).split(sep).join("/");
      if (!paths.includes(path)) paths.push(path);
    }
    return paths;
  }

  private async normalizeCodexChatImagePaths(
    value: unknown,
  ): Promise<string[]> {
    if (value === undefined || value === null) {
      return [];
    }
    if (!Array.isArray(value)) {
      throw new WorkspaceFileError(400,
        "Codex image attachments must be a list of project files.",
      );
    }
    if (value.length > MAX_CHAT_ATTACHMENTS) {
      throw new WorkspaceFileError(400,
        `A Codex message cannot contain more than ${MAX_CHAT_ATTACHMENTS} images.`,
      );
    }

    const imagePaths: string[] = [];
    for (const valuePath of value) {
      if (typeof valuePath !== "string" || !valuePath.trim()) {
        throw new WorkspaceFileError(400,
          "Each Codex image attachment needs a project file path.",
        );
      }
      let path: string;
      try {
        path = await this.resolveProjectFile(valuePath);
      } catch (error) {
        if (this.isMissingPath(error)) {
          throw new WorkspaceFileError(404, "The attached image no longer exists. Remove it and attach the image again.");
        }
        throw error;
      }
      const extension = extname(path).toLowerCase();
      if (![".jpeg", ".jpg", ".png", ".webp"].includes(extension)) {
        throw new WorkspaceFileError(400,
          "Codex screenshot attachments must be PNG, JPEG, or WebP images.",
        );
      }
      const details = await stat(path);
      if (details.size > MAX_CHAT_IMAGE_BYTES) {
        throw new WorkspaceFileError(400,
          "Codex screenshot attachments cannot exceed 20 MiB each.",
        );
      }
      if (!imagePaths.includes(path)) {
        imagePaths.push(path);
      }
    }
    return imagePaths;
  }

  private async handleHttp(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", this.origin);
    try {
      if (url.pathname === "/external-mcp") {
        await this.handleExternalMcp(request, response, url);
        return;
      }
      const externalToken = request.headers["x-cadground-external-mcp-token"];
      let externalAccess: ExternalMcpAccess | undefined;
      if (externalToken !== undefined) {
        externalAccess = typeof externalToken === "string" ? this.externalRequests.get(externalToken) : undefined;
        if (!externalAccess || this.externalLease?.access !== externalAccess || url.pathname !== "/command" ||
          request.method !== "POST" || url.searchParams.get("scene") !== sceneUrlValue(this.session!.document.source) ||
          (url.searchParams.get("workspace") ?? DEFAULT_WORKSPACE_ID) !== DEFAULT_WORKSPACE_ID) {
          this.sendJson(response, 403, { ok: false, error: "External MCP command binding is invalid." });
          return;
        }
        await externalAccess.check();
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers":
            "Content-Type, Range, Idempotency-Key, X-CADground-Protocol-Version, X-CADground-Filename, X-CADground-Max-Preview-Points, X-CADground-Point-Count, X-CADground-Source-Point-Count, X-CADground-Eligible-Point-Count, X-CADground-Spatial-Volume",
        });
        response.end();
        return;
      }
      this.useRequestedHttpScene(url);
      const requestSceneKey = this.activeSceneKey;
      if (url.pathname === "/voice/transcriptions") {
        await this.handleVoiceTranscription(request, response);
        return;
      }
      if (await this.handleCodexHttp(request, response, url)) {
        return;
      }
      if (url.pathname === "/project-setup") {
        if (request.method === "GET") {
          this.sendJson(response, 200, { ok: true, ...this.projectSetupStatus() });
          return;
        }
        if (request.method !== "POST") {
          this.sendJson(response, 405, { ok: false, error: "Method not allowed." });
          return;
        }
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, { ok: false, error: "Project setup may only be started from localhost." });
          return;
        }
        const body = await this.readJson<{ demoId?: unknown }>(request, {});
        const demo = [...DEMO_SCENES, ...ADDITIONAL_DEMO_SCENES].find((entry) => entry.id === body.demoId);
        if (!demo) {
          this.sendJson(response, 400, { ok: false, error: "Choose one of the available demo scenes." });
          return;
        }
        try {
          if (this.projectSetupPromise) {
            await this.projectSetupPromise;
          }
          if (this.projectDemo) {
            if (this.projectDemo.setup.demoId !== demo.id) {
              throw new WorkspaceFileError(409, "This project already has a demo scene. Its files were not overwritten.");
            }
            this.sendJson(response, 200, { ok: true, ...this.projectSetupStatus() });
            return;
          }
          if (!this.workspaceStateRoot) {
            throw new WorkspaceFileError(409, "Project setup requires a persistent workspace.");
          }
          // Reserve setup before any asynchronous emptiness checks: another
          // tab or an upload cannot start while the copy is in flight.
          this.projectSetupPromise = (async () => {
            await resolveWorkspacePath(this.workspaceStateRoot!, "project/files");
            if (this.projectWrites > 0 || this.sceneSessions.size > 0 || this.sharedConversions.size > 0 ||
                (await readdir(this.projectFilesRoot)).length > 0 ||
                (await readdir(this.projectOutputsRoot)).length > 0) {
              throw new WorkspaceFileError(409, "This project already contains work. Its files were not overwritten.");
            }
            if (this.storageSocket) {
              await hostedStorageRequest(this.storageSocket, { action: "demo", demoId: demo.id, workspace: this.workspaceId });
              const prepared = await readProjectDemo(this.workspaceStateRoot!);
              if (!prepared) {
                throw new Error("The supplied sample was not initialized.");
              }
              return prepared;
            }
            return prepareProjectDemo(this.workspaceStateRoot!, this.publicAssetRoot, demo, this.demoLibraryRoot);
          })();
          try {
            this.projectDemo = await this.projectSetupPromise;
            this.registerConversion(this.projectDemo.setup.source!.id, this.projectDemo.conversion);
          } finally {
            this.projectSetupPromise = undefined;
          }
          this.sendJson(response, 201, { ok: true, ...this.projectSetupStatus() });
        } catch (error) {
          if (!(error instanceof WorkspaceFileError)) {
            throw error;
          }
          this.sendJson(response, error.status, { ok: false, error: error.message });
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/health") {
        this.sendJson(response, 200, {
          ok: true,
          workspaceId: this.workspaceId,
          protocolVersion: BROWSER_PROTOCOL_VERSION,
          browserConnected: this.browserCount > 0,
          browserCount: this.browserCount,
          rendererMode: this.managedRenderer ? "managed" : "user",
          revision: this.session?.revision ?? 0,
          activeSceneKey: this.activeSceneKey,
          sceneCount: this.sceneSessions.size,
          source: this.projectSetupStatus().source,
          projectSetup: this.projectSetupStatus(),
          pointCloudName: this.session?.document.scene.pointCloud.name,
          modelRevision: this.session?.document.scene.modelRevision,
          reconstruction: this.reconstruction
            ? {
                id: this.reconstruction.id,
                status: this.reconstruction.status,
                message: this.reconstruction.message,
                updatedAt: this.reconstruction.updatedAt,
              }
            : undefined,
        });
        return;
      }
      const geometryAssetMatch =
        /^\/geometry\/(scenes|pictures)\/([^/]+)$/.exec(
          url.pathname,
        );
      const sharedSceneGeometryMatch =
        /^\/geometry\/scenes\/(shared-file|builtin)\/([^/]+)$/.exec(
          url.pathname,
        );
      const sharedSceneQueryMatch =
        /^\/geometry\/queries\/(shared-file|builtin)\/([^/]+)$/.exec(
          url.pathname,
        );
      const sharedSceneSampleMatch =
        /^\/geometry\/samples\/(shared-file|builtin)\/([^/]+)$/.exec(
          url.pathname,
        );
      if (
        request.method === "POST" &&
        sharedSceneSampleMatch?.[1] &&
        sharedSceneSampleMatch[2]
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Scene geometry may only be sampled from the CADground app.",
          });
          return;
        }
        const body = await this.readJson<{
          volume?: SpatialVolume;
          exclusions?: SpatialVolume[];
          sampleLimit: number;
          supportLimit: number;
        }>(request);
        const located = this.geometrySource(
          sharedSceneSampleMatch[1] as BrowserSceneDocument["source"]["kind"],
          decodeURIComponent(sharedSceneSampleMatch[2]),
        );
        const sampling = new AbortController();
        response.once("close", () => sampling.abort());
        const sample = await this.sampleCopcPoints(
          located.source,
          located.storageId,
          {
            volume: body.volume
              ? normalizeSpatialVolume(body.volume)
              : undefined,
            exclusions: (body.exclusions ?? []).map((volume) =>
              normalizeSpatialVolume(volume),
            ),
          },
          body.sampleLimit,
          body.supportLimit,
          sampling.signal,
        );
        this.sendJson(response, 200, { ok: true, sample });
        return;
      }
      if (
        request.method === "POST" &&
        sharedSceneQueryMatch?.[1] &&
        sharedSceneQueryMatch[2]
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Scene geometry may only be queried from the CADground app.",
          });
          return;
        }
        const rawQuery = await this.readJson<CopcPointQuery>(request, {});
        const query: CopcPointQuery = {
          volume: rawQuery.volume
            ? normalizeSpatialVolume(rawQuery.volume)
            : undefined,
          exclusions: (rawQuery.exclusions ?? []).map((volume) =>
            normalizeSpatialVolume(volume),
          ),
          pointIds: rawQuery.pointIds,
        };
        if (query.pointIds) {
          if (
            !Array.isArray(query.pointIds) ||
            query.pointIds.some(
              (pointId) => !Number.isInteger(pointId) || pointId < 0,
            )
          ) {
            this.sendJson(response, 400, {
              ok: false,
              error: "COPC query point IDs must be non-negative integers.",
            });
            return;
          }
          query.pointIds = [...new Set(query.pointIds)];
        }
        const located = this.geometrySource(
          sharedSceneQueryMatch[1] as BrowserSceneDocument["source"]["kind"],
          decodeURIComponent(sharedSceneQueryMatch[2]),
        );
        const asset = await this.createCopcQueryAsset(
          located.source,
          located.storageId,
          query,
        );
        this.sendJson(response, 200, { ok: true, asset });
        return;
      }
      if (
        request.method === "POST" &&
        sharedSceneGeometryMatch?.[1] &&
        sharedSceneGeometryMatch[2]
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error:
              "Scene geometry may only be prepared from localhost.",
          });
          return;
        }
        const pointCount = Number(
          request.headers["x-cadground-point-count"],
        );
        if (
          !Number.isInteger(pointCount) ||
          pointCount <= 0 ||
          pointCount >= 2 ** 32 - 1
        ) {
          this.sendJson(response, 400, {
            ok: false,
            error: "The scene geometry point count is invalid.",
          });
          return;
        }
        try {
          const located = this.geometrySource(
            sharedSceneGeometryMatch[1] as BrowserSceneDocument["source"]["kind"],
            decodeURIComponent(sharedSceneGeometryMatch[2]),
          );
          const asset = await this.prepareScenePointAsset(
            located.source,
            located.storageId,
            pointCount,
          );
          this.sendJson(response, 200, {
            ok: true,
            prepared: true,
            asset,
          });
        } catch (error) {
          if (error instanceof UnsupportedScenePointPlyError) {
            this.sendJson(response, 200, {
              ok: true,
              prepared: false,
              reason: error.message,
            });
            return;
          }
          throw error;
        }
        return;
      }
      if (
        request.method === "PUT" &&
        geometryAssetMatch?.[1] &&
        geometryAssetMatch[2]
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error:
              "Geometry snapshots may only be uploaded from localhost.",
          });
          return;
        }
        const scope = geometryAssetMatch[1] as
          | "scenes"
          | "pictures";
        const sourceId = decodeURIComponent(
          geometryAssetMatch[2],
        );
        const asset = await this.receivePointGeometryAsset(
          request,
          scope,
          sourceId,
        );
        this.sendJson(response, 200, { ok: true, asset });
        return;
      }
      if (request.method === "POST" && url.pathname === "/session/reset") {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "The workspace may only be reset from localhost.",
          });
          return;
        }
        if (this.isReconstructionActive()) {
          this.sendJson(response, 409, {
            ok: false,
            error:
              "Wait for the active AI reconstruction to finish before resetting.",
          });
          return;
        }
        this.sendJson(response, 200, {
          ok: true,
          cleared: this.resetWorkspaceHistory(),
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/reconstruct") {
        if (this.managedRenderer) {
          this.sendJson(response, 403, { ok: false, error: "Start Pro AI work from the CADground AI chat with a task authorization grant." });
          return;
        }
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Reconstruction may only be started from localhost.",
          });
          return;
        }
        if (!this.session || this.browserCount === 0) {
          this.sendJson(response, 409, {
            ok: false,
            error: "Open CADground and select a point cloud first.",
          });
          return;
        }
        if (this.isReconstructionActive()) {
          this.sendJson(response, 409, {
            ok: false,
            error: "A reconstruction is already running.",
            run: structuredClone(this.reconstruction),
          });
          return;
        }
        const body = await this.readJson<{
          instructions?: unknown;
          maxQaDepth?: unknown;
          resumeSessionId?: unknown;
        }>(request, {});
        const instructions = this.normalizeInstructions(
          body.instructions,
        );
        const run = this.startReconstruction(
          instructions,
          this.normalizeQaDepth(body.maxQaDepth),
          this.normalizeResumeSessionId(body.resumeSessionId),
        );
        this.sendJson(response, 202, {
          ok: true,
          run,
        });
        return;
      }
      const reconstructionControl =
        /^\/reconstruct\/(pause|resume|stop)$/.exec(url.pathname);
      if (
        request.method === "POST" &&
        reconstructionControl?.[1]
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error:
              "Reconstruction controls may only be used from localhost.",
          });
          return;
        }
        try {
          const run = this.controlReconstruction(
            reconstructionControl[1] as "pause" | "resume" | "stop",
          );
          this.sendJson(response, 200, { ok: true, run });
        } catch (error) {
          this.sendJson(response, 409, {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : "Could not control reconstruction.",
            run: this.reconstruction
              ? structuredClone(this.reconstruction)
              : null,
          });
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/reconstruct") {
        this.sendJson(response, 200, {
          ok: true,
          run: this.reconstruction
            ? structuredClone(this.reconstruction)
            : null,
        });
        return;
      }
      if (url.pathname === "/workspace-files" || url.pathname === "/workspace-files/content") {
        const root = this.workspaceStateRoot ?? this.projectRoot;
        const path = url.searchParams.get("path") ?? "";
        try {
          if (request.method === "GET" && url.pathname === "/workspace-files") {
            const listing = await listWorkspaceFiles(root, this.projectRoot, path);
            this.sendJson(response, 200, { ok: true, ...listing });
          } else if (request.method === "GET") {
            const file = await resolveWorkspaceFile(root, path);
            await this.sendProjectFile(response, file, {
              download: url.searchParams.get("download") === "1",
              textPreview: url.searchParams.get("preview") === "text",
            });
          } else if (request.method === "DELETE" && url.pathname === "/workspace-files") {
            if (!this.isAllowedBrowserOrigin(request)) {
              throw new WorkspaceFileError(403, "Files may only be deleted from the CADground app.");
            }
            await deleteWorkspaceFile(root, this.projectRoot, path);
            this.sendJson(response, 200, { ok: true });
          } else {
            this.sendJson(response, 405, { ok: false, error: "Method not allowed." });
          }
        } catch (error) {
          if (error instanceof WorkspaceFileError) {
            this.sendJson(response, error.status, { ok: false, error: error.message });
          } else if (this.isMissingPath(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
            this.sendJson(response, 404, { ok: false, error: "This workspace file or folder no longer exists." });
          } else {
            throw error;
          }
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/upload-policy") {
        this.sendJson(response, 200, { ok: true, policy: this.uploadPolicy });
        return;
      }
      if (request.method === "POST" && url.pathname === "/project-files") {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Project files may only be uploaded from localhost.",
          });
          return;
        }
        try {
          if (this.projectSetupPromise) {
            throw new WorkspaceFileError(409, "A demo scene is being copied. Wait for project setup to finish.");
          }
          this.projectWrites += 1;
          let file;
          try {
            file = await this.receiveProjectFile(request);
          } finally {
            this.projectWrites -= 1;
          }
          this.sendJson(response, 201, {
            ok: true,
            file: {
              name: file.name,
              path: `files/${file.name}`,
              byteLength: file.byteLength,
            },
          });
        } catch (error) {
          // Send the error before closing an unfinished request body.
          if (!request.complete) {
            response.setHeader("Connection", "close");
          }
          if (error instanceof WorkspaceFileError) {
            this.sendJson(response, error.status, { ok: false, error: error.message });
            return;
          }
          if (error instanceof ProjectFileUploadTooLargeError) {
            this.sendJson(response, 413, {
              ok: false,
              error: error.message,
            });
            return;
          }
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "EEXIST"
          ) {
            this.sendJson(response, 409, {
              ok: false,
              error: "A project file with this name already exists.",
            });
            return;
          }
          throw error;
        }
        return;
      }
      if (
        request.method === "GET" &&
        url.pathname === "/project-files/content"
      ) {
        const requestedPath = url.searchParams.get("path");
        if (!requestedPath?.trim()) {
          this.sendJson(response, 400, {
            ok: false,
            error: "A project file path is required.",
          });
          return;
        }
        try {
          const filePath = await this.resolveProjectFile(requestedPath);
          await this.sendProjectFile(response, filePath, {
            download: url.searchParams.get("download") === "1",
          });
        } catch (error) {
          const missing = this.isMissingPath(error);
          this.sendJson(response, missing ? 404 : 403, {
            ok: false,
            error: missing
              ? "Project file not found."
              : "This file is outside the current project.",
          });
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/project-scene") {
        const key = sceneKeyFromUrlValue(url.searchParams.get("scene") ?? "");
        const session = this.sceneSessions.get(key);
        if (session?.document.source.kind !== "model") {
          this.sendJson(response, 404, { ok: false, error: "This model scene has not been prepared." });
          return;
        }
        this.sendJson(response, 200, { ok: true, document: session.document });
        return;
      }
      if (request.method === "POST" && url.pathname === "/project-scene") {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Project scenes may only be prepared from localhost.",
          });
          return;
        }
        const body = await this.readJson<{ filename?: unknown; mode?: unknown }>(request, {});
        if (typeof body.filename !== "string") {
          this.sendJson(response, 400, {
            ok: false,
            error: "A project scene filename is required.",
          });
          return;
        }
        let filename: string;
        try {
          filename = safeUploadFilename(body.filename);
        } catch {
          this.sendJson(response, 400, {
            ok: false,
            error: "The project scene filename is invalid.",
          });
          return;
        }
        const mode = body.mode ?? "auto";
        if (mode !== "auto" && mode !== "scan" && mode !== "model") {
          this.sendJson(response, 400, { ok: false, error: "Choose automatic, scan or model." });
          return;
        }
        const modelFile = isModelFile(filename);
        this.assertUploadAllowed(filename, modelFile && mode !== "scan" ? "file" : "scene");
        const extension = extname(filename).toLowerCase();
        if (
          !(modelFile && mode !== "scan") && !SUPPORTED_POINT_CLOUD_INPUT_EXTENSIONS.includes(
            extension as (typeof SUPPORTED_POINT_CLOUD_INPUT_EXTENSIONS)[number],
          )
        ) {
          this.sendJson(response, 400, {
            ok: false,
            error: `Unsupported project scene format: ${extension || "no extension"}.`,
          });
          return;
        }
        if (this.projectSetupPromise) {
          this.sendJson(response, 409, { ok: false, error: "A demo scene is being copied. Wait for project setup to finish." });
          return;
        }
        let inputPath: string;
        let inputDetails;
        try {
          inputPath = await this.resolveProjectFile(`files/${filename}`);
          inputDetails = await stat(inputPath);
        } catch (error) {
          if (this.isMissingPath(error)) {
            this.sendJson(response, 404, {
              ok: false,
              error: `Project file ${filename} was not found.`,
            });
            return;
          }
          throw error;
        }
        if (!inputDetails.isFile()) {
          this.sendJson(response, 400, {
            ok: false,
            error: `${filename} is not a project file.`,
          });
          return;
        }
        try {
          let openAsModel = modelFile && extension !== ".glb" && extension !== ".ply";
          if (mode === "model") {
            if (!modelFile) throw new Error("This format can only be opened as a scan.");
            openAsModel = true;
          } else if (extension === ".ply" && mode === "auto") {
            try {
              const header = await inspectPly(inputPath);
              openAsModel = Number(header.metadata.faceCount) > 0;
            } catch (error) {
              // The scan converter records malformed inputs in the conversion catalog.
              console.warn(`Could not classify ${filename} from its PLY header.`, error);
            }
          }
          if (openAsModel) {
            const scene = `model:${filename}`;
            let session = this.sceneSessions.get(scene);
            if (!session) {
              let preparation = this.modelPreparations.get(scene);
              if (!preparation) {
                preparation = this.prepareModelScene(filename, inputPath, scene);
                this.modelPreparations.set(scene, preparation);
              }
              try {
                session = await preparation;
              } finally {
                this.modelPreparations.delete(scene);
              }
            } else {
              await this.waitForSceneSave(session);
            }
            this.useSceneSession(this.sceneSessions.get(scene) ?? session);
            this.sendJson(response, 201, { ok: true, scene });
            return;
          }
        } catch (error) {
          if (quotaExceeded(error) || error instanceof WorkspaceFileError) {
            throw error;
          }
          this.sendJson(response, 422, { ok: false, status: "failed", error: error instanceof Error ? error.message : String(error) });
          return;
        }
        const id = randomUUID();
        const outputDirectory = resolve(this.projectConversionRoot, id);
        let result: PointCloudConversionResult;
        try {
          result = await convertPointCloud({
            inputPath,
            outputDirectory,
            sourceStrategy: this.uploadPolicy.tier === "free" ? "link" : "copy",
          });
        } catch (error) {
          if (!(error instanceof PointCloudConversionError)) {
            throw error;
          }
          result = error.result;
          this.registerConversion(id, result);
          this.sendJson(response, 422, {
            ok: false,
            id,
            status: result.manifest.status,
            manifestUrl: `/conversions/${id}/manifest.json`,
            error: error.message,
            conversion: this.conversionSummary(result.manifest),
          });
          return;
        }
        this.registerConversion(id, result);
        const previewAvailable = Boolean(
          result.previewPath && result.previewName,
        );
        this.sendJson(response, previewAvailable ? 201 : 202, {
          ok: true,
          id,
          status: result.manifest.status,
          previewAvailable,
          previewName: result.previewName,
          previewUrl:
            previewAvailable && result.previewName
              ? `/clouds/${id}/${encodeURIComponent(result.previewName)}`
              : undefined,
          manifestUrl: `/conversions/${id}/manifest.json`,
          conversion: this.conversionSummary(result.manifest),
        });
        return;
      }
      if (
        request.method === "POST" &&
        url.pathname === "/experimental/poisson"
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error:
              "Experimental Poisson reconstruction may only be started from localhost.",
          });
          return;
        }
        if (!this.session || this.browserCount === 0) {
          this.sendJson(response, 409, {
            ok: false,
            error: "Open CADground and select a point cloud first.",
          });
          return;
        }
        if (this.poissonAbort) {
          this.sendJson(response, 409, {
            ok: false,
            error: "A Poisson reconstruction is already running.",
          });
          return;
        }

        const owner = this.externalLease?.access;
        const managedToken = request.headers["x-cadground-managed-renderer-token"];
        if (managedToken !== undefined && !this.managedRenderer?.authenticates(managedToken, sceneUrlValue(this.session.document.source))) {
          this.sendJson(response, 403, { ok: false, error: "Managed renderer authorization expired." });
          return;
        }
        if (owner && (!this.managedRenderer?.authenticates(managedToken, sceneUrlValue(this.session.document.source)) ||
            !this.pendingCalls.size || !owner.context.scopes.includes("mcp:write"))) {
          this.sendJson(response, 409, { ok: false, error: "The managed renderer is busy with another external AI request." });
          return;
        }
        const controller = new AbortController();
        this.poissonAbort = controller;
        this.poissonOwner = owner;
        let finished!: () => void;
        this.poissonDone = new Promise<void>((resolve) => { finished = resolve; });
        const cancel = () => controller.abort();
        owner?.signal.addEventListener("abort", cancel, { once: true });
        let upload: Awaited<ReturnType<SessionHub["receivePoissonPoints"]>> | undefined;
        let completed = false;
        try {
          owner?.signal.throwIfAborted();
          upload = await this.receivePoissonPoints(request);
          owner?.signal.throwIfAborted();
          const controls = this.poissonControls(url);
          const reconstruction = await runPoissonReconstruction({
            inputPath: upload.inputPath,
            outputPath: upload.outputPath,
            sourcePointCount: upload.sourcePointCount,
            eligiblePointCount: upload.eligiblePointCount,
            volume: upload.volume,
            controls,
            signal: controller.signal,
          });
          const outputDetails = await stat(upload.outputPath);
          const asset: PoissonMeshAsset = {
            id: upload.id,
            method: reconstruction.method,
            url: `/mesh-assets/${encodeURIComponent(upload.id)}`,
            path: upload.outputPath,
            uri: pathToFileURL(upload.outputPath).href,
            bytes: outputDetails.size,
            statistics: structuredClone(reconstruction.statistics),
            supportReport: structuredClone(
              reconstruction.supportReport,
            ),
            warnings: [...reconstruction.warnings],
          };
          this.sharedMeshAssets.set(upload.id, {
            path: upload.outputPath,
            descriptor: asset,
          });
          await unlink(upload.inputPath).catch(() => undefined);
          completed = true;
          this.sendJson(response, 200, {
            ok: true,
            asset,
          });
        } finally {
          if (this.poissonAbort === controller) {
            this.poissonAbort = undefined;
          }
          owner?.signal.removeEventListener("abort", cancel);
          this.poissonOwner = undefined;
          this.poissonDone = undefined;
          finished();
          if (!completed && upload) {
            await rm(upload.runDirectory, {
              recursive: true,
              force: true,
            }).catch(() => undefined);
          }
        }
        return;
      }
      const meshAssetMatch = /^\/mesh-assets\/([^/]+)$/.exec(
        url.pathname,
      );
      if (request.method === "GET" && meshAssetMatch?.[1]) {
        await this.sendMeshAsset(
          response,
          decodeURIComponent(meshAssetMatch[1]),
        );
        return;
      }
      if (request.method === "POST" && url.pathname === "/cad-exports") {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "CAD files may only be exported from localhost.",
          });
          return;
        }
        if (!this.session) {
          this.sendJson(response, 409, {
            ok: false,
            error: "Open CADground and select a point cloud first.",
          });
          return;
        }
        const body = await this.readJson<{ format?: unknown; scope?: unknown; includeSource?: unknown }>(request, {});
        if (
          !["glb", "step", "stl"].includes(String(body.format)) ||
          (body.scope !== undefined && body.scope !== "visible" && body.scope !== "all") ||
          (body.includeSource !== undefined && typeof body.includeSource !== "boolean")
        ) {
          this.sendJson(response, 400, { ok: false, error: "Choose GLB, STEP or STL, visible/all scope, and a boolean includeSource." });
          return;
        }
        let exported: Awaited<ReturnType<SessionHub["exportSceneGeometry"]>>;
        try {
          exported = await this.exportSceneGeometry(structuredClone(this.session.document), body.format as "glb" | "step" | "stl", body.scope as ExportScope | undefined, body.includeSource as boolean | undefined);
        } catch (error) {
          console.error(
            `[CADground workspace ${this.workspaceId}] ${String(body.format).toUpperCase()} export failed.`,
            error,
          );
          this.sendJson(response, 422, {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : "Could not export the reconstructed CAD geometry.",
          });
          return;
        }
        response.writeHead(200, {
          "Content-Type": exported.mimeType,
          "Content-Length": exported.bytes.byteLength,
          "Content-Disposition":
            `attachment; filename="cadground-export.${exported.extension}"`,
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Expose-Headers":
            "Content-Disposition, X-CADground-Units",
          "X-CADground-Units": exported.extension === "glb" ? "meters" : "millimeters",
        });
        response.end(exported.bytes);
        return;
      }
      if (request.method === "GET" && url.pathname === "/conversions") {
        this.sendJson(response, 200, {
          ok: true,
          conversions: this.conversionCatalog(),
          savedScenes: [...this.sceneSessions.values()]
            .filter(({ document }) => document.source.kind !== "shared-file")
            .map(({ document }) => ({
              value: sceneUrlValue(document.source),
              name: document.scene.pointCloud.name,
            })),
        });
        return;
      }
      if (
        request.method === "GET" &&
        url.pathname === "/conversions/capabilities"
      ) {
        this.sendJson(response, 200, {
          ok: true,
          capabilities: await getConversionCapabilities(this.uploadPolicy.remoteConversion ? undefined : null),
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/conversions") {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Point-cloud conversion may only be started from localhost.",
          });
          return;
        }
        let upload: ConversionUpload;
        try {
          upload = await this.receiveConversionUpload(request);
        } catch (error) {
          if (error instanceof PointCloudUploadTooLargeError) {
            this.sendJson(response, 413, {
              ok: false,
              error: error.message,
            });
            return;
          }
          throw error;
        }
        let result: PointCloudConversionResult;
        try {
          result = await convertPointCloud({
            inputPath: upload.path,
            outputDirectory: upload.outputDirectory,
            sourceStrategy: "move",
            maxPreviewPoints: upload.maxPreviewPoints,
          });
        } catch (error) {
          if (!(error instanceof PointCloudConversionError)) {
            throw error;
          }
          result = error.result;
          this.registerConversion(upload.id, result);
          this.sendJson(response, 422, {
            ok: false,
            id: upload.id,
            status: result.manifest.status,
            manifestUrl: `/conversions/${upload.id}/manifest.json`,
            error: error.message,
            conversion: this.conversionSummary(result.manifest),
          });
          return;
        } finally {
          try {
            await rm(upload.uploadDirectory, {
              recursive: true,
              force: true,
            });
          } catch (error) {
            console.error(
              `Could not clean temporary upload directory ${upload.uploadDirectory}.`,
              error,
            );
          }
        }
        this.registerConversion(upload.id, result);
        const previewAvailable = Boolean(
          result.previewPath && result.previewName,
        );
        this.sendJson(response, previewAvailable ? 201 : 202, {
          ok: true,
          id: upload.id,
          status: result.manifest.status,
          previewAvailable,
          previewName: result.previewName,
          previewUrl:
            previewAvailable && result.previewName
              ? `/clouds/${upload.id}/${encodeURIComponent(result.previewName)}`
              : undefined,
          manifestUrl: `/conversions/${upload.id}/manifest.json`,
          conversion: this.conversionSummary(result.manifest),
        });
        return;
      }
      const conversionCopcMatch =
        /^\/conversions\/([^/]+)\/ensure-copc$/.exec(url.pathname);
      if (
        request.method === "POST" &&
        conversionCopcMatch?.[1]
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Point-cloud upgrades may only be started from localhost.",
          });
          return;
        }
        const id = decodeURIComponent(conversionCopcMatch[1]);
        this.assertServerConversionAllowed();
        await this.ensureUploadedConversionCopc(id);
        const conversion = this.sharedConversions.get(id);
        if (!conversion) {
          throw new Error(`Point-cloud conversion ${id} disappeared.`);
        }
        this.sendJson(response, 200, {
          ok: true,
          conversion: this.conversionCatalogEntry(id, conversion),
        });
        return;
      }
      const builtinCopcMatch =
        /^\/builtin-scenes\/([^/]+)\/ensure-copc$/.exec(url.pathname);
      if (
        request.method === "POST" &&
        builtinCopcMatch?.[1]
      ) {
        if (!this.isAllowedBrowserOrigin(request)) {
          this.sendJson(response, 403, {
            ok: false,
            error: "Built-in scene conversion may only be started from localhost.",
          });
          return;
        }
        const sceneId = decodeURIComponent(builtinCopcMatch[1]);
        if (!demoSceneById(sceneId)?.conversionManifestUrl) {
          this.assertServerConversionAllowed();
        }
        const prepared = await this.ensureBuiltinSceneCopc(sceneId);
        const conversion = this.sharedConversions.get(prepared.storageId);
        if (!conversion) {
          throw new Error(`Built-in scene conversion ${sceneId} disappeared.`);
        }
        this.sendJson(response, 200, {
          ok: true,
          conversion: this.conversionCatalogEntry(
            prepared.storageId,
            conversion,
          ),
        });
        return;
      }
      const conversionManifestMatch =
        /^\/conversions\/([^/]+)\/manifest\.json$/.exec(url.pathname);
      if (
        request.method === "GET" &&
        conversionManifestMatch?.[1]
      ) {
        const conversion = this.sharedConversions.get(
          decodeURIComponent(conversionManifestMatch[1]),
        );
        if (!conversion) {
          this.sendJson(response, 404, {
            ok: false,
            error: "Point-cloud conversion not found.",
          });
          return;
        }
        this.sendJson(response, 200, conversion.manifest);
        return;
      }
      if (request.method === "POST" && url.pathname === "/clouds") {
        const cloud = await this.storeCloud(request);
        this.sendJson(response, 201, {
          ok: true,
          id: cloud.id,
          name: cloud.name,
        });
        return;
      }
      const cloudMatch = /^\/clouds\/([^/]+)\/[^/]+$/.exec(url.pathname);
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        cloudMatch?.[1]
      ) {
        await this.sendCloud(
          request,
          response,
          decodeURIComponent(cloudMatch[1]),
        );
        return;
      }
      if (request.method === "POST" && url.pathname === "/command") {
        const commandToken = request.headers["x-cadground-task-command-token"];
        const taskMatches = (): boolean => typeof commandToken === "string" && /^[0-9a-f]{64}$/.test(commandToken) &&
          typeof this.taskCommandToken === "string" && timingSafeEqual(Buffer.from(commandToken), Buffer.from(this.taskCommandToken));
        if (this.managedRenderer && !externalAccess && !taskMatches()) {
          this.sendJson(response, 403, { ok: false, error: "This MCP connection is not authorized for the current Pro AI task." });
          return;
        }
        const clientProtocol = Number(
          request.headers["x-cadground-protocol-version"],
        );
        if (clientProtocol !== BROWSER_PROTOCOL_VERSION) {
          this.sendJson(response, 409, {
            ok: false,
            protocolVersion: BROWSER_PROTOCOL_VERSION,
            error:
              `CADground MCP protocol mismatch (MCP ${
                Number.isFinite(clientProtocol)
                  ? clientProtocol
                  : "unknown"
              }, hub ${BROWSER_PROTOCOL_VERSION}). ` +
              "Restart the Codex task or MCP server before retrying.",
          });
          return;
        }
        const command = await this.readJson<BrowserCommand>(request);
        if (this.managedRenderer && !externalAccess && !taskMatches()) {
          this.sendJson(response, 403, { ok: false, error: "The Pro AI task changed while this command was being received." });
          return;
        }
        if (!command || typeof command.type !== "string") {
          this.sendJson(response, 400, {
            ok: false,
            error: "Invalid CADground command.",
          });
          return;
        }
        if (externalAccess) {
          externalAccess.signal.throwIfAborted();
          if (this.externalLease?.access !== externalAccess) throw new Error("External MCP scene lease changed.");
          assertExternalCommand(command, externalAccess.context.scopes);
        } else if (this.externalLease) {
          this.sendJson(response, 409, { ok: false, error: "CADground is busy with an external AI request." });
          return;
        }
        const result = await this.call(
          command,
          command.type === "poisson.reconstruct" ||
          command.type === "region.reconstruct"
            ? POISSON_COMMAND_TIMEOUT_MS
            : command.type === "fit.evaluate" ||
                command.type === "pointCloud.getAsset" ||
                command.type === "region.add" ||
                command.type === "region.update" ||
                command.type === "region.delete" ||
                command.type === "camera.takePicture" ||
                command.type === "picture.takeOrthographic" ||
                (command.type === "viewport.getUserViewpoint" &&
                  command.args.includePicture)
              ? FIT_COMMAND_TIMEOUT_MS
              : undefined,
          requestSceneKey,
        );
        this.sendJson(response, 200, { ok: true, result: result ?? null });
        return;
      }
      this.sendJson(response, 404, { ok: false, error: "Not found." });
    } catch (error) {
      const storageFull = quotaExceeded(error);
      this.sendJson(response, storageFull ? 413 : error instanceof ChatSubmissionConflict ? 409 : error instanceof UploadPolicyError || error instanceof WorkspaceFileError ? error.status : 503, {
        ok: false,
        error:
          storageFull ? this.storageErrorMessage()
            : error instanceof Error ? error.message : "Session hub request failed.",
      });
    }
  }

  private async handleVoiceTranscription(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      this.sendJson(response, 405, { ok: false, error: "Method not allowed." });
      return;
    }
    // The private editor gateway validates the SaaS session and rewrites the
    // browser origin to loopback before forwarding to this internal hub.
    if (!request.headers.origin || !this.isAllowedBrowserOrigin(request)) {
      this.sendJson(response, 403, { ok: false, error: "Open voice input from CADground Cloud." });
      return;
    }
    if (this.voiceTranscriptionBusy) {
      this.sendJson(response, 429, { ok: false, error: "Another recording is being transcribed. Please wait." });
      return;
    }
    this.voiceTranscriptionBusy = true;
    const aborted = new AbortController();
    const disconnected = () => aborted.abort();
    response.once("close", disconnected);
    const signal = AbortSignal.any([aborted.signal, AbortSignal.timeout(VOICE_TIMEOUT_MS)]);
    try {
      const text = await transcribeAudio(request, signal);
      if (!response.destroyed) {
        this.sendJson(response, 200, { ok: true, text });
      }
    } catch (error) {
      if (aborted.signal.aborted || response.destroyed) {
        return;
      }
      const status = error instanceof VoiceInputError ? error.status : signal.aborted ? 504 : 502;
      const message = error instanceof VoiceInputError ? error.message : signal.aborted
        ? "Speech recognition timed out. Please try again."
        : "Speech recognition failed. Please try again.";
      console.error(`[CADground voice] workspace=${this.workspaceId} status=${status}`);
      this.sendJson(response, status, { ok: false, error: message });
    } finally {
      response.off("close", disconnected);
      this.voiceTranscriptionBusy = false;
    }
  }

  private async storeCloud(
    request: IncomingMessage,
  ): Promise<{ id: string; name: string }> {
    const encodedName = request.headers["x-cadground-filename"];
    if (typeof encodedName !== "string") {
      throw new Error("The point-cloud filename is missing.");
    }
    let name: string;
    try {
      name = decodeURIComponent(encodedName);
    } catch {
      throw new Error("The point-cloud filename is invalid.");
    }
    const extension = extname(name).toLowerCase();
    if (extension !== ".pcd" && extension !== ".ply") {
      throw new Error("Only PCD and PLY point clouds can be shared.");
    }

    const id = randomUUID();
    const path = resolve(this.cloudRoot, `${id}${extension}`);
    const metadataPath = resolve(this.cloudRoot, `${id}.json`);
    const pendingMetadataPath = `${metadataPath}.tmp`;
    await mkdir(this.cloudRoot, { recursive: true });
    const storage = await this.reserveUploadStorage(request);
    try {
      await pipeline(Readable.from(request.iterator({ destroyOnReturn: false })), storage.limiter,
        createWriteStream(path, { flags: "wx" }));
      await writeFile(pendingMetadataPath, JSON.stringify({ name }) + "\n", {
        flag: "wx",
      });
      await rename(pendingMetadataPath, metadataPath);
    } catch (error) {
      await rm(path, { force: true });
      await rm(pendingMetadataPath, { force: true });
      throw error;
    } finally {
      storage.release();
    }
    this.sharedClouds.set(id, { path, name });
    return { id, name };
  }

  private useRequestedHttpScene(url: URL): void {
    const statefulPath =
      url.pathname.startsWith("/codex") ||
      url.pathname === "/health" ||
      url.pathname === "/command" ||
      url.pathname === "/session/reset" ||
      url.pathname === "/cad-exports" ||
      url.pathname.startsWith("/reconstruct") ||
      url.pathname === "/experimental/poisson";
    if (!statefulPath) {
      return;
    }
    const sceneId = url.searchParams.get("scene");
    if (!sceneId) {
      return;
    }
    const key = sceneKeyFromUrlValue(sceneId);
    const session = this.sceneSessions.get(key);
    if (!session) {
      throw new Error(
        `CADground workspace ${this.workspaceId} has not opened scene ${key}.`,
      );
    }
    this.useSceneSession(session);
  }

  private poissonControls(
    url: URL,
  ): PoissonReconstructionControls | undefined {
    const detail = url.searchParams.get("detail");
    const trimStrengthText = url.searchParams.get("trimStrength");
    const boundaryMode = url.searchParams.get("boundaryMode");
    const boundaryPaddingText =
      url.searchParams.get("boundaryPadding");
    if (
      detail === null &&
      trimStrengthText === null &&
      boundaryMode === null &&
      boundaryPaddingText === null
    ) {
      return undefined;
    }
    if (
      detail !== null &&
      detail !== "draft" &&
      detail !== "standard" &&
      detail !== "high"
    ) {
      throw new Error(`Unknown Poisson detail: ${detail}`);
    }
    if (
      boundaryMode !== null &&
      boundaryMode !== "trim" &&
      boundaryMode !== "close"
    ) {
      throw new Error(`Unknown Poisson boundary mode: ${boundaryMode}`);
    }
    const trimStrength =
      trimStrengthText === null ? undefined : Number(trimStrengthText);
    if (
      trimStrength !== undefined &&
      (!Number.isFinite(trimStrength) ||
        trimStrength < 0 ||
        trimStrength > 1)
    ) {
      throw new Error("Poisson trimStrength must be between 0 and 1.");
    }
    const boundaryPadding =
      boundaryPaddingText === null
        ? undefined
        : Number(boundaryPaddingText);
    if (
      boundaryPadding !== undefined &&
      (!Number.isFinite(boundaryPadding) || boundaryPadding < 0)
    ) {
      throw new Error("Poisson boundaryPadding must be non-negative.");
    }
    return {
      detail: detail ?? undefined,
      trimStrength,
      boundaryMode: boundaryMode ?? undefined,
      boundaryPadding,
    };
  }

  private async receivePointGeometryAsset(
    request: IncomingMessage,
    scope: "scenes" | "pictures",
    sourceId: string,
  ): Promise<PointGeometryAsset> {
    if (
      !sourceId ||
      sourceId.length > 500 ||
      /[\u0000-\u001f]/.test(sourceId)
    ) {
      throw new Error("The geometry asset ID is invalid.");
    }
    const pointCount = Number(
      request.headers["x-cadground-point-count"],
    );
    if (
      !Number.isInteger(pointCount) ||
      pointCount < 0 ||
      pointCount >= 2 ** 32 - 1
    ) {
      throw new Error("The geometry point count is invalid.");
    }
    const contentLength = Number(request.headers["content-length"]);
    if (
      Number.isFinite(contentLength) &&
      (contentLength <= 0 ||
        contentLength > MAX_GEOMETRY_ASSET_BYTES)
    ) {
      throw new Error(
        `Geometry assets must be between 1 byte and ${MAX_GEOMETRY_ASSET_BYTES.toLocaleString()} bytes.`,
      );
    }

    if (!this.session) {
      throw new Error("Load a CADground scene before storing geometry.");
    }
    const path = this.pointGeometryAssetPath(
      scope,
      sourceId,
      this.session.document.source,
    );
    const directory = dirname(path);
    await mkdir(directory, { recursive: true });
    let receivedBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_GEOMETRY_ASSET_BYTES) {
          callback(new Error("The geometry asset is too large."));
          return;
        }
        callback(null, chunk);
      },
    });
    const temporary = resolve(directory, `.geometry-${randomUUID()}.tmp`);
    try {
      await pipeline(
        Readable.from(request.iterator({ destroyOnReturn: false })),
        limiter,
        createWriteStream(temporary, { flags: "wx" }),
      );
      if (receivedBytes === 0) {
        throw new Error("The geometry asset is empty.");
      }
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    const details = await stat(path);
    return this.pointGeometryAsset(
      scope,
      sourceId,
      path,
      details.size,
      pointCount,
    );
  }

  private pointGeometryAssetPath(
    scope: "scenes" | "pictures",
    sourceId: string,
    source: BrowserSceneDocument["source"],
  ): string {
    const digest = createHash("sha256")
      .update(`${scope}:${sourceId}`)
      .digest("hex")
      .slice(0, 24);
    const root = this.workspaceStateRoot
      ? resolve(this.sceneRoot(source), "geometry")
      : resolve(this.geometryRoot, sceneStorageId(source));
    return resolve(
      root,
      scope === "scenes" ? "scenes" : "pictures",
      `${digest}.ply`,
    );
  }

  private pointGeometryAsset(
    scope: "scenes" | "pictures",
    sourceId: string,
    path: string,
    bytes: number,
    pointCount: number,
  ): PointGeometryAsset {
    const digest = createHash("sha256")
      .update(`${scope}:${sourceId}`)
      .digest("hex")
      .slice(0, 24);
    return {
      id:
        scope === "scenes"
          ? `scene-points-${digest}`
          : `visible-points-${sourceId}`,
      kind:
        scope === "scenes"
          ? "scene-points"
          : "visible-points",
      path,
      uri: pathToFileURL(path).href,
      mimeType: "application/octet-stream",
      format: "binary-little-endian-ply",
      bytes,
      pointCount,
      coordinateSpace: "scene",
      scope:
        scope === "scenes"
          ? "complete-active-scene"
          : "picture-visible-subset",
    };
  }

  private async prepareScenePointAsset(
    source: BrowserSceneDocument["source"],
    storageId: string,
    pointCount: number,
  ): Promise<PointGeometryAsset> {
    const key = `${sceneSourceKey(source)}:${pointCount}`;
    const running = this.scenePointAssetPreparations.get(key);
    if (running) {
      return running;
    }
    const preparation = this.createScenePointAsset(
      source,
      storageId,
      pointCount,
    );
    this.scenePointAssetPreparations.set(key, preparation);
    try {
      return await preparation;
    } finally {
      if (this.scenePointAssetPreparations.get(key) === preparation) {
        this.scenePointAssetPreparations.delete(key);
      }
    }
  }

  private async createScenePointAsset(
    source: BrowserSceneDocument["source"],
    storageId: string,
    pointCount: number,
  ): Promise<PointGeometryAsset> {
    const cloud = this.sharedClouds.get(storageId);
    if (!cloud) {
      throw new Error(`Point cloud ${sceneSourceKey(source)} was not found.`);
    }
    const conversion = this.sharedConversions.get(storageId)?.manifest;
    if (conversion?.preview?.format === "COPC") {
      if (conversion.preview.pointCount !== pointCount) {
        throw new Error(
          `COPC ${sceneSourceKey(source)} contains ${conversion.preview.pointCount.toLocaleString()} points, not the requested ${pointCount.toLocaleString()}.`,
        );
      }
      const details = await stat(cloud.path);
      const sourceKey = sceneSourceKey(source);
      const digest = createHash("sha256")
        .update(`copc:${sourceKey}:${conversion.preview.sha256}`)
        .digest("hex")
        .slice(0, 24);
      return {
        id: `scene-points-${digest}`,
        kind: "scene-points",
        path: cloud.path,
        uri: pathToFileURL(cloud.path).href,
        mimeType: "application/octet-stream",
        format: "copc",
        bytes: details.size,
        pointCount,
        coordinateSpace: "scene",
        scope: "complete-active-scene",
        sourceOrigin:
          conversion.preview.coordinateTransform?.sourceOrigin ?? [0, 0, 0],
      };
    }
    if (extname(cloud.path).toLowerCase() !== ".ply") {
      throw new UnsupportedScenePointPlyError(
        `The server cannot normalize ${extname(cloud.path) || "this source format"}; CADground will retain its browser geometry path.`,
      );
    }
    const sourceKey = sceneSourceKey(source);
    const path = this.pointGeometryAssetPath(
      "scenes",
      sourceKey,
      source,
    );
    const prepared = await prepareScenePointPly(
      cloud.path,
      path,
      pointCount,
    );
    if (prepared.bytes > MAX_GEOMETRY_ASSET_BYTES) {
      throw new Error(
        `The normalized scene-point asset contains ${prepared.bytes.toLocaleString()} bytes; CADground supports at most ${MAX_GEOMETRY_ASSET_BYTES.toLocaleString()}.`,
      );
    }
    return this.pointGeometryAsset(
      "scenes",
      sourceKey,
      prepared.path,
      prepared.bytes,
      prepared.pointCount,
    );
  }

  private async createCopcQueryAsset(
    source: BrowserSceneDocument["source"],
    storageId: string,
    query: CopcPointQuery,
  ): Promise<PointGeometryAsset> {
    const cloud = this.sharedClouds.get(storageId);
    const conversion = this.sharedConversions.get(storageId)?.manifest;
    if (!cloud || conversion?.preview?.format !== "COPC") {
      throw new Error(`${sceneSourceKey(source)} is not a COPC scene.`);
    }
    const sourceOrigin =
      conversion.preview.coordinateTransform?.sourceOrigin ?? [0, 0, 0];
    const queryId = randomUUID();
    const outputPath = resolve(
      this.activeSceneDataRoot(),
      "point-queries",
      `${queryId}.ply`,
    );
    const result = await queryCopcPointCloud(
      cloud.path,
      outputPath,
      sourceOrigin,
      query,
    );
    const complete = await this.createScenePointAsset(
      source,
      storageId,
      result.sourcePointCount,
    );
    return {
      id: `scene-query-${queryId}`,
      kind: "scene-points",
      path: result.path,
      uri: pathToFileURL(result.path).href,
      mimeType: "application/octet-stream",
      format: "binary-little-endian-ply",
      bytes: result.bytes,
      pointCount: result.pointCount,
      coordinateSpace: "scene",
      scope: "spatial-query",
      subsetOf: complete.id,
      query: {
        volume: query.volume ? structuredClone(query.volume) : undefined,
        exclusions: query.exclusions
          ? structuredClone(query.exclusions)
          : undefined,
        pointIdCount: query.pointIds?.length,
        sourcePointCount: result.sourcePointCount,
      },
    };
  }

  private async sampleCopcPoints(
    source: BrowserSceneDocument["source"],
    storageId: string,
    query: CopcPointQuery,
    sampleLimit: number,
    supportLimit: number,
    signal: AbortSignal,
  ) {
    const cloud = this.sharedClouds.get(storageId);
    const conversion = this.sharedConversions.get(storageId)?.manifest;
    if (!cloud || conversion?.preview?.format !== "COPC") {
      throw new Error(`${sceneSourceKey(source)} is not a COPC scene.`);
    }
    const sourceOrigin =
      conversion.preview.coordinateTransform?.sourceOrigin ?? [0, 0, 0];
    return sampleCopcPointCloud(
      cloud.path,
      sourceOrigin,
      query,
      sampleLimit,
      supportLimit,
      signal,
    );
  }

  private async receivePoissonPoints(
    request: IncomingMessage,
  ): Promise<{
    id: string;
    runDirectory: string;
    inputPath: string;
    outputPath: string;
    sourcePointCount: number;
    eligiblePointCount: number;
    volume?: SpatialVolume;
  }> {
    const pointCount = Number(request.headers["x-cadground-point-count"]);
    const sourcePointCount = Number(
      request.headers["x-cadground-source-point-count"],
    );
    const eligiblePointCount = Number(
      request.headers["x-cadground-eligible-point-count"],
    );
    const volumeHeader =
      request.headers["x-cadground-spatial-volume"];
    let volume: SpatialVolume | undefined;
    if (volumeHeader !== undefined) {
      if (
        typeof volumeHeader !== "string" ||
        volumeHeader.length > 4_096
      ) {
        throw new Error("The Poisson spatial volume header is invalid.");
      }
      volume = normalizeSpatialVolume(
        JSON.parse(volumeHeader) as SpatialVolume,
      );
    }
    if (
      !Number.isInteger(pointCount) ||
      pointCount < 30 ||
      pointCount > MAX_POISSON_POINTS
    ) {
      throw new Error(
        `The Poisson sample must contain 30 to ${MAX_POISSON_POINTS.toLocaleString()} points.`,
      );
    }
    if (
      !Number.isInteger(sourcePointCount) ||
      !Number.isInteger(eligiblePointCount) ||
      sourcePointCount < eligiblePointCount ||
      eligiblePointCount < pointCount
    ) {
      throw new Error("The source or eligible point count is invalid.");
    }

    const expectedBytes = pointCount * 3 * Float32Array.BYTES_PER_ELEMENT;
    const contentLength = Number(request.headers["content-length"]);
    if (
      Number.isFinite(contentLength) &&
      contentLength !== expectedBytes
    ) {
      throw new Error(
        `Expected ${expectedBytes} bytes for ${pointCount.toLocaleString()} XYZ points.`,
      );
    }

    const id = randomUUID();
    const poissonRoot = this.workspaceStateRoot
      ? resolve(this.activeSceneDataRoot(), "poisson")
      : resolve(
          this.poissonRoot,
          sceneStorageId(this.session!.document.source),
        );
    const runDirectory = resolve(poissonRoot, id);
    const inputPath = resolve(runDirectory, "points.f32");
    const outputPath = resolve(runDirectory, "mesh.json");
    await mkdir(runDirectory, { recursive: true });
    let receivedBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > expectedBytes) {
          callback(new Error("The uploaded Poisson point buffer is too large."));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        request,
        limiter,
        createWriteStream(inputPath, { flags: "wx" }),
      );
      if (receivedBytes !== expectedBytes) {
        throw new Error(
          `Received ${receivedBytes} of ${expectedBytes} expected point bytes.`,
        );
      }
    } catch (error) {
      await rm(runDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }
    return {
      id,
      runDirectory,
      inputPath,
      outputPath,
      sourcePointCount,
      eligiblePointCount,
      volume,
    };
  }

  private async sendMeshAsset(
    response: ServerResponse,
    id: string,
  ): Promise<void> {
    const asset = this.sharedMeshAssets.get(id);
    if (!asset) {
      this.sendJson(response, 404, {
        ok: false,
        error: "Mesh asset not found.",
      });
      return;
    }
    const details = await stat(asset.path);
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": details.size,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "X-CADground-Mesh-Asset": asset.descriptor.id,
    });
    await pipeline(createReadStream(asset.path), response);
  }

  private storageErrorMessage(): string {
    const limit = this.uploadPolicy.tier === "free" ? "the Free project's 100 MB storage limit" : "your project storage limit";
    return `This operation exceeds ${limit}. Free up space in Files and retry.`;
  }

  // Open / convert can send a scan already saved by the project launcher.
  // Pin the original while comparing. A different file, even of the same
  // name and size, still goes through the normal upload and quota checks.
  private async conversionBody(
    request: IncomingMessage,
    name: string,
    path: string,
  ): Promise<AsyncIterable<Buffer> | undefined> {
    const chunks = request.iterator({ destroyOnReturn: false });
    if (this.uploadPolicy.tier !== "free") {
      return chunks;
    }
    const candidate = resolve(dirname(path), "original");
    const length = Number(request.headers["content-length"]);
    try {
      const file = await resolveWorkspacePath(this.projectRoot, `files/${name}`);
      const details = await lstat(file);
      if (!details.isFile() || details.size === 0 || details.size !== length) {
        return chunks;
      }
      await link(file, candidate);
    } catch (error) {
      if (this.isMissingPath(error)) {
        return chunks;
      }
      throw error;
    }

    const original = await open(candidate, "r");
    try {
      let matched = 0;
      while (true) {
        const { value, done } = await chunks.next();
        if (done) {
          if (matched !== length) {
            throw new WorkspaceFileError(400, "The scan upload was incomplete.");
          }
          await rename(candidate, path);
          return;
        }
        const buffer = Buffer.allocUnsafe(value.length);
        const { bytesRead } = await original.read(buffer);
        if (bytesRead !== value.length || !buffer.equals(value)) {
          // Replay the matching prefix without buffering the whole scan.
          return (async function* () {
            if (matched > 0) {
              yield* createReadStream(candidate, { end: matched - 1 });
            }
            yield value;
            yield* chunks;
          })();
        }
        matched += bytesRead;
      }
    } finally {
      await original.close();
    }
  }

  private async receiveConversionUpload(
    request: IncomingMessage,
  ): Promise<ConversionUpload> {
    const encodedName = request.headers["x-cadground-filename"];
    if (typeof encodedName !== "string") {
      throw new Error("The point-cloud filename is missing.");
    }
    let name: string;
    try {
      name = safeUploadFilename(decodeURIComponent(encodedName));
    } catch {
      throw new Error("The point-cloud filename is invalid.");
    }
    this.assertUploadAllowed(name, "scene");
    const extension = extname(name).toLowerCase();
    if (
      !SUPPORTED_POINT_CLOUD_INPUT_EXTENSIONS.includes(
        extension as (typeof SUPPORTED_POINT_CLOUD_INPUT_EXTENSIONS)[number],
      )
    ) {
      throw new Error(
        `Unsupported point-cloud format: ${extension || "no extension"}.`,
      );
    }

    const contentLengthHeader = request.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const contentLength = Number(contentLengthHeader);
      if (!Number.isInteger(contentLength) || contentLength < 1) {
        throw new Error("The point-cloud upload must not be empty.");
      }
      if (contentLength > MAX_POINT_CLOUD_UPLOAD_BYTES) {
        throw new PointCloudUploadTooLargeError(
          "Point-cloud uploads cannot exceed 1 GiB.",
        );
      }
    }

    const maxPreviewHeader =
      request.headers["x-cadground-max-preview-points"];
    let maxPreviewPoints: number | undefined;
    if (maxPreviewHeader !== undefined) {
      if (typeof maxPreviewHeader !== "string") {
        throw new Error("The preview point limit is invalid.");
      }
      maxPreviewPoints = Number(maxPreviewHeader);
      if (!Number.isInteger(maxPreviewPoints) || maxPreviewPoints < 1) {
        throw new Error("The preview point limit must be a positive integer.");
      }
    }

    const id = randomUUID();
    const uploadDirectory = resolve(
      this.projectConversionRoot,
      ".uploads",
      id,
    );
    const path = resolve(uploadDirectory, name);
    const outputDirectory = resolve(this.projectConversionRoot, id);
    let receivedBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_POINT_CLOUD_UPLOAD_BYTES) {
          callback(
            new PointCloudUploadTooLargeError(
              "Point-cloud uploads cannot exceed 1 GiB.",
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await mkdir(uploadDirectory, { recursive: true });
      const body = await this.conversionBody(request, name, path);
      if (body) {
        const storage = await this.reserveUploadStorage(request);
        try {
          await pipeline(Readable.from(body), storage.limiter, limiter, createWriteStream(path, { flags: "wx" }));
          if (receivedBytes === 0) {
            throw new Error("The point-cloud upload must not be empty.");
          }
        } finally {
          storage.release();
        }
      }
    } catch (error) {
      try {
        await rm(uploadDirectory, { recursive: true, force: true });
      } catch (cleanupError) {
        console.error(
          `Could not clean failed upload directory ${uploadDirectory}.`,
          cleanupError,
        );
      }
      throw error;
    }
    return {
      id,
      name,
      path,
      uploadDirectory,
      outputDirectory,
      maxPreviewPoints,
    };
  }

  private async receiveProjectFile(
    request: IncomingMessage,
  ): Promise<{ name: string; byteLength: number }> {
    const encodedName = request.headers["x-cadground-filename"];
    if (typeof encodedName !== "string") {
      throw new WorkspaceFileError(400, "The project filename is missing.");
    }
    let name: string;
    try {
      name = safeUploadFilename(decodeURIComponent(encodedName));
    } catch {
      throw new WorkspaceFileError(400, "The project filename is invalid.");
    }
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      throw new WorkspaceFileError(400, "The project filename contains control characters.");
    }
    this.assertUploadAllowed(name, "file");
    const contentLengthHeader = request.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const contentLength = Number(contentLengthHeader);
      if (!Number.isInteger(contentLength) || contentLength < 0) {
        throw new WorkspaceFileError(400, "The project file size is invalid.");
      }
      if (contentLength > MAX_PROJECT_FILE_BYTES) {
        throw new ProjectFileUploadTooLargeError(
          "Project files cannot exceed 8 GiB each.",
        );
      }
    }

    await mkdir(this.projectFilesRoot, { recursive: true });
    const workspaceRoot = this.workspaceStateRoot ?? this.projectRoot;
    await resolveWorkspacePath(
      workspaceRoot,
      relative(workspaceRoot, this.projectFilesRoot).split(sep).join("/"),
    );
    const filePath = resolve(this.projectFilesRoot, name);
    // Reject known duplicates before receiving a potentially large body. The
    // exclusive link below also protects against a concurrent upload.
    try {
      await lstat(filePath);
      throw new WorkspaceFileError(409, "A project file with this name already exists.");
    } catch (error) {
      if (!this.isMissingPath(error)) {
        throw error;
      }
    }
    // Publish only a complete file. An exclusive hard link preserves an existing
    // destination even when two uploads finish at the same time.
    const stagingRoot = resolve(this.projectRoot, ".cadground", "uploads");
    await mkdir(stagingRoot, { recursive: true });
    await resolveWorkspacePath(workspaceRoot, relative(workspaceRoot, stagingRoot).split(sep).join("/"));
    const storage = await this.reserveUploadStorage(request);
    let stagingDirectory: string | undefined;
    let receivedBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_PROJECT_FILE_BYTES) {
          callback(
            new ProjectFileUploadTooLargeError(
              "Project files cannot exceed 8 GiB each.",
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      stagingDirectory = await mkdtemp(resolve(stagingRoot, "upload-"));
      const stagedPath = resolve(stagingDirectory, "payload");
      await pipeline(
        Readable.from(request.iterator({ destroyOnReturn: false })),
        storage.limiter,
        limiter,
        createWriteStream(stagedPath, { flags: "wx" }),
      );
      await link(stagedPath, filePath);
    } finally {
      storage.release();
      if (stagingDirectory) {
        await rm(stagingDirectory, { recursive: true, force: true });
      }
    }
    return { name, byteLength: receivedBytes };
  }

  private async reserveUploadStorage(request: IncomingMessage): Promise<{ limiter: Transform; release: () => void }> {
    let maximum = Infinity;
    let reserved = 0;
    let allowance = "Free project's 100 MB";
    if (this.storageSocket || this.uploadPolicy.tier === "free") {
      // Retry if an upload finished or reserved space while files were counted.
      // A finished upload must be counted on disk before its reservation is gone.
      let used: number;
      let revision: number;
      let limit = FREE_PROJECT_STORAGE_BYTES;
      do {
        revision = this.uploadStorageRevision;
        if (this.storageSocket) {
          const status = await hostedStorageStatus(this.storageSocket);
          used = status.storageUsed;
          limit = status.storageLimit;
          allowance = status.tier === "free" ? "Free project's 100 MB" : "Pro organization's 50 GB";
        } else {
          used = await workspaceFileBytes(this.projectRoot) + await workspaceFileBytes(this.cloudRoot);
        }
      } while (revision !== this.uploadStorageRevision);
      const available = Math.max(0, limit - used - this.reservedUploadBytes);
      const length = request.headers["content-length"];
      maximum = length === undefined ? available : Number(length);
      if (!Number.isSafeInteger(maximum) || maximum < 0) {
        throw new WorkspaceFileError(400, "Invalid upload size.");
      }
      if (maximum > available || (maximum === 0 && length === undefined)) {
        throw new WorkspaceFileError(413, `Your ${allowance} storage allowance is full. Delete project files to free space.`);
      }
      reserved = maximum;
      this.reservedUploadBytes += reserved;
      this.uploadStorageRevision += 1;
    }
    let received = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > maximum) {
          callback(new WorkspaceFileError(413, `This upload exceeds your ${allowance} storage allowance. Delete project files to free space.`));
          return;
        }
        callback(null, chunk);
      },
    });
    return { limiter, release: () => {
      this.reservedUploadBytes -= reserved;
      this.uploadStorageRevision += 1;
    } };
  }

  private async resolveProjectFile(requestedPath: string): Promise<string> {
    if (requestedPath.includes("\0")) {
      throw new WorkspaceFileError(403, "The project file path is invalid.");
    }
    const lexicalPath = isAbsolute(requestedPath)
      ? resolve(requestedPath)
      : resolve(this.projectRoot, requestedPath);
    const lexicalRelative = relative(this.projectRoot, lexicalPath);
    if (
      lexicalRelative === "" ||
      lexicalRelative === ".." ||
      lexicalRelative.startsWith(`..${sep}`) ||
      isAbsolute(lexicalRelative)
    ) {
      throw new WorkspaceFileError(403, "The requested path is outside the project.");
    }
    const [realProjectRoot, realFilePath] = await Promise.all([
      realpath(this.projectRoot),
      realpath(lexicalPath),
    ]);
    const realRelative = relative(realProjectRoot, realFilePath);
    if (
      realRelative === "" ||
      realRelative === ".." ||
      realRelative.startsWith(`..${sep}`) ||
      isAbsolute(realRelative)
    ) {
      throw new WorkspaceFileError(403, "The requested path is outside the project.");
    }
    const details = await stat(realFilePath);
    if (!details.isFile()) {
      throw new WorkspaceFileError(400, "The requested project path is not a file.");
    }
    return realFilePath;
  }

  private async sendProjectFile(
    response: ServerResponse,
    filePath: string,
    options: { download?: boolean; textPreview?: boolean } = {},
  ): Promise<void> {
    const details = await stat(filePath);
    if (options.textPreview && details.size > MAX_FILE_PREVIEW_BYTES) {
      throw new WorkspaceFileError(413, "This file is too large to preview. Download it to read the full file.");
    }
    const extension = extname(filePath).toLowerCase();
    const contentTypes: Record<string, string> = {
      ".csv": "text/csv; charset=utf-8",
      ".gif": "image/gif",
      ".avif": "image/avif",
      ".glb": "model/gltf-binary",
      ".jpeg": "image/jpeg",
      ".jpg": "image/jpeg",
      ".json": "application/json; charset=utf-8",
      ".md": "text/markdown; charset=utf-8",
      ".pdf": "application/pdf",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".txt": "text/plain; charset=utf-8",
      ".webp": "image/webp",
    };
    const filename = basename(filePath);
    const fallbackFilename = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
    const encodedFilename = encodeURIComponent(filename).replaceAll("'", "%27");
    response.writeHead(200, {
      "Content-Type": options.textPreview ? "text/plain; charset=utf-8" : contentTypes[extension] ?? "application/octet-stream",
      "Content-Length": details.size,
      "Content-Disposition":
        `${options.download ? "attachment" : "inline"}; filename="${fallbackFilename}"; filename*=UTF-8''${encodedFilename}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    await pipeline(createReadStream(filePath), response);
  }

  private assertUploadAllowed(name: string, kind: "file" | "scene"): void {
    const error = uploadRejection(this.uploadPolicy, name, kind);
    if (error) {
      throw new UploadPolicyError(error);
    }
  }

  private assertServerConversionAllowed(): void {
    if (!this.uploadPolicy.remoteConversion) {
      throw new UploadPolicyError("LAS/LAZ server conversion is available on Pro. Upgrade your organization to convert this scene.");
    }
  }

  private registerConversion(
    id: string,
    result: PointCloudConversionResult,
  ): void {
    this.sharedConversions.set(id, {
      manifest: structuredClone(result.manifest),
      outputDirectory: result.outputDirectory,
      manifestPath: result.manifestPath,
    });
    if (
      result.manifest.status === "ready" &&
      result.manifest.preview &&
      result.previewPath &&
      result.previewName
    ) {
      this.sharedClouds.set(id, {
        path: result.previewPath,
        name: result.previewName,
      });
    }
  }

  private builtinCloudId(sceneId: string): string {
    return `builtin--${sceneId}`;
  }

  private geometrySource(
    kind: BrowserSceneDocument["source"]["kind"],
    id: string,
  ): {
    source: BrowserSceneDocument["source"];
    storageId: string;
  } {
    const storageId =
      kind === "builtin" ? this.builtinCloudId(id) : id;
    const cloud = this.sharedClouds.get(storageId);
    if (!cloud) {
      throw new Error(`Point cloud ${kind}:${id} was not found.`);
    }
    return {
      source: {
        kind,
        id,
        name:
          kind === "builtin"
            ? demoSceneById(id)?.name ?? cloud.name
            : cloud.name,
      },
      storageId,
    };
  }

  private async ensureUploadedConversionCopc(
    id: string,
  ): Promise<PointCloudConversionResult> {
    const existing = this.conversionUpgrades.get(id);
    if (existing) {
      return existing;
    }
    const conversion = this.sharedConversions.get(id);
    if (!conversion) {
      throw new Error(`Point-cloud conversion ${id} was not found.`);
    }
    const result: PointCloudConversionResult = {
      outputDirectory: conversion.outputDirectory,
      manifestPath: conversion.manifestPath,
      manifest: structuredClone(conversion.manifest),
      previewPath: this.sharedClouds.get(id)?.path,
      previewName: this.sharedClouds.get(id)?.name,
    };
    const upgrade = upgradeLasConversionToCopc(
      result,
      (message) =>
        console.log(
          `[CADground workspace ${this.workspaceId}] ${message}`,
        ),
    );
    this.conversionUpgrades.set(id, upgrade);
    try {
      const upgraded = await upgrade;
      this.registerConversion(id, upgraded);
      return upgraded;
    } finally {
      if (this.conversionUpgrades.get(id) === upgrade) {
        this.conversionUpgrades.delete(id);
      }
    }
  }

  private async ensureBuiltinSceneCopc(
    sceneId: string,
  ): Promise<{
    storageId: string;
    result: PointCloudConversionResult;
  }> {
    const scene = demoSceneById(sceneId);
    if (!scene?.progressivePointCloud) {
      throw new Error(
        `Built-in scene ${sceneId} has no authoritative progressive point-cloud source.`,
      );
    }
    const result = await ensureBuiltinCopc(
      PROJECT_ROOT,
      this.builtinConversionRoot,
      scene,
      (message) =>
        console.log(
          `[CADground built-in ${scene.id}] ${message}`,
        ),
    );
    const storageId = this.builtinCloudId(scene.id);
    this.registerConversion(storageId, result);
    return { storageId, result };
  }

  private conversionSummary(
    manifest: PointCloudConversionManifest,
  ): {
    status: PointCloudConversionManifest["status"];
    source: PointCloudConversionManifest["source"];
    preview: PointCloudConversionManifest["preview"];
    warnings: string[];
    losses: string[];
  } {
    return {
      status: manifest.status,
      source: structuredClone(manifest.source),
      preview: manifest.preview
        ? structuredClone(manifest.preview)
        : undefined,
      warnings: [...manifest.warnings],
      losses: [...manifest.losses],
    };
  }

  private conversionCatalogEntry(
    id: string,
    conversion: SharedConversion,
  ): PointCloudConversionCatalogEntry {
    const manifest = conversion.manifest;
    const preview = manifest.preview;
    const loadable = Boolean(preview && this.sharedClouds.has(id));
    return {
      id,
      createdAt: manifest.createdAt,
      status: manifest.status,
      source: {
        name: manifest.source.name,
        format: manifest.source.format,
        byteLength: manifest.source.byteLength,
      },
      preview: preview
        ? {
            name: preview.name,
            format: preview.format,
            byteLength: preview.byteLength,
            pointCount: preview.pointCount,
            sourcePointCount: preview.sourcePointCount,
            sampled: preview.sampled,
            sampleStep: preview.sampleStep,
            coordinateTransform: preview.coordinateTransform
              ? structuredClone(preview.coordinateTransform)
              : undefined,
          }
        : undefined,
      previewUrl:
        loadable && preview
          ? `/clouds/${encodeURIComponent(id)}/${encodeURIComponent(preview.name)}`
          : undefined,
      projectDemo: this.projectDemo?.setup.source?.id === id ? structuredClone(this.projectDemo.metadata) : undefined,
      manifestUrl:
        `/conversions/${encodeURIComponent(id)}/manifest.json`,
      warnings: [...manifest.warnings],
      losses: [...manifest.losses],
    };
  }

  private projectSetupStatus(): ProjectSetup {
    const source = this.session?.document.source ?? this.projectDemo?.setup.source;
    if (source) {
      return { initialized: true, source: structuredClone(source), scene: sceneUrlValue(source), demoId: this.projectDemo?.setup.demoId };
    }
    const upload = this.conversionCatalog().find((entry) => entry.status === "ready" && entry.preview && entry.previewUrl);
    if (upload?.preview) {
      return { initialized: true, source: { kind: "shared-file", id: upload.id, name: upload.preview.name }, scene: `upload:${upload.id}` };
    }
    return { initialized: false };
  }

  private conversionCatalog(): PointCloudConversionCatalogEntry[] {
    return [...this.sharedConversions.entries()]
      .filter(([id]) => !id.startsWith("builtin--"))
      .map(([id, conversion]) =>
        this.conversionCatalogEntry(id, conversion),
      )
      .sort((left, right) =>
        right.createdAt.localeCompare(left.createdAt),
      );
  }

  private async sendCloud(
    request: IncomingMessage,
    response: ServerResponse,
    id: string,
  ): Promise<void> {
    const cloud = this.sharedClouds.get(id);
    if (!cloud) {
      this.sendJson(response, 404, {
        ok: false,
        error: "Shared point cloud not found.",
      });
      return;
    }
    const details = await stat(cloud.path);
    const contentType =
      extname(cloud.name).toLowerCase() === ".glb"
        ? "model/gltf-binary"
        : "application/octet-stream";
    const range = request.headers.range;
    let start = 0;
    let end = details.size - 1;
    let status = 200;
    if (range !== undefined) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match || (!match[1] && !match[2])) {
        response.writeHead(416, {
          "Content-Range": `bytes */${details.size}`,
          "Accept-Ranges": "bytes",
          "Access-Control-Allow-Origin": "*",
        });
        response.end();
        return;
      }
      if (match[1]) {
        start = Number(match[1]);
        end = match[2] ? Number(match[2]) : details.size - 1;
      } else {
        const suffixLength = Number(match[2]);
        start = Math.max(0, details.size - suffixLength);
      }
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        start >= details.size
      ) {
        response.writeHead(416, {
          "Content-Range": `bytes */${details.size}`,
          "Accept-Ranges": "bytes",
          "Access-Control-Allow-Origin": "*",
        });
        response.end();
        return;
      }
      end = Math.min(end, details.size - 1);
      status = 206;
    }
    const contentLength = end - start + 1;
    response.writeHead(status, {
      "Content-Type": contentType,
      "Content-Length": contentLength,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers":
        "Accept-Ranges, Content-Length, Content-Range",
      "Accept-Ranges": "bytes",
      ...(status === 206
        ? { "Content-Range": `bytes ${start}-${end}/${details.size}` }
        : {}),
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    await pipeline(createReadStream(cloud.path, { start, end }), response);
  }

  private readJson<T>(
    request: IncomingMessage,
    emptyValue?: T,
  ): Promise<T> {
    return new Promise<T>((resolveRead, rejectRead) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      request.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_COMMAND_BYTES) {
          rejectRead(new Error("CADground command is too large."));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => {
        if (chunks.length === 0 && emptyValue !== undefined) {
          resolveRead(emptyValue);
          return;
        }
        try {
          resolveRead(
            JSON.parse(Buffer.concat(chunks).toString("utf8")) as T,
          );
        } catch {
          rejectRead(new Error("Request body must be valid JSON."));
        }
      });
      request.on("error", rejectRead);
    });
  }

  private normalizeInstructions(value: unknown): string | undefined {
    if (value === undefined || value === null || value === "") {
      return undefined;
    }
    if (typeof value !== "string") {
      throw new Error("Reconstruction instructions must be text.");
    }
    const instructions = value.trim();
    if (!instructions) {
      return undefined;
    }
    if (instructions.length > MAX_RECONSTRUCTION_INSTRUCTIONS) {
      throw new Error(
        `Reconstruction instructions cannot exceed ${MAX_RECONSTRUCTION_INSTRUCTIONS} characters.`,
      );
    }
    return instructions;
  }

  private normalizeQaDepth(value: unknown): number {
    if (value === undefined || value === null || value === "") {
      return 0;
    }
    const depth =
      typeof value === "number"
        ? value
        : typeof value === "string"
          ? Number(value)
          : Number.NaN;
    if (
      !Number.isInteger(depth) ||
      depth < 0 ||
      depth > MAX_QA_DEPTH
    ) {
      throw new Error(
        `QA depth must be an integer between 0 and ${MAX_QA_DEPTH}.`,
      );
    }
    return depth;
  }

  private normalizeResumeSessionId(value: unknown): string | undefined {
    if (value === undefined || value === null || value === "") {
      return undefined;
    }
    if (typeof value !== "string") {
      throw new Error("Codex session ID must be text.");
    }
    const sessionId = value.trim();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        sessionId,
      )
    ) {
      throw new Error("Codex session ID must be a UUID.");
    }
    return sessionId;
  }

  private isReconstructionActive(): boolean {
    return (
      this.reconstruction !== undefined &&
      ["running", "paused", "stopping"].includes(
        this.reconstruction.status,
      )
    );
  }

  private isAllowedBrowserOrigin(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (!origin) {
      return true;
    }
    try {
      const hostname = new URL(origin).hostname;
      return (
        hostname === "127.0.0.1" ||
        hostname === "localhost" ||
        hostname === "[::1]"
      );
    } catch {
      return false;
    }
  }

  private startReconstruction(
    instructions?: string,
    maxQaDepth = 0,
    resumeSessionId?: string,
  ): ReconstructionRunState {
    const timestamp = new Date().toISOString();
    const id = randomUUID();
    const reconstructionRoot = this.session
      ? this.workspaceStateRoot
        ? resolve(this.activeSceneDataRoot(), "reconstructions")
        : this.reconstructionRoot
          ? resolve(
              this.reconstructionRoot,
              sceneStorageId(this.session.document.source),
            )
          : undefined
      : undefined;
    const archive =
      reconstructionRoot && this.session
        ? new ReconstructionRunArchive(
            reconstructionRoot,
            id,
            this.session.document,
          )
        : undefined;
    const run: ReconstructionRunState = {
      id,
      status: "running",
      model: CODEX_MODEL,
      instructions,
      maxQaDepth,
      completedQaDepth: 0,
      stages: [],
      qaReports: [],
      ...(archive
        ? {
            artifactDirectory: archive.directory,
            sceneExportPath: archive.scenePath,
          }
        : {}),
      startedAt: timestamp,
      updatedAt: timestamp,
      message: "Starting Codex…",
    };
    this.reconstruction = run;
    this.reconstructionArchive = archive;
    if (archive && this.session) {
      archive.initialize(
        run,
        this.session.document,
        this.session.revision,
      );
      if (this.session.document.source.kind === "shared-file") {
        const source = this.sharedClouds.get(
          this.session.document.source.id,
        );
        if (source) {
          archive.archiveSourceFile(source.path);
        }
      }
    }
    this.reconstructionLineBuffer = "";
    this.reconstructionStageMessage = "";
    this.reconstructionBuilderSessionId = resumeSessionId;
    this.reconstructionErrorText = "";
    this.reconstructionFailureMessage = undefined;
    this.reconstructionStopRequested = false;
    if (this.reconstructionStopTimer) {
      clearTimeout(this.reconstructionStopTimer);
      this.reconstructionStopTimer = undefined;
    }
    this.publishReconstruction();
    this.launchReconstructionStage(
      "builder",
      0,
      resumeSessionId
        ? "Continue."
        : reconstructionPrompt(instructions, archive),
      resumeSessionId,
    );
    return structuredClone(this.reconstruction);
  }

  private launchReconstructionStage(
    kind: "builder" | "qa",
    round: number,
    prompt: string,
    resumeSessionId?: string,
  ): void {
    if (!this.reconstruction || !this.session) {
      throw new Error("No active reconstruction scene is available.");
    }
    const timestamp = new Date().toISOString();
    const stage: ReconstructionStageState = {
      id: `${kind}-${round}-${randomUUID().slice(0, 8)}`,
      kind,
      round,
      status: "running",
      model: CODEX_MODEL,
      startedAt: timestamp,
      updatedAt: timestamp,
      modelRevisionBefore: this.session.document.scene.modelRevision,
      toolUsage: {
        callCount: 0,
        failedCallCount: 0,
        durationMs: 0,
        byTool: {},
      },
    };
    this.reconstruction = {
      ...this.reconstruction,
      status: "running",
      currentStageId: stage.id,
      stages: [...this.reconstruction.stages, stage],
      updatedAt: timestamp,
      message:
        kind === "qa"
          ? `Starting independent QA round ${round}…`
          : round === 0
            ? "Starting reconstruction builder…"
            : `Starting repair builder ${round}…`,
    };
    this.reconstructionLineBuffer = "";
    this.reconstructionStageMessage = "";
    this.reconstructionErrorText = "";
    this.reconstructionFailureMessage = undefined;
    this.publishReconstruction();

    const commonArgs = [
      ...(process.env.CADGROUND_LOCAL_MODE === "1" ? [] : CODEX_MODEL_CATALOG_ARGS),
      "--model",
      CODEX_MODEL,
      "--config",
      `model_reasoning_effort="${CODEX_REASONING_EFFORT}"`,
      "--json",
    ];
    const args = resumeSessionId
      ? [
          "exec",
          "resume",
          "--dangerously-bypass-approvals-and-sandbox",
          ...commonArgs,
          resumeSessionId,
          prompt,
        ]
      : [
          "exec",
          "--yolo",
          ...commonArgs,
          ...(kind === "qa"
            ? ["--output-schema", QA_REPORT_SCHEMA_PATH]
            : []),
          "--color",
          "never",
          prompt,
        ];

    let child: ChildProcess;
    try {
      const invocation = codexInvocation(args, process.env);
      child = this.processLauncher(
        invocation.command,
        invocation.args,
        {
          cwd: PROJECT_ROOT,
          env: {
            ...process.env,
            CADGROUND_RUN_ID: this.reconstruction.id,
            CADGROUND_STAGE_ID: stage.id,
            CADGROUND_AGENT_ROLE: kind,
            CADGROUND_STAGE_ROUND: String(round),
            CADGROUND_WORKSPACE_ID: this.workspaceId,
            CADGROUND_SCENE_ID: sceneUrlValue(
              this.session!.document.source,
            ),
            ...(this.reconstructionArchive
              ? {
                  CADGROUND_RUN_DIRECTORY:
                    this.reconstructionArchive.directory,
                  CADGROUND_REPORT_PATH:
                    this.reconstructionArchive.reportPath,
                }
              : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
        },
      );
    } catch (error) {
      this.completeCurrentStage("failed");
      this.finishReconstruction(
        "failed",
        undefined,
        error instanceof Error
          ? error.message
          : "Could not start Codex.",
      );
      throw error;
    }

    this.reconstructionProcess = child;
    let terminalHandled = false;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.consumeCodexOutput(String(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.reconstructionArchive?.appendCodexError(
        String(chunk),
        stage.id,
      );
      this.reconstructionErrorText = this.limitText(
        `${this.reconstructionErrorText}${String(chunk)}`,
      );
    });
    child.once("error", (error) => {
      if (terminalHandled) {
        return;
      }
      terminalHandled = true;
      if (this.reconstructionProcess === child) {
        this.reconstructionProcess = undefined;
      }
      this.completeCurrentStage("failed");
      if (this.reconstructionStopRequested) {
        this.finishReconstruction(
          "stopped",
          this.reconstruction?.finalMessage,
        );
      } else {
        this.finishReconstruction("failed", undefined, error.message);
      }
    });
    child.once("close", (code, signal) => {
      if (terminalHandled) {
        return;
      }
      terminalHandled = true;
      if (this.reconstructionProcess === child) {
        this.reconstructionProcess = undefined;
      }
      if (this.reconstructionStopTimer) {
        clearTimeout(this.reconstructionStopTimer);
        this.reconstructionStopTimer = undefined;
      }
      this.flushCodexOutput();
      if (!this.isReconstructionActive()) {
        return;
      }
      if (this.reconstructionStopRequested) {
        this.completeCurrentStage("stopped");
        this.finishReconstruction(
          "stopped",
          this.reconstruction?.finalMessage,
        );
        return;
      }
      if (code === 0) {
        const completedStage = this.completeCurrentStage("completed");
        this.advanceReconstruction(completedStage);
        return;
      }
      this.completeCurrentStage("failed");
      const detail =
        this.reconstructionFailureMessage ??
        this.conciseProcessError(this.reconstructionErrorText);
      this.finishReconstruction(
        "failed",
        undefined,
        detail ||
          `Codex exited with ${code === null ? `signal ${signal}` : `code ${code}`}.`,
      );
    });
  }

  private completeCurrentStage(
    status: "completed" | "failed" | "stopped",
  ): ReconstructionStageState {
    if (!this.reconstruction || !this.reconstruction.currentStageId) {
      throw new Error("No reconstruction stage is active.");
    }
    const stageId = this.reconstruction.currentStageId;
    const current = this.reconstruction.stages.find(
      (stage) => stage.id === stageId,
    );
    if (!current) {
      throw new Error(`Unknown reconstruction stage: ${stageId}`);
    }
    const timestamp = new Date().toISOString();
    const finished: ReconstructionStageState = {
      ...current,
      status,
      updatedAt: timestamp,
      finishedAt: timestamp,
      durationMs: Math.max(
        0,
        Date.parse(timestamp) - Date.parse(current.startedAt),
      ),
      modelRevisionAfter:
        this.session?.document.scene.modelRevision ??
        current.modelRevisionBefore,
    };
    this.reconstruction = {
      ...this.reconstruction,
      currentStageId: undefined,
      stages: this.reconstruction.stages.map((stage) =>
        stage.id === stageId ? finished : stage,
      ),
      updatedAt: timestamp,
    };
    return structuredClone(finished);
  }

  private advanceReconstruction(
    stage: ReconstructionStageState,
  ): void {
    if (!this.reconstruction || !this.session) {
      return;
    }
    if (stage.kind === "builder") {
      const qualityGate = this.evaluateReconstructionQuality();
      this.reconstruction = {
        ...this.reconstruction,
        qualityGate,
        updatedAt: new Date().toISOString(),
      };

      if (stage.round < this.reconstruction.maxQaDepth) {
        const qaRound = stage.round + 1;
        this.launchReconstructionStage(
          "qa",
          qaRound,
          qaPrompt(
            qaRound,
            this.session.document.scene.modelRevision,
          ),
        );
        return;
      }

      if (
        this.reconstruction.maxQaDepth === 0 &&
        stage.round === 0
      ) {
        this.finishReconstruction(
          qualityGate.passed ? "completed" : "partial",
          this.reconstruction.finalMessage,
          undefined,
          qualityGate,
        );
        return;
      }

      const depthReason =
        `Maximum QA depth ${this.reconstruction.maxQaDepth} was reached ` +
        "after the final repair builder; that revision was not independently re-audited.";
      this.finishReconstruction(
        "partial",
        this.reconstruction.finalMessage,
        undefined,
        {
          ...qualityGate,
          passed: false,
          reasons: [...qualityGate.reasons, depthReason],
        },
      );
      return;
    }

    let qa: ReconstructionQaReport;
    try {
      qa = this.parseQaReport(
        this.reconstructionStageMessage,
        stage,
      );
    } catch (error) {
      this.finishReconstruction(
        "failed",
        undefined,
        error instanceof Error
          ? `Independent QA returned an invalid report: ${error.message}`
          : "Independent QA returned an invalid report.",
      );
      return;
    }

    this.reconstructionArchive?.saveQaReport(qa);
    this.reconstruction = {
      ...this.reconstruction,
      completedQaDepth: Math.max(
        this.reconstruction.completedQaDepth,
        qa.round,
      ),
      qaReports: [...this.reconstruction.qaReports, qa],
      updatedAt: new Date().toISOString(),
    };

    if (
      qa.verdict === "pass" &&
      this.reconstruction.qualityGate?.passed
    ) {
      this.finishReconstruction(
        "completed",
        this.reconstruction.finalMessage,
        undefined,
        this.reconstruction.qualityGate,
      );
      return;
    }

    this.launchReconstructionStage(
      "builder",
      qa.round,
      repairPrompt(
        qa.round,
        qa,
        this.reconstruction.qualityGate,
        this.reconstruction.instructions,
      ),
      this.reconstructionBuilderSessionId,
    );
  }

  private parseQaReport(
    text: string,
    stage: ReconstructionStageState,
  ): ReconstructionQaReport {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("The final response is not a JSON object.");
    }
    const report = value as Omit<ReconstructionQaReport, "round">;
    const stringArray = (
      candidate: unknown,
      label: string,
      minimum = 0,
    ): string[] => {
      if (
        !Array.isArray(candidate) ||
        candidate.length < minimum ||
        candidate.some(
          (item) => typeof item !== "string" || !item.trim(),
        )
      ) {
        throw new Error(`${label} is invalid.`);
      }
      return candidate.map((item) => String(item));
    };
    if (report.verdict !== "pass" && report.verdict !== "fail") {
      throw new Error("verdict must be pass or fail.");
    }
    if (
      !Number.isInteger(report.auditedModelRevision) ||
      report.auditedModelRevision !== stage.modelRevisionBefore ||
      report.auditedModelRevision !==
        this.session?.document.scene.modelRevision
    ) {
      throw new Error(
        "The audited model revision does not match the unchanged QA-stage revision.",
      );
    }
    if (typeof report.summary !== "string" || !report.summary.trim()) {
      throw new Error("summary is required.");
    }
    const pictureIds = stringArray(
      report.pictureIds,
      "pictureIds",
      3,
    );
    const qaPictures = pictureIds.map((pictureId) => {
      const picture = this.pictures.find(
        (candidate) =>
          candidate.pictureId === pictureId &&
          candidate.capturedAt >= stage.startedAt &&
          candidate.modelRevision === stage.modelRevisionBefore,
      );
      if (!picture) {
        throw new Error(
          `QA evidence picture ${pictureId} was not captured during this QA stage.`,
        );
      }
      return picture;
    });
    if (
      this.findDiversePictures(
        qaPictures,
        (this.session?.document.scene.pointCloud.volume.halfExtents.map(
          (extent) => extent * 2,
        ) as [number, number, number] | undefined) ?? [1, 1, 1],
      ).length < 3
    ) {
      throw new Error(
        "QA evidence does not contain three genuinely diverse camera views.",
      );
    }
    if (!Array.isArray(report.observedInventory)) {
      throw new Error("observedInventory is invalid.");
    }
    if (report.observedInventory.length === 0) {
      throw new Error("observedInventory must not be empty.");
    }
    const qaEvidenceIds = new Set(pictureIds);
    const checkedEvidence = (
      candidate: unknown,
      label: string,
    ): string[] => {
      const ids = stringArray(candidate, label, 1);
      if (ids.some((id) => !qaEvidenceIds.has(id))) {
        throw new Error(`${label} references a picture outside pictureIds.`);
      }
      return ids;
    };
    const observedInventory = report.observedInventory.map((item) => {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.name !== "string" ||
        !item.name.trim() ||
        typeof item.kind !== "string" ||
        !item.kind.trim()
      ) {
        throw new Error("observedInventory contains an invalid item.");
      }
      return {
        name: item.name,
        kind: item.kind,
        evidencePictureIds: checkedEvidence(
          item.evidencePictureIds,
          `inventory evidence for ${item.name}`,
        ),
      };
    });
    if (!Array.isArray(report.findings)) {
      throw new Error("findings is invalid.");
    }
    const severities = new Set(["blocker", "major", "minor"]);
    const categories = new Set([
      "missing-object",
      "wrong-identity",
      "unsupported-object",
      "position",
      "orientation",
      "dimensions",
      "boundary",
      "coverage",
      "topology",
      "intersection",
      "relationship",
      "other",
    ]);
    const objectIds = new Set(
      this.session?.document.scene.objects.map(({ id }) => id) ?? [],
    );
    const componentIds = new Set([
      ...(this.session?.document.scene.shapes.map(({ id }) => id) ?? []),
      ...(this.session?.document.scene.surfaces.map(({ id }) => id) ?? []),
      ...(this.session?.document.scene.meshes.map(({ id }) => id) ?? []),
    ]);
    const partitionFindingIds = (
      rawObjectIds: string[],
      rawComponentIds: string[],
    ): { objectIds: string[]; componentIds: string[] } => {
      const resolvedObjectIds = new Set<string>();
      const resolvedComponentIds = new Set<string>();
      for (const id of [...rawObjectIds, ...rawComponentIds]) {
        if (objectIds.has(id)) {
          resolvedObjectIds.add(id);
          continue;
        }
        if (
          componentIds.has(id) ||
          /^(?:shape|surface|mesh)-/.test(id)
        ) {
          resolvedComponentIds.add(id);
          continue;
        }
        throw new Error(`A finding references an unknown target ID: ${id}.`);
      }
      return {
        objectIds: [...resolvedObjectIds],
        componentIds: [...resolvedComponentIds],
      };
    };
    const findings = report.findings.map((finding) => {
      if (
        !finding ||
        typeof finding !== "object" ||
        !severities.has(finding.severity) ||
        !categories.has(finding.category) ||
        typeof finding.description !== "string" ||
        !finding.description.trim() ||
        typeof finding.requiredAction !== "string" ||
        !finding.requiredAction.trim()
      ) {
        throw new Error("findings contains an invalid item.");
      }
      const findingObjectIds = stringArray(
        finding.objectIds,
        "finding objectIds",
      );
      const findingComponentIds =
        "componentIds" in finding &&
        finding.componentIds !== undefined
          ? stringArray(
              finding.componentIds,
              "finding componentIds",
            )
          : [];
      const targets = partitionFindingIds(
        findingObjectIds,
        findingComponentIds,
      );
      return {
        severity: finding.severity,
        category: finding.category,
        objectIds: targets.objectIds,
        componentIds: targets.componentIds,
        description: finding.description,
        evidencePictureIds: checkedEvidence(
          finding.evidencePictureIds,
          "finding evidencePictureIds",
        ),
        requiredAction: finding.requiredAction,
      } as ReconstructionQaReport["findings"][number];
    });
    if (
      (report.verdict === "pass" && findings.length > 0) ||
      (report.verdict === "fail" && findings.length === 0)
    ) {
      throw new Error(
        "pass requires zero findings and fail requires at least one finding.",
      );
    }
    return {
      round: stage.round,
      verdict: report.verdict,
      auditedModelRevision: report.auditedModelRevision,
      summary: report.summary,
      pictureIds,
      observedInventory,
      findings,
    };
  }

  private controlReconstruction(
    action: "pause" | "resume" | "stop",
  ): ReconstructionRunState {
    if (!this.reconstruction || !this.reconstructionProcess) {
      throw new Error("No AI reconstruction process is active.");
    }

    if (action === "pause") {
      if (this.reconstruction.status !== "running") {
        throw new Error("Only a running reconstruction can be paused.");
      }
      this.signalReconstruction("SIGSTOP");
      const timestamp = new Date().toISOString();
      this.reconstruction = {
        ...this.reconstruction,
        status: "paused",
        stages: this.reconstruction.stages.map((stage) =>
          stage.id === this.reconstruction?.currentStageId
            ? { ...stage, status: "paused", updatedAt: timestamp }
            : stage,
        ),
        updatedAt: timestamp,
        message: "AI reconstruction paused.",
      };
      this.publishReconstruction();
      return structuredClone(this.reconstruction);
    }

    if (action === "resume") {
      if (this.reconstruction.status !== "paused") {
        throw new Error("Only a paused reconstruction can be resumed.");
      }
      this.signalReconstruction("SIGCONT");
      const timestamp = new Date().toISOString();
      this.reconstruction = {
        ...this.reconstruction,
        status: "running",
        stages: this.reconstruction.stages.map((stage) =>
          stage.id === this.reconstruction?.currentStageId
            ? { ...stage, status: "running", updatedAt: timestamp }
            : stage,
        ),
        updatedAt: timestamp,
        message: "AI reconstruction resumed.",
      };
      this.publishReconstruction();
      return structuredClone(this.reconstruction);
    }

    if (
      this.reconstruction.status !== "running" &&
      this.reconstruction.status !== "paused"
    ) {
      throw new Error("The reconstruction is already stopping.");
    }
    if (this.reconstruction.status === "paused") {
      this.signalReconstruction("SIGCONT");
    }
    this.reconstructionStopRequested = true;
    this.signalReconstruction("SIGTERM");
    this.reconstruction = {
      ...this.reconstruction,
      status: "stopping",
      updatedAt: new Date().toISOString(),
      message: "Stopping AI reconstruction…",
    };
    this.publishReconstruction();
    this.reconstructionStopTimer = setTimeout(() => {
      if (!this.reconstructionProcess || !this.reconstructionStopRequested) {
        return;
      }
      try {
        this.signalReconstruction("SIGKILL");
      } catch {
        // The process may have exited between the guard and signal.
      }
    }, 4_000);
    this.reconstructionStopTimer.unref();
    return structuredClone(this.reconstruction);
  }

  private signalReconstruction(signal: NodeJS.Signals): void {
    const child = this.reconstructionProcess;
    if (!child) {
      throw new Error("No AI reconstruction process is active.");
    }
    if (
      process.platform !== "win32" &&
      child.pid !== undefined
    ) {
      process.kill(-child.pid, signal);
      return;
    }
    if (!child.kill(signal)) {
      throw new Error(`Could not send ${signal} to Codex.`);
    }
  }

  private consumeCodexOutput(chunk: string): void {
    this.reconstructionLineBuffer += chunk;
    const lines = this.reconstructionLineBuffer.split(/\r?\n/);
    this.reconstructionLineBuffer = lines.pop() ?? "";
    for (const line of lines) {
      this.recordCodexEvent(line);
    }
  }

  private flushCodexOutput(): void {
    if (this.reconstructionLineBuffer.trim()) {
      this.recordCodexEvent(this.reconstructionLineBuffer);
    }
    this.reconstructionLineBuffer = "";
  }

  private recordCodexEvent(line: string): void {
    const stage = this.currentReconstructionStage();
    this.reconstructionArchive?.appendCodexEvent(line, stage?.id);
    let event: {
      type?: string;
      thread_id?: string;
      message?: string;
      error?: {
        message?: string;
      };
      usage?: Record<string, unknown>;
      item?: {
        type?: string;
        name?: string;
        tool?: string;
        text?: string;
      };
    };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      return;
    }

    let message: string | undefined;
    if (event.type === "thread.started") {
      if (event.thread_id) {
        this.patchCurrentReconstructionStage({
          sessionId: event.thread_id,
        });
        if (stage?.kind === "builder") {
          this.reconstructionBuilderSessionId = event.thread_id;
        }
      }
      message =
        stage?.kind === "qa"
          ? `Independent QA round ${stage.round} started.`
          : stage?.round
            ? `Repair builder ${stage.round} started.`
            : "Reconstruction builder started.";
    } else if (event.type === "turn.started") {
      message =
        stage?.kind === "qa"
          ? "QA is independently surveying the scene…"
          : "Inspecting the selected scene…";
    } else if (
      event.type === "item.started" &&
      event.item?.type === "mcp_tool_call"
    ) {
      const tool = event.item.tool ?? event.item.name;
      message = tool ? `Calling ${tool}…` : "Using CADground tools…";
    } else if (
      event.type === "item.completed" &&
      event.item?.type === "agent_message" &&
      event.item.text
    ) {
      this.reconstructionStageMessage = event.item.text;
      if (this.reconstruction && stage?.kind !== "qa") {
        this.reconstruction.finalMessage = this.limitText(event.item.text);
      }
      message =
        stage?.kind === "qa"
          ? "QA is preparing its independent verdict…"
          : "Preparing the reconstruction report…";
    } else if (event.type === "turn.completed") {
      const usage = this.codexTokenUsage(event.usage);
      if (usage) {
        this.patchCurrentReconstructionStage({ tokenUsage: usage });
      }
      message =
        stage?.kind === "qa"
          ? "Finalizing the QA report…"
          : "Finalizing reconstruction…";
    } else if (event.type === "turn.failed" || event.type === "error") {
      const reportedError =
        event.error?.message ??
        event.message ??
        "Codex reported an error.";
      this.reconstructionFailureMessage = this.limitText(reportedError);
      this.reconstructionErrorText = this.limitText(
        `${this.reconstructionErrorText}\n${reportedError}`,
      );
      message = "Codex reported an error.";
    }

    if (message) {
      this.updateReconstructionMessage(message);
    }
  }

  private currentReconstructionStage():
    | ReconstructionStageState
    | undefined {
    const run = this.reconstruction;
    if (!run?.currentStageId) {
      return undefined;
    }
    return run.stages.find(
      (stage) => stage.id === run.currentStageId,
    );
  }

  private patchCurrentReconstructionStage(
    patch: Partial<ReconstructionStageState>,
  ): void {
    if (!this.reconstruction?.currentStageId) {
      return;
    }
    const stageId = this.reconstruction.currentStageId;
    const timestamp = new Date().toISOString();
    this.reconstruction = {
      ...this.reconstruction,
      stages: this.reconstruction.stages.map((stage) =>
        stage.id === stageId
          ? { ...stage, ...patch, updatedAt: timestamp }
          : stage,
      ),
      updatedAt: timestamp,
    };
  }

  private codexTokenUsage(
    usage?: Record<string, unknown>,
  ): ReconstructionTokenUsage | undefined {
    if (!usage) {
      return undefined;
    }
    const value = (...names: string[]): number => {
      for (const name of names) {
        const candidate = usage[name];
        if (
          typeof candidate === "number" &&
          Number.isFinite(candidate) &&
          candidate >= 0
        ) {
          return Math.round(candidate);
        }
      }
      return 0;
    };
    const inputTokens = value("input_tokens", "inputTokens");
    const cachedInputTokens = value(
      "cached_input_tokens",
      "cachedInputTokens",
    );
    const outputTokens = value("output_tokens", "outputTokens");
    if (
      inputTokens === 0 &&
      cachedInputTokens === 0 &&
      outputTokens === 0
    ) {
      return undefined;
    }
    return {
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }

  private updateReconstructionMessage(message: string): void {
    if (!this.reconstruction || this.reconstruction.status !== "running") {
      return;
    }
    this.reconstruction = {
      ...this.reconstruction,
      updatedAt: new Date().toISOString(),
      message,
    };
    this.publishReconstruction();
  }

  private finishReconstruction(
    status: "completed" | "partial" | "failed" | "stopped",
    finalMessage?: string,
    error?: string,
    qualityGate?: ReconstructionRunState["qualityGate"],
  ): void {
    if (!this.reconstruction || !this.isReconstructionActive()) {
      return;
    }
    const timestamp = new Date().toISOString();
    this.reconstruction = {
      ...this.reconstruction,
      status,
      updatedAt: timestamp,
      finishedAt: timestamp,
      message:
        status === "completed"
          ? "Reconstruction completed."
          : status === "partial"
            ? "Reconstruction stopped before the quality gate passed."
            : status === "stopped"
              ? "Reconstruction stopped by the user."
              : "Reconstruction failed.",
      finalMessage:
        status === "completed" ||
        status === "partial" ||
        status === "stopped"
          ? finalMessage ?? this.reconstruction.finalMessage
          : undefined,
      error: status === "failed" ? this.limitText(error ?? "Unknown error.") : undefined,
      qualityGate,
    };
    this.publishReconstruction();
  }

  private evaluateReconstructionQuality(): NonNullable<
    ReconstructionRunState["qualityGate"]
  > {
    const reasons: string[] = [];
    const scene = this.session?.document.scene;
    const source = this.session?.document.source;
    const run = this.reconstruction;
    const fit = scene?.fitEvaluation;
    if (!scene || !source || !run) {
      return {
        passed: false,
        reasons: ["The final shared scene is unavailable."],
        qualifyingPictureIds: [],
        qualifyingRegistrationReviewIds: [],
        unresolvedRelationshipPairIds: [],
        unresolvedObjectIds: [],
      };
    }

    if (!fit) {
      reasons.push("No fit evaluation was recorded after reconstruction.");
    } else {
      if (fit.evaluatedAt < run.startedAt) {
        reasons.push(
          "The fit evaluation predates the current reconstruction run.",
        );
      }
      if (fit.modelRevision !== scene.modelRevision) {
        reasons.push(
          "The recorded fit evaluation does not match the final model revision.",
        );
      }
    }

    const qualifyingPictureIds = [
      ...new Set(
        scene.objects.flatMap((object) => {
          const final = object.reconstructionEvidence?.final;
          if (!final) {
            return [];
          }
          if ("sharedOverlayPictureIds" in final) {
            return final.sharedOverlayPictureIds;
          }
          return Object.values(final.overlayPictureIds);
        }),
      ),
    ];

    const validation = this.reconstructionGateState();
    if (scene.objects.length === 0) {
      reasons.push(
        "The scene has no reconstruction objects.",
      );
    }
    for (const object of validation.objects) {
      if (!object.passed) {
        reasons.push(
          ...object.reasons.map(
            (reason) => `Object ${object.id}: ${reason}`,
          ),
        );
      }
      const sceneObject = scene.objects.find(
        (candidate) => candidate.id === object.id,
      );
      const expectedStatus =
        sceneObject?.class === "noise" ? "excluded" : "validated";
      if (sceneObject?.status !== expectedStatus) {
        reasons.push(
          `Object ${object.id}: server status is ${sceneObject?.status ?? "missing"}, not ${expectedStatus}.`,
        );
      }
    }
    if (validation.unownedComponentIds.length > 0) {
      reasons.push(
        `CAD ownership: ${validation.unownedComponentIds.join(", ")} must belong to exactly one object.`,
      );
    }
    for (const integrity of validation.surfaceIntegrity) {
      if (!integrity.passed) {
        reasons.push(
          ...integrity.reasons.map(
            (reason) =>
              `Surface integrity ${integrity.objectId}: ${reason}`,
          ),
        );
      }
    }
    return {
      passed: reasons.length === 0,
      reasons,
      qualifyingPictureIds,
      qualifyingRegistrationReviewIds: [
        ...new Set(
          validation.registrationTargets
            .filter((target) => target.passed)
            .flatMap((target) => target.qualifyingReviewIds),
        ),
      ],
      unresolvedRelationshipPairIds:
        validation.unresolvedRelationships.map(
          (relationship) => relationship.pairId,
        ),
      unresolvedObjectIds: validation.objects
        .filter((object) => !object.passed)
        .map((object) => object.id),
    };
  }

  private findDiversePictures(
    candidates: CameraCapture[],
    sceneSize: [number, number, number],
  ): CameraCapture[] {
    const minimumPositionDistance = Math.max(
      Math.hypot(...sceneSize) * 0.1,
      0.1,
    );
    const sufficientlyDifferent = (
      left: CameraCapture,
      right: CameraCapture,
    ): boolean => {
      const positionDistance = Math.hypot(
        left.camera.position[0] - right.camera.position[0],
        left.camera.position[1] - right.camera.position[1],
        left.camera.position[2] - right.camera.position[2],
      );
      const directionDegrees = this.directionDegrees(
        left.camera.forward,
        right.camera.forward,
      );
      return (
        positionDistance >= minimumPositionDistance &&
        directionDegrees >= 30
      );
    };

    for (let first = 0; first < candidates.length - 2; first += 1) {
      for (
        let second = first + 1;
        second < candidates.length - 1;
        second += 1
      ) {
        if (!sufficientlyDifferent(candidates[first]!, candidates[second]!)) {
          continue;
        }
        for (
          let third = second + 1;
          third < candidates.length;
          third += 1
        ) {
          if (
            sufficientlyDifferent(candidates[first]!, candidates[third]!) &&
            sufficientlyDifferent(candidates[second]!, candidates[third]!)
          ) {
            return [
              candidates[first]!,
              candidates[second]!,
              candidates[third]!,
            ];
          }
        }
      }
    }
    return candidates.slice(0, Math.min(candidates.length, 2));
  }

  private publishReconstruction(): void {
    if (!this.reconstruction) {
      return;
    }
    this.reconstructionArchive?.updateRun(this.reconstruction);
    this.broadcast({
      kind: "reconstruction.record",
      run: structuredClone(this.reconstruction),
    });
  }

  private limitText(value: string): string {
    return value.length <= MAX_CODEX_TEXT
      ? value
      : value.slice(value.length - MAX_CODEX_TEXT);
  }

  private conciseProcessError(value: string): string {
    const lines = value
      .replaceAll("\r", "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of [...lines].reverse()) {
      try {
        const parsed = JSON.parse(line) as {
          message?: unknown;
          error?: {
            message?: unknown;
          };
        };
        const message = parsed.error?.message ?? parsed.message;
        if (typeof message === "string" && message.trim()) {
          return this.limitText(message.trim());
        }
      } catch {
        // Continue to the plain-text fallback.
      }
    }
    const meaningful = lines.filter(
      (line) =>
        !line.includes(" WARN ") &&
        !/^Updating files:/.test(line),
    );
    return this.limitText(
      meaningful.at(-1) ??
        lines.at(-1) ??
        "Codex exited without an error message.",
    );
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    body: unknown,
  ): void {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    response.end(JSON.stringify(body));
  }
}
