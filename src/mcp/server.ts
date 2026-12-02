import { regionElements, regionMembershipCounts, regionMaskCount, regionVolumeExclusions } from "../geometry/regionMembership";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import type {
  CameraCapture,
  CoordinateConvention,
  DroneState,
  DroneSnapshot,
  FitEvaluationResult,
  ObjectRepresentation,
  PlanarSurfaceBoundary,
  MeshState,
  ObjectPickResult,
  PointGeometryAsset,
  PointRegionState,
  SceneObjectClass,
  SceneObjectState,
  ShapeParameters,
  ShapeState,
  SpatialVolume,
  SurfaceDomain,
  SurfaceParameters,
  SurfaceState,
  UserViewpoint,
  Vec2,
  Vec3,
} from "../core/types";
import { deriveObjectGeometryVolumes, meshGeometryVolume } from "../geometry/bounds";
import { axesFromQuaternion } from "../geometry/spatialVolume";
import type {
  BrowserCommand,
  CompactSharedSceneState,
  McpToolTraceEntry,
  PotentialSurfaceExtractionResult,
  RegistrationAgreement,
  RegistrationCaptureRole,
  RegistrationCaptureSet,
  RelationshipReviewKind,
  SharedMeshSummary,
  SharedSceneState,
} from "../bridge/protocol";
import { assertExternalTool, assertExternalToolInput } from "./ExternalPolicy";
import { BrowserBridge } from "./BrowserBridge";
import { CADGROUND_SKILL_DESCRIPTION, CADGROUND_SKILL_TOOL, CADGROUND_SKILL_URI, cadgroundInstructions, readCadgroundSkill } from "./cadgroundSkill";
import {
  MCP_MESH_FACE_LIMIT,
  MCP_MESH_VERTEX_LIMIT,
  meshFacesSchema,
  meshVerticesSchema,
} from "./meshPayload";
import {
  runFixedTopology,
  runBsplineSurface,
  runMinimumObb,
  type FixedTopologySpecification,
  type ReconstructionWorkerResult,
} from "../reconstruction/runPointCloudReconstruction";
import { DEFAULT_WORKSPACE_ID, normalizeWorkspaceId } from "../workspaces";
import { chatQuestionInput } from "../codex/ChatQuestions";
import {
  decodePointRegionMask,
  pointIdsFromRegionMask,
  pointRegionMaskByteLength,
} from "../geometry/pointRegionMask";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const initialWorkspaceId = normalizeWorkspaceId(
  process.env.CADGROUND_WORKSPACE_ID ?? DEFAULT_WORKSPACE_ID,
);
const mcpArtifactRootFor = (workspaceId: string): string => {
  if (process.env.CADGROUND_LOCAL_MODE === "1") {
    if (!process.env.CADGROUND_WORKSPACE_ROOT) throw new Error("Local MCP requires CADGROUND_WORKSPACE_ROOT.");
    return resolve(process.env.CADGROUND_WORKSPACE_ROOT, normalizeWorkspaceId(workspaceId), "artifacts", "mcp");
  }
  return workspaceId === DEFAULT_WORKSPACE_ID
    ? resolve(projectRoot, "artifacts", "mcp")
    : resolve(projectRoot, "artifacts", "mcp", "workspaces", workspaceId);
};
const captureRootFor = (workspaceId: string): string =>
  resolve(mcpArtifactRootFor(workspaceId), "captures");
const tracePathFor = (workspaceId: string): string =>
  resolve(mcpArtifactRootFor(workspaceId), "tool-calls.jsonl");
const externalMcp = process.env.CADGROUND_EXTERNAL_MCP === "1";
const externalScopes = (process.env.CADGROUND_EXTERNAL_MCP_SCOPES ?? "").split(" ");
const traceSessionId = randomUUID();
const traceRunId = process.env.CADGROUND_RUN_ID?.trim() || undefined;
const traceStageId = process.env.CADGROUND_STAGE_ID?.trim() || undefined;
const POISSON_COMMAND_TIMEOUT_MS = 11 * 60 * 1_000;
const POTENTIAL_SURFACE_TIMEOUT_MS = 11 * 60 * 1_000;
const FIT_COMMAND_TIMEOUT_MS = 2 * 60 * 1_000;
const MODEL_IMPORT_TIMEOUT_MS = 2 * 60 * 1_000;
const bridge = new BrowserBridge(
  "127.0.0.1",
  Number(process.env.CADGROUND_HUB_PORT ?? 5_174),
  initialWorkspaceId,
);
const coordinates: CoordinateConvention = {
  units: "meters",
  handedness: "right",
  upAxis: "Z",
};

const cadgroundSkill = await readCadgroundSkill();
const mcp = new McpServer({
  name: "cadground",
  version: "0.3.0",
}, {
  instructions: cadgroundInstructions(cadgroundSkill, "Use the CADground tools bound to this workspace and scene. Apply the skill's guidance relevant to the user's request; reading the skill does not require performing a reconstruction."),
});

mcp.registerTool(CADGROUND_SKILL_TOOL, {
  description: CADGROUND_SKILL_DESCRIPTION,
  inputSchema: {},
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async () => ({ content: [{ type: "text", text: cadgroundSkill }] }));

mcp.registerResource("cadground_skill", CADGROUND_SKILL_URI, {
  description: CADGROUND_SKILL_DESCRIPTION, mimeType: "text/markdown",
}, async () => ({ contents: [{ uri: CADGROUND_SKILL_URI, mimeType: "text/markdown", text: cadgroundSkill }] }));

const finiteNumber = z.number().finite();
const positiveNumber = finiteNumber.positive();
const reconstructionPointSourceSchema = z.enum([
  "region",
  "potential-object-surface",
]).describe(
  "Defaults to potential-object-surface for object_id without region_id, otherwise region. potential-object-surface uses the object's stored extraction IDs; region uses points inside the selected inspect region, or the whole scene when no IDs are supplied.",
);
type ReconstructionPointSource = z.infer<
  typeof reconstructionPointSourceSchema
>;
const droneIdSchema = z
  .string()
  .trim()
  .min(1)
  .describe("Stable drone ID from get_scene_state");
const stableObjectIdSchema = z
  .string()
  .trim()
  .min(1)
  .describe("Stable scene-object or CAD-component ID");
const pictureIdSchema = z
  .string()
  .trim()
  .min(1)
  .describe(
    "Stable picture ID returned by take_picture or take_orthographic_picture",
  );
const objectDescriptionSchema = z.string().trim().min(1).max(2_000);
const colorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/)
  .describe("Hexadecimal #RRGGBB display color");
const vec3Schema = z
  .array(finiteNumber)
  .length(3)
  .describe("[x, y, z] in scene meters");
const rotationSchema = z
  .array(finiteNumber)
  .length(3)
  .describe(
    "[x, y, z] Euler angles in degrees, XYZ order, active local-to-world rotation",
  );
const vec2Schema = z.array(finiteNumber).length(2);
const planarLoopSchema = z
  .array(vec2Schema)
  .min(3)
  .max(2_000)
  .describe(
    "Ordered [u, v] vertices in the plane's local meter coordinates; closure is implicit",
  );
const positiveVec3Schema = z
  .array(positiveNumber)
  .length(3)
  .describe("[width, depth, height] in meters");
const obbVolumeSchema = z
  .object({
    kind: z.literal("obb"),
    center: vec3Schema,
    axes: z
      .array(z.array(finiteNumber).length(3))
      .length(3)
      .optional()
      .describe(
        "Right-handed orthonormal local +X/+Y/+Z axes expressed as dimensionless world-space direction vectors",
      ),
    quaternion: z
      .array(finiteNumber)
      .length(4)
      .optional()
      .describe(
        "Normalized as needed; [x,y,z,w], active local-to-world rotation",
      ),
    half_extents: positiveVec3Schema.describe(
      "[half-width, half-depth, half-height] in meters along the local axes; full dimensions are twice these values",
    ),
  })
  .refine(
    ({ axes, quaternion }) =>
      (axes === undefined) !== (quaternion === undefined),
    {
      message: "Provide exactly one of axes or quaternion for an OBB.",
    },
  );
const spatialVolumeSchema = obbVolumeSchema;
const objectClassSchema = z.enum([
  "structure",
  "opening",
  "fixture",
  "manufactured",
  "freeform",
  "context",
  "noise",
  "unresolved",
]);
const objectRepresentationSchema = z.enum([
  "analytic",
  "composed",
  "source-topology",
  "regional-poisson",
  "exclude",
  "unresolved",
]);
const objectStatusSchema = z.enum([
  "planned",
  "in-progress",
  "modeled",
  "validated",
  "excluded",
  "unresolved",
]);
const objectEvidenceSchema = z.enum([
  "observed",
  "partially-observed",
  "inferred-continuation",
  "external-design",
]);
const objectSurfacePolicySchema = z.enum([
  "watertight",
  "continuous",
  "open",
  "not-applicable",
]);
const importedModelUnitSchema = z.enum([
  "meters",
  "millimeters",
  "centimeters",
  "inches",
  "feet",
]);
const poissonDetailSchema = z
  .enum(["draft", "standard", "high"])
  .optional()
  .describe("Resolution preset; standard is the default");
const poissonTrimStrengthSchema = finiteNumber
  .min(0)
  .max(1)
  .optional()
  .describe("0 keeps more closure; 1 removes unsupported faces aggressively");
const poissonBoundaryModeSchema = z
  .enum(["trim", "close"])
  .optional()
  .describe(
    "trim for scanned/open patches; close only for a known closed object",
  );
const poissonBoundaryPaddingSchema = finiteNumber
  .nonnegative()
  .optional()
  .describe("Extra world-space padding around source-point bounds in meters");
const createSceneObjectSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(160),
  class: objectClassSchema,
  object_description: objectDescriptionSchema.optional(),
  discovery_picture_ids: z.array(pictureIdSchema).optional(),
  source_region_ids: z.array(stableObjectIdSchema).max(100).optional(),
  component_ids: z.array(stableObjectIdSchema).max(100).optional(),
});
const toVec3 = (values: number[]): Vec3 => [values[0]!, values[1]!, values[2]!];
const toVec2 = (values: number[]): Vec2 => [values[0]!, values[1]!];
const toSpatialVolume = (
  input: z.infer<typeof spatialVolumeSchema>,
): SpatialVolume => {
  return {
    kind: "obb",
    center: toVec3(input.center),
    axes: input.axes
      ? (input.axes.map(toVec3) as [Vec3, Vec3, Vec3])
      : axesFromQuaternion(
          input.quaternion as [number, number, number, number],
        ),
    halfExtents: toVec3(input.half_extents),
  };
};

const exactPointPick = async (
  pictureId: string,
  pixel: Vec2,
): Promise<ObjectPickResult> => {
  return (await exactPointPicks(pictureId, [pixel]))[0]!;
};

const pointPicks = async (
  pictureId: string,
  pixels: Vec2[],
  searchRadius?: number,
): Promise<ObjectPickResult[]> => {
  const values = (await bridge.call({
    type: "picture.pickMany",
    args: { pictureId, pixels, searchRadius },
  })) as unknown[];
  if (!Array.isArray(values) || values.length !== pixels.length) {
    throw new Error("The browser returned an incomplete point-pick batch.");
  }
  return values.map((picked) => {
    if (
      !picked ||
      typeof picked !== "object" ||
      (picked as { kind?: unknown }).kind !== "point-cloud" ||
      !Number.isInteger((picked as { pointId?: unknown }).pointId) ||
      !Array.isArray((picked as { worldPoint?: unknown }).worldPoint)
    ) {
      throw new Error(
        "No exact cloud point was found. Use a picture with the point layer visible and choose pixels on that layer.",
      );
    }
    return picked as ObjectPickResult;
  });
};

const exactPointPicks = async (
  pictureId: string,
  pixels: Vec2[],
): Promise<ObjectPickResult[]> => {
  return pointPicks(pictureId, pixels);
};

const vectorDifference = (left: Vec3, right: Vec3): Vec3 => [
  left[0] - right[0],
  left[1] - right[1],
  left[2] - right[2],
];

const vectorLength = (value: Vec3): number => Math.hypot(...value);

const angleBetween = (left: Vec3, right: Vec3): number => {
  const divisor = vectorLength(left) * vectorLength(right);
  if (divisor <= 1e-15) {
    throw new Error("Cannot measure an angle through coincident points.");
  }
  const cosine = Math.min(
    1,
    Math.max(
      -1,
      (left[0] * right[0] + left[1] * right[1] + left[2] * right[2]) / divisor,
    ),
  );
  return (Math.acos(cosine) * 180) / Math.PI;
};

type SceneObjectInput = z.infer<typeof createSceneObjectSchema>;

const sceneObjectFromInput = (item: SceneObjectInput): SceneObjectState => ({
  id: item.id,
  name: item.name,
  class: item.class as SceneObjectClass,
  objectDescription: item.object_description,
  discoveryPictureIds: item.discovery_picture_ids,
  sourceRegionIds: item.source_region_ids,
  surfaceExtraction: item.source_region_ids?.length || item.component_ids?.length ? undefined : {
    status: "queued",
    pictures: [],
    pointIds: [],
  },
  visibility: "partial",
  evidence: "observed",
  confidence: 1,
  representation: item.class === "noise" ? "exclude" : "unresolved",
  surfacePolicy: "not-applicable",
  validationRule:
    "Validate reconstructed geometry against the source point cloud from multiple views.",
  relationships: [],
  status: "planned",
  componentIds: item.component_ids ?? [],
  color: "#1689a2",
  visible: true,
});

const jsonResult = (value: unknown): CallToolResult => {
  const normalized = value ?? null;
  const structuredContent =
    typeof normalized === "object" &&
    normalized !== null &&
    !Array.isArray(normalized)
      ? (normalized as Record<string, unknown>)
      : { result: normalized };

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(normalized, null, 2),
      },
    ],
    structuredContent,
  };
};

const errorResult = (error: unknown): CallToolResult => ({
  content: [
    {
      type: "text",
      text:
        error instanceof Error ? error.message : "CADground command failed.",
    },
  ],
  isError: true,
});

const safely = async (
  operation: () => Promise<CallToolResult>,
): Promise<CallToolResult> => {
  try {
    return await operation();
  } catch (error) {
    return errorResult(error);
  }
};

if (!externalMcp) {
  mcp.registerTool("ask_question", {
    description: "Ask the user a clarification in CADground's chat as a persistent, non-blocking question card. Returns immediately without an answer so you can continue independent work. The user's reply will arrive in the same conversation. Use the exact conversation_id supplied in the chat instructions. Do not invent an answer or use this for permission approvals.",
    inputSchema: { conversation_id: z.string().min(1).max(200), ...chatQuestionInput.shape },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, input => safely(async () => jsonResult(await bridge.call({ type: "chat.askQuestion", args: {
    conversationId: input.conversation_id, question: input.question, options: input.options,
  } }))));
}

let traceWriteQueue = Promise.resolve();

const persistTrace = async (
  workspaceId: string,
  entry: McpToolTraceEntry,
): Promise<void> => {
  const tracePath = tracePathFor(workspaceId);
  const line = `${JSON.stringify({
    sessionId: traceSessionId,
    ...entry,
  })}\n`;
  traceWriteQueue = traceWriteQueue
    .then(async () => {
      await mkdir(dirname(tracePath), { recursive: true });
      await appendFile(tracePath, line, "utf8");
    })
    .catch((error) => {
      console.error("[CADground MCP] could not persist tool trace:", error);
    });
  await traceWriteQueue;
};

const publishTrace = async (
  workspaceId: string,
  entry: McpToolTraceEntry,
): Promise<void> => {
  if (externalMcp) return;
  await persistTrace(workspaceId, entry);
  if (!bridge.browserConnected) {
    return;
  }
  try {
    await bridge.callInWorkspace(
      workspaceId,
      {
        type: "trace.record",
        args: { entry },
      },
      3_000,
    );
  } catch (error) {
    console.error(
      "[CADground MCP] could not publish tool trace to the browser:",
      error,
    );
  }
};

const resultError = (result: CallToolResult): string | undefined => {
  if (!result.isError) {
    return undefined;
  }
  const text = result.content.find((item) => item.type === "text");
  return text?.type === "text" ? text.text : "CADground tool call failed.";
};

const resultForTrace = (result: CallToolResult): unknown => {
  const structured = result.structuredContent;
  if (
    !structured ||
    typeof structured !== "object" ||
    !("geometry" in structured)
  ) {
    return structured ?? null;
  }
  const geometry = structured.geometry;
  if (
    !geometry ||
    typeof geometry !== "object" ||
    !("sample" in geometry) ||
    !Array.isArray(geometry.sample)
  ) {
    return structured;
  }
  const { sample, ...geometrySummary } = geometry as Record<string, unknown> & {
    sample: unknown[];
  };
  const availableSampleCount =
    typeof geometrySummary.sampleCount === "number"
      ? geometrySummary.sampleCount
      : sample.length;
  return {
    ...structured,
    geometry: {
      ...geometrySummary,
      sampleCount: availableSampleCount,
      returnedSampleCount: sample.length,
    },
  };
};

const traceToolCall = async (
  tool: string,
  args: Record<string, unknown>,
  operation: () => Promise<CallToolResult>,
): Promise<CallToolResult> => {
  if (externalMcp) { assertExternalTool(tool, externalScopes); assertExternalToolInput(tool, args); }
  const id = randomUUID();
  const workspaceId = bridge.workspaceId;
  const startedAt = performance.now();
  const started: McpToolTraceEntry = {
    id,
    tool,
    phase: "started",
    timestamp: new Date().toISOString(),
    workspaceId,
    runId: traceRunId,
    stageId: traceStageId,
    arguments: structuredClone(args),
  };
  console.error(`[CADground MCP] → ${tool} ${JSON.stringify(args)}`);
  await publishTrace(workspaceId, started);

  try {
    const result = await operation();
    const durationMs = Math.round(performance.now() - startedAt);
    const error = resultError(result);
    const finished: McpToolTraceEntry = {
      id,
      tool,
      phase: error ? "failed" : "completed",
      timestamp: new Date().toISOString(),
      workspaceId,
      runId: traceRunId,
      stageId: traceStageId,
      arguments: structuredClone(args),
      result: error ? undefined : structuredClone(resultForTrace(result)),
      durationMs,
      error,
    };
    console.error(
      `[CADground MCP] ← ${tool} ${error ? "error" : "ok"} (${durationMs} ms)`,
    );
    await publishTrace(workspaceId, finished);
    return result;
  } catch (error) {
    const durationMs = Math.round(performance.now() - startedAt);
    const message =
      error instanceof Error ? error.message : "CADground tool call failed.";
    console.error(`[CADground MCP] ← ${tool} error (${durationMs} ms)`);
    await publishTrace(workspaceId, {
      id,
      tool,
      phase: "failed",
      timestamp: new Date().toISOString(),
      workspaceId,
      runId: traceRunId,
      stageId: traceStageId,
      arguments: structuredClone(args),
      durationMs,
      error: message,
    });
    throw error;
  }
};

type SceneReadState = SharedSceneState | CompactSharedSceneState;

const expectScene = (value: unknown): SceneReadState => {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as { shapes?: unknown }).shapes)
  ) {
    throw new Error("The browser returned an invalid scene state.");
  }
  return value as SceneReadState;
};

const readScene = async (): Promise<CompactSharedSceneState> =>
  expectScene(
    await bridge.call({
      type: "scene.get",
      args: { meshTopology: "summary" },
    }),
  ) as CompactSharedSceneState;

const expectUserViewpoint = (value: unknown): UserViewpoint => {
  const viewpoint = value as UserViewpoint;
  if (
    !viewpoint ||
    (viewpoint.viewportMode !== "overview" &&
      viewpoint.viewportMode !== "drone") ||
    !viewpoint.camera ||
    !viewpoint.projection ||
    viewpoint.projection.kind !== "perspective" ||
    !viewpoint.visibility ||
    !Number.isInteger(viewpoint.modelRevision)
  ) {
    throw new Error("The browser returned an invalid user viewpoint.");
  }
  return viewpoint;
};

const userViewpointForAgent = (
  viewpoint: UserViewpoint,
): Record<string, unknown> => ({
  workspaceId: bridge.workspaceId,
  coordinates,
  viewportMode: viewpoint.viewportMode,
  renderer: viewpoint.renderer ?? "user",
  source: viewpoint.source ?? "live",
  capturedAt: viewpoint.capturedAt,
  focus: viewpoint.focus,
  camera: viewpoint.camera,
  projection: viewpoint.projection,
  visibility: viewpoint.visibility,
  modelRevision: viewpoint.modelRevision,
});

const cameraPoseResult = async (
  command: BrowserCommand,
): Promise<CallToolResult> =>
  jsonResult({
    camera: (await bridge.call(command)) as DroneSnapshot,
    coordinates,
  });

const findShape = (scene: SceneReadState, id: string): ShapeState => {
  const shape = scene.shapes.find((candidate) => candidate.id === id);
  if (!shape) {
    throw new Error(`Unknown shape: ${id}`);
  }
  return shape;
};

const findSurface = (scene: SceneReadState, id: string): SurfaceState => {
  const surface = (scene.surfaces ?? []).find(
    (candidate) => candidate.id === id,
  );
  if (!surface) {
    throw new Error(`Unknown surface: ${id}`);
  }
  return surface;
};

const meshVolume = (
  mesh: MeshState | SharedMeshSummary,
): SpatialVolume => {
  if ("volume" in mesh) {
    return structuredClone(mesh.volume);
  }
  const result = meshGeometryVolume(mesh);
  if (!result) {
    throw new Error(`Mesh ${mesh.id} has no measurable OBB.`);
  }
  return result.volume;
};

const meshSummaryForAgent = (mesh: MeshState | SharedMeshSummary): unknown => ({
  id: mesh.id,
  name: mesh.name,
  color: mesh.color,
  visible: mesh.visible,
  reference: mesh.reference === true,
  ifc: mesh.ifc,
  reconstruction: mesh.reconstruction,
  vertexCount: "vertexCount" in mesh ? mesh.vertexCount : mesh.vertices.length,
  faceCount: "faceCount" in mesh ? mesh.faceCount : mesh.faces.length,
  volume: meshVolume(mesh),
  topologyOmitted: true,
  topologyKey: mesh.topologyKey,
  geometryAsset: mesh.geometryAsset,
});

const meshMutationResultForAgent = (value: unknown): unknown => {
  if (
    value &&
    typeof value === "object" &&
    Array.isArray((value as { vertices?: unknown }).vertices) &&
    Array.isArray((value as { faces?: unknown }).faces)
  ) {
    return meshSummaryForAgent(value as MeshState);
  }
  return value;
};

const sceneForAgent = (scene: SceneReadState): unknown => {
  const componentOwners = new Map<string, string>();
  for (const object of scene.objects) {
    for (const componentId of object.componentIds) {
      componentOwners.set(componentId, object.id);
    }
  }
  const components = [
    ...scene.shapes.map((shape) => ({
      id: shape.id,
      name: shape.name,
      kind: `shape.${shape.kind}`,
      visible: shape.visible,
      objectId: componentOwners.get(shape.id),
    })),
    ...scene.surfaces.map((surface) => ({
      id: surface.id,
      name: surface.name,
      kind: `surface.${surface.kind}`,
      visible: surface.visible,
      objectId: componentOwners.get(surface.id),
    })),
    ...scene.meshes.map((mesh) => ({
      id: mesh.id,
      name: mesh.name,
      kind: "mesh",
      topologyKey: mesh.topologyKey,
      geometryAsset: mesh.geometryAsset,
      visible: mesh.visible,
      ...(mesh.ifc && { ifc: { type: mesh.ifc.type, globalId: mesh.ifc.globalId, expressId: mesh.ifc.expressId } }),
      reference: mesh.reference === true,
      vertexCount:
        "vertexCount" in mesh ? mesh.vertexCount : mesh.vertices.length,
      faceCount: "faceCount" in mesh ? mesh.faceCount : mesh.faces.length,
      objectId: componentOwners.get(mesh.id),
    })),
  ];
  const statusCounts = Object.fromEntries(
    objectStatusSchema.options.map((status) => [
      status,
      scene.objects.filter((object) => object.status === status).length,
    ]),
  );

  return {
    workspaceId: bridge.workspaceId,
    coordinates: scene.coordinates,
    pointCloud: scene.pointCloud,
    camera: scene.camera,
    drones: scene.drones,
    selectedDroneId: scene.selectedDroneId,
    viewportMode: scene.viewportMode,
    modelRevision: scene.modelRevision,
    visibility: scene.visibility,
    selectedObjectId: scene.selectedObjectId,
    regions: scene.regions.map((region) => {
      const membership = region.membership;
      if (!membership || membership.kind === "volume") {
        return {
          ...region,
          membership: { kind: "volume" as const },
        };
      }
      return {
        ...region,
        counts: regionMembershipCounts(membership),
        membership: {
          kind: membership.kind,
          items: regionElements(membership).map(item => {
            if (item.kind === "components") {
              return item;
            }
            const { data, ...summary } = item;
            return { ...summary, persistedByteLength: Math.ceil(regionMaskCount(item) / 8) };
          }),
        },
      };
    }),
    objectWorkflow: {
      totalCount: scene.objects.length,
      rootObjectIds: scene.objects
        .filter((object) => !object.parentObjectId)
        .map((object) => object.id),
      statusCounts,
    },
    components,
    fitEvaluation: scene.fitEvaluation
      ? {
          evaluatedAt: scene.fitEvaluation.evaluatedAt,
          modelRevision: scene.fitEvaluation.modelRevision,
          accepted: scene.fitEvaluation.accepted,
          tolerance: scene.fitEvaluation.tolerance,
          cloudToCad: scene.fitEvaluation.cloudToCad,
          cadToCloud: scene.fitEvaluation.cadToCloud,
          focus: scene.fitEvaluation.focus,
          reasons: scene.fitEvaluation.reasons,
          warnings: scene.fitEvaluation.warnings,
        }
      : undefined,
  };
};

type SceneObjectForAgent = SceneObjectState & {
  geometryVolume: SpatialVolume | null;
};

const objectForAgent = (
  object: SceneObjectState,
  geometryVolumes: Map<string, SpatialVolume | undefined>,
): SceneObjectForAgent => ({
  ...object,
  geometryVolume: structuredClone(geometryVolumes.get(object.id)) ?? null,
});

// Mutations acknowledge the object without echoing extraction masks or evidence.
// get_object remains the explicit read for those potentially large records.
const objectMutationResultForAgent = (object: SceneObjectState) => ({
  id: object.id,
  name: object.name,
  class: object.class,
  status: object.status,
  representation: object.representation,
  color: object.color,
  visible: object.visible,
  parentObjectId: object.parentObjectId,
  importedModel: object.importedModel,
  componentCount: object.componentIds.length,
  sourceRegionIds: object.sourceRegionIds ?? [],
  childObjectCount: object.childObjectIds?.length ?? 0,
  surfaceExtractionStatus: object.surfaceExtraction?.status,
  surfacePointCount: object.surfaceExtraction?.pointIds.length ?? 0,
  surfaceExtractionError: object.surfaceExtraction?.error,
});

const componentAppearanceForAgent = (
  component: ShapeState | SurfaceState | MeshState,
) => ({
  id: component.id,
  name: component.name,
  color: component.color,
  visible: component.visible,
});

const requireObjectCadScope = async (
  objectId: string,
  allowedRepresentations: ObjectRepresentation[],
  regionId?: string,
  targetRepresentation?: ObjectRepresentation,
): Promise<{
  scene: CompactSharedSceneState;
  object: SceneObjectState;
}> => {
  let scene = await readScene();
  let object = scene.objects.find((candidate) => candidate.id === objectId);
  if (!object) {
    throw new Error(`Unknown scene object: ${objectId}`);
  }
  if (!allowedRepresentations.includes(object.representation)) {
    if (!targetRepresentation || object.status !== "planned") {
      throw new Error(
        `${objectId} is assigned ${object.representation}; use that reconstruction method.`,
      );
    }
    await bridge.call({
      type: "object.update",
      args: {
        id: objectId,
        patch: { representation: targetRepresentation },
      },
    });
    scene = await readScene();
    object = scene.objects.find((candidate) => candidate.id === objectId);
    if (!object || !allowedRepresentations.includes(object.representation)) {
      throw new Error(
        `CADground could not assign ${targetRepresentation} to ${objectId}.`,
      );
    }
  }
  if (object.status === "excluded" || object.status === "unresolved") {
    throw new Error(
      `${objectId} cannot receive CAD while its state is ${object.status}.`,
    );
  }
  if (regionId && object.regionId !== regionId) {
    throw new Error(
      `${objectId} owns region ${object.regionId ?? "none"}, not ${regionId}.`,
    );
  }
  return { scene, object };
};

const attachComponentsToObject = async (
  object: SceneObjectState,
  componentIds: string[],
): Promise<void> => {
  const scene = await readScene();
  const current = scene.objects.find((candidate) => candidate.id === object.id);
  if (!current) {
    throw new Error(`Unknown scene object: ${object.id}`);
  }
  await bridge.call({
    type: "object.update",
    args: {
      id: object.id,
      patch: {
        componentIds: [...new Set([...current.componentIds, ...componentIds])],
        status: "modeled",
      },
    },
  });
};

const attachComponentToObject = async (
  object: SceneObjectState,
  componentId: string,
): Promise<void> => attachComponentsToObject(object, [componentId]);

const objectOwnedResult = (value: unknown, objectId: string): unknown => {
  const normalized = meshMutationResultForAgent(value);
  if (
    normalized &&
    typeof normalized === "object" &&
    !Array.isArray(normalized)
  ) {
    return {
      ...(normalized as Record<string, unknown>),
      objectId,
    };
  }
  return {
    objectId,
    result: normalized,
  };
};

interface PointCloudReconstructionInput {
  scene: CompactSharedSceneState;
  asset: PointGeometryAsset;
  object?: SceneObjectState;
  regionId?: string;
  name?: string;
  volume?: SpatialVolume;
  exclusions: SpatialVolume[];
  pointSource: ReconstructionPointSource;
  pointIds?: number[];
  workerPointIds?: number[];
  regionMembership?: PointRegionState["membership"];
  exclusionSignature: string;
}

interface PointCloudReconstructionRequest {
  objectId?: string;
  regionId?: string;
  name?: string;
  allowedRepresentations: ObjectRepresentation[];
  targetRepresentation?: ObjectRepresentation;
  pointSource?: ReconstructionPointSource;
}

const pointCloudReconstructionInput = async (
  request: PointCloudReconstructionRequest,
): Promise<PointCloudReconstructionInput> => {
  if (request.regionId && !request.objectId) {
    throw new Error(
      "A region_id used for reconstruction requires object_id.",
    );
  }
  const scope =
    request.objectId
      ? await requireObjectCadScope(
          request.objectId,
          request.allowedRepresentations,
          request.regionId,
          request.targetRepresentation,
        )
      : undefined;
  const pointSource =
    request.pointSource ??
    (scope && !request.regionId ? "potential-object-surface" : "region");
  if (!scope && pointSource !== "region") {
    throw new Error(
      "potential-object-surface requires object_id.",
    );
  }
  if (scope && !request.regionId && pointSource !== "potential-object-surface") {
    throw new Error(
      "Object reconstruction without region_id requires point_source=potential-object-surface.",
    );
  }
  const surfaceExtraction = scope?.object.surfaceExtraction;
  let pointIds: number[] | undefined;
  if (pointSource === "potential-object-surface") {
    if (
      surfaceExtraction?.status !== "ready" ||
      surfaceExtraction.pointIds.length < 4
    ) {
      throw new Error(
        `${scope!.object.id} has no usable potential object-surface point set. Continue measurement without waiting and use an isolated region or exact point anchors.`,
      );
    }
    pointIds = [...surfaceExtraction.pointIds];
  }
  const scene = scope?.scene ?? (await readScene());
  const region = request.regionId
    ? scene.regions.find(({ id }) => id === request.regionId)
    : undefined;
  if (request.regionId && !region) {
    throw new Error(`Unknown point region: ${request.regionId}`);
  }
  if (region?.mode === "exclude") {
    throw new Error("Reconstruct an inspect region, not a noise exclusion.");
  }
  if (
    pointSource === "region" &&
    region?.membership?.kind === "point-mask"
  ) {
    const membership = region.membership;
    const mask = decodePointRegionMask(
      membership.data,
      membership.pointCloudPointCount,
    );
    pointIds = pointIdsFromRegionMask(
      mask,
      membership.pointCloudPointCount,
    );
    if (pointIds.length < 4) {
      throw new Error(
        `${region.id} must contain at least four exact points for reconstruction.`,
      );
    }
  }
  const exclusions = regionVolumeExclusions(scene.regions).map(({ volume }) => structuredClone(volume));
  const asset = (await bridge.call(
    {
      type: "pointCloud.getAsset",
      args: {
        volume: region?.volume,
        regionId: region?.membership && region.membership.kind !== "volume" ? region.id : undefined,
        applyExclusions: true,
        exclusions,
        pointIds,
      },
    },
    FIT_COMMAND_TIMEOUT_MS,
  )) as PointGeometryAsset;
  if (
    !asset ||
    asset.kind !== "scene-points" ||
    !["complete-active-scene", "spatial-query"].includes(asset.scope) ||
    asset.coordinateSpace !== "scene" ||
    !asset.path ||
    !Number.isInteger(asset.pointCount) ||
    (asset.scope === "complete-active-scene"
      ? asset.pointCount !== scene.pointCloud.pointCount
      : asset.query?.sourcePointCount !== scene.pointCloud.pointCount)
  ) {
    throw new Error(
      "CADground did not return a full-source scene-coordinate point query.",
    );
  }
  return {
    scene,
    asset,
    object: scope?.object,
    regionId: request.regionId,
    name: request.name,
    volume: region?.volume,
    exclusions,
    pointSource,
    pointIds,
    workerPointIds:
      asset.scope === "complete-active-scene" ? (asset.selectedPointIds ?? pointIds) : undefined,
    regionMembership: region?.membership
      ? structuredClone(region.membership)
      : undefined,
    exclusionSignature: JSON.stringify(scene.regions.filter(region => region.mode === "exclude")),
  };
};

const requireReconstructionInputUnchanged = async (
  input: PointCloudReconstructionInput,
): Promise<void> => {
  const currentAsset = (await bridge.call(
    {
      type: "pointCloud.getAsset",
    },
    FIT_COMMAND_TIMEOUT_MS,
  )) as PointGeometryAsset;
  const expectedSourceAssetId =
    input.asset.scope === "spatial-query"
      ? input.asset.subsetOf
      : input.asset.id;
  if (currentAsset.id !== expectedSourceAssetId) {
    throw new Error(
      "The selected point cloud changed during reconstruction; no CAD mesh was added.",
    );
  }
  const scene = await readScene();
  if (input.object) {
    const currentObject = scene.objects.find(
      ({ id }) => id === input.object!.id,
    );
    if (
      !currentObject ||
      (input.regionId !== undefined &&
        currentObject.regionId !== input.regionId) ||
      currentObject.representation !== input.object.representation ||
      currentObject.assignedDroneId !== input.object.assignedDroneId ||
      currentObject.status === "excluded" ||
      currentObject.status === "unresolved"
    ) {
      throw new Error(
        "The target object changed during reconstruction; no CAD mesh was added.",
      );
    }
    if (
      input.pointSource === "potential-object-surface" &&
      (currentObject.surfaceExtraction?.status !== "ready" ||
        JSON.stringify(currentObject.surfaceExtraction.pointIds) !==
          JSON.stringify(input.pointIds))
    ) {
      throw new Error(
        "The target object's potential surface point set changed during reconstruction; no CAD mesh was added.",
      );
    }
  }
  if (input.regionId) {
    const region = scene.regions.find(({ id }) => id === input.regionId);
    if (
      !region ||
      JSON.stringify(region.volume) !== JSON.stringify(input.volume) ||
      JSON.stringify(region.membership) !==
        JSON.stringify(input.regionMembership)
    ) {
      throw new Error(
        "The selected point region changed during reconstruction; no CAD mesh was added.",
      );
    }
  }
  const exclusions = scene.regions
    .filter(({ mode }) => mode === "exclude")
    .map(({ volume }) => volume);
  if (JSON.stringify(exclusions) !== JSON.stringify(input.exclusions) || JSON.stringify(scene.regions.filter(region => region.mode === "exclude")) !== input.exclusionSignature) {
    throw new Error(
      "Point-cloud exclusions changed during reconstruction; no CAD mesh was added.",
    );
  }
};

const deleteCreatedMeshes = async (ids: string[]): Promise<void> => {
  const failures: unknown[] = [];
  for (const id of [...ids].reverse()) {
    try {
      await bridge.call({
        type: "mesh.delete",
        args: { id },
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "Reconstruction failed and CADground could not remove every partially created mesh.",
    );
  }
};

const addReconstructionMeshes = async (
  input: PointCloudReconstructionInput,
  result: ReconstructionWorkerResult,
  namePrefix: string,
): Promise<unknown> => {
  const created: MeshState[] = [];
  try {
    for (let index = 0; index < result.meshes.length; index += 1) {
      const mesh = result.meshes[index]!;
      const suffix = result.meshes.length === 1 ? "" : ` ${index + 1}`;
      const scopeName = input.regionId ?? input.scene.pointCloud.name;
      const name = (
        input.name
          ? `${input.name}${suffix}`
          : `${namePrefix}${suffix} · ${scopeName}`
      ).slice(0, 120);
      const eligiblePointCount = result.statistics.eligiblePointCount;
      const sourcePointCount = result.statistics.sourcePointCount;
      const scopeFraction =
        typeof eligiblePointCount === "number" &&
        typeof sourcePointCount === "number" &&
        sourcePointCount > 0
          ? eligiblePointCount / sourcePointCount
          : undefined;
      const value = (await bridge.call({
        type: "mesh.add",
        args: {
          name,
          vertices: mesh.vertices,
          faces: mesh.faces,
          reference: input.object === undefined,
          reconstruction: {
            method: result.method,
            scope: input.object ? "local" : "global",
            regionId: input.regionId,
            scopeFraction,
            sourcePointIds: input.pointIds,
            pictureIds: input.object?.discoveryPictureIds,
          },
        },
      })) as MeshState;
      if (typeof value?.id !== "string") {
        throw new Error("CADground did not return the reconstructed mesh ID.");
      }
      created.push(value);
    }
    if (input.object) {
      await attachComponentsToObject(
        input.object,
        created.map(({ id }) => id),
      );
    }
  } catch (error) {
    try {
      await deleteCreatedMeshes(created.map(({ id }) => id));
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Reconstruction mesh creation and cleanup both failed.",
      );
    }
    throw error;
  }

  return {
    method: result.method,
    scope: input.object ? "object-cad" : "scene-reference",
    objectId: input.object?.id,
    regionId: input.regionId,
    pointSource: input.pointSource,
    selectedSourcePointCount: input.pointIds?.length ?? input.asset.pointCount,
    sourcePointAsset: {
      id: input.asset.id,
      path: input.asset.path,
      pointCount: input.asset.pointCount,
    },
    meshes: created.map(meshMutationResultForAgent),
    fittingError: result.fittingError,
    initialFittingError: result.initialFittingError,
    statistics: result.statistics,
    warnings: result.warnings ?? [],
    obb: result.obb,
    artifacts: result.artifacts,
  };
};

const scanSurfaceResultForAgent = (
  value: unknown,
  objectId?: string,
): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      "CADground returned an invalid scan-surface reconstruction result.",
    );
  }
  const result = value as Record<string, unknown>;
  const mesh = result.mesh;
  if (
    !mesh ||
    typeof mesh !== "object" ||
    Array.isArray(mesh) ||
    typeof (mesh as { id?: unknown }).id !== "string"
  ) {
    throw new Error("CADground returned no reconstructed scan-surface mesh.");
  }
  const { mesh: _mesh, ...summary } = result;
  return {
    ...summary,
    method:
      typeof result.method === "string" ? result.method : "screened-poisson",
    ...(objectId ? { objectId } : {}),
    meshes: [mesh],
  };
};

const optionalSurfaceDomain = (
  uDomain?: number[],
  vDomain?: number[],
): SurfaceDomain | undefined => {
  if ((uDomain === undefined) !== (vDomain === undefined)) {
    throw new Error("Provide both u_domain and v_domain.");
  }
  return uDomain && vDomain
    ? {
        u: toVec2(uDomain),
        v: toVec2(vDomain),
      }
    : undefined;
};

const optionalPlanarBoundary = (
  outerLoop?: number[][],
  holeLoops?: number[][][],
): PlanarSurfaceBoundary | undefined => {
  if (outerLoop === undefined) {
    if (holeLoops !== undefined) {
      throw new Error("Provide outer_loop when providing hole_loops.");
    }
    return undefined;
  }
  return {
    outer: outerLoop.map(toVec2),
    holes: (holeLoops ?? []).map((loop) => loop.map(toVec2)),
  };
};

const rejectFields = (
  kind: ShapeState["kind"],
  values: Record<string, unknown>,
  fields: string[],
): void => {
  const invalid = fields.filter((field) => values[field] !== undefined);
  if (invalid.length > 0) {
    throw new Error(
      `${kind} does not use ${invalid.map((field) => `“${field}”`).join(", ")}.`,
    );
  }
};

mcp.registerTool(
  "list_workspaces",
  {
    title: "List CADground workspaces",
    description:
      "List URL-addressed CADground workspaces, their scene counts, active scenes, open browser counts, selected point clouds, and reconstruction status. Use this before selecting a workspace named by the user.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  () =>
    traceToolCall("list_workspaces", {}, () =>
      safely(async () => {
        const workspaces = await bridge.listWorkspaces();
        return jsonResult({
          currentWorkspaceId: bridge.workspaceId,
          workspaces: workspaces.map((workspace) => ({
            ...workspace,
            selected: workspace.id === bridge.workspaceId,
            browserConnected: workspace.browserCount > 0,
          })),
        });
      }),
    ),
);

mcp.registerTool(
  "get_current_workspace",
  {
    title: "Get current CADground workspace",
    description:
      "Report the workspace and active scene currently bound to this MCP session. Call this before scene work so commands cannot silently target the wrong workspace/scene pair.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  () =>
    traceToolCall("get_current_workspace", {}, () =>
      safely(async () => jsonResult(await bridge.getCurrentWorkspace())),
    ),
);

mcp.registerTool(
  "select_workspace",
  {
    title: "Select CADground workspace",
    description:
      "Bind this MCP session to one existing workspace. All later CADground tools route there automatically. A user-browser runtime needs an open editor page; a managed runtime starts its internal renderer when a scene command requires it.",
    inputSchema: {
      workspace_id: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .describe("Existing ID returned by list_workspaces"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ workspace_id }) =>
    traceToolCall("select_workspace", { workspace_id }, () =>
      safely(async () => {
        const requestedWorkspaceId = normalizeWorkspaceId(workspace_id);
        return jsonResult(await bridge.selectWorkspace(requestedWorkspaceId));
      }),
    ),
);

mcp.registerTool(
  "get_scene_state",
  {
    title: "Get shared scene state",
    description:
      "Inspect the selected point cloud, coordinate convention, current and spawned drone poses/scopes, regions, compact object progress, CAD component summaries, visibility, selection, and latest fit. Use list_objects and get_object for detailed workflow state and owned geometry.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  () =>
    traceToolCall("get_scene_state", {}, () =>
      safely(async () => {
        const scene = await readScene();
        return jsonResult(sceneForAgent(scene));
      }),
    ),
);

mcp.registerTool(
  "list_objects",
  {
    title: "List scene objects",
    inputSchema: {
      query: z.string().trim().max(160).optional(),
      class: objectClassSchema.optional(),
      representation: objectRepresentationSchema.optional(),
      status: objectStatusSchema.optional(),
      assigned_drone_id: droneIdSchema.optional(),
      component_id: stableObjectIdSchema.optional(),
      parent_object_id: z.string().trim().min(1).max(80).optional(),
      root_only: z.boolean().optional().default(false),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({
    query,
    class: objectClass,
    representation,
    status,
    assigned_drone_id,
    component_id,
    parent_object_id,
    root_only,
  }) =>
    traceToolCall(
      "list_objects",
      {
        query,
        class: objectClass,
        representation,
        status,
        assigned_drone_id,
        component_id,
        parent_object_id,
        root_only,
      },
      () =>
        safely(async () => {
          const scene = await readScene();
          const geometryVolumes = deriveObjectGeometryVolumes(scene);
          const normalizedQuery = query?.toLocaleLowerCase();
          const objects = scene.objects
            .map((object, index) => ({ object, index }))
            .filter(({ object }) => {
              if (objectClass && object.class !== objectClass) return false;
              if (representation && object.representation !== representation) return false;
              if (status && object.status !== status) return false;
              if (
                assigned_drone_id &&
                object.assignedDroneId !== assigned_drone_id
              ) {
                return false;
              }
              if (component_id && !object.componentIds.includes(component_id)) {
                return false;
              }
              if (
                parent_object_id &&
                object.parentObjectId !== parent_object_id
              ) {
                return false;
              }
              if (root_only && object.parentObjectId) return false;
              return (
                !normalizedQuery ||
                [
                  object.id,
                  object.name,
                  object.objectDescription ?? "",
                  object.notes ?? "",
                  object.validationRule,
                ].some((value) =>
                  value.toLocaleLowerCase().includes(normalizedQuery),
                )
              );
            })
            .map(({ object, index }) => ({
              index,
              id: object.id,
              name: object.name,
              objectDescription: object.objectDescription,
              discoveryPictureIds: object.discoveryPictureIds,
              surfaceExtractionStatus: object.surfaceExtraction?.status,
              surfacePointCount: object.surfaceExtraction?.pointIds.length,
              surfacePictureIds: object.surfaceExtraction?.pictures.map(
                ({ pictureId }) => pictureId,
              ),
              class: object.class,
              representation: object.representation,
              status: object.status,
              confidence: object.confidence,
              planningVolume: object.planningVolume,
              geometryVolume: geometryVolumes.get(object.id) ?? null,
              assignedDroneId: object.assignedDroneId,
              regionId: object.regionId,
              componentIds: object.componentIds,
              childObjectIds: object.childObjectIds,
              parentObjectId: object.parentObjectId,
              importedModel: object.importedModel,
            }));
          return jsonResult({
            totalCount: scene.objects.length,
            matchedCount: objects.length,
            objects,
          });
        }),
    ),
);

mcp.registerTool(
  "get_object",
  {
    title: "Get one scene object",
    description:
      "Read full object metadata, extraction point IDs and evidence, and owned components. Mesh topology is summarized. This explicit detail read can return large records; mutation tools return compact acknowledgments instead.",
    inputSchema: {
      id: z.string().trim().min(1).max(80),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ id }) =>
    traceToolCall("get_object", { id }, () =>
      safely(async () => {
        const scene = await readScene();
        const object = scene.objects.find((candidate) => candidate.id === id);
        if (!object) {
          throw new Error(`Unknown scene object: ${id}`);
        }
        const geometryVolumes = deriveObjectGeometryVolumes(scene);
        const components = object.componentIds.map((componentId) => {
          const shape = scene.shapes.find(({ id }) => id === componentId);
          if (shape) {
            return shape;
          }
          const surface = scene.surfaces.find(({ id }) => id === componentId);
          if (surface) {
            return surface;
          }
          const mesh = scene.meshes.find(({ id }) => id === componentId);
          return mesh ? meshSummaryForAgent(mesh) : { id: componentId };
        });
        const result = {
          ...objectForAgent(object, geometryVolumes),
          components,
        };
        return jsonResult(result);
      }),
    ),
);

mcp.registerTool(
  "create_object",
  {
    title: "Create scene object",
    description:
      "Create an object directly from source_region_ids and/or component_ids. Otherwise provide object_description and discovery_picture_ids to queue image extraction. Source ownership conflicts must be explicitly unassigned first.",
    inputSchema: createSceneObjectSchema.shape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  (object) =>
    traceToolCall("create_object", object, () =>
      safely(async () => {
        if (!object.source_region_ids?.length && !object.component_ids?.length &&
            (!object.object_description || !object.discovery_picture_ids?.length)) {
          throw new Error("Provide source_region_ids/component_ids, or object_description and discovery_picture_ids.");
        }
        const created = (await bridge.call({
          type: "object.create",
          args: {
            object: sceneObjectFromInput(object),
          },
        })) as SceneObjectState;
        return jsonResult(objectMutationResultForAgent(created));
      }),
    ),
);

mcp.registerTool(
  "update_object",
  {
    title: "Update one scene object",
    description:
      "Update object metadata or appearance. Returns the ID and updated fields only; use get_object for full state. Object color overrides owned component colors, and the outermost parent object's color takes precedence over descendants.",
    inputSchema: {
      id: z.string().trim().min(1).max(80),
      name: z.string().trim().min(1).max(160).optional(),
      class: objectClassSchema.optional(),
      visibility: z.enum(["clear", "partial", "occluded"]).optional(),
      evidence: objectEvidenceSchema.optional(),
      confidence: finiteNumber.min(0).max(1).optional(),
      representation: objectRepresentationSchema.optional(),
      surface_policy: objectSurfacePolicySchema.optional(),
      validation_rule: z.string().trim().min(1).max(500).optional(),
      relationships: z
        .array(z.string().trim().min(1).max(240))
        .max(30)
        .optional(),
      status: objectStatusSchema.optional(),
      component_ids: z.array(stableObjectIdSchema).max(100).optional(),
      source_region_ids: z.array(stableObjectIdSchema).max(100).optional(),
      inferred_component_ids: z.array(stableObjectIdSchema).max(100).optional(),
      assigned_drone_id: droneIdSchema.optional(),
      region_id: z.string().trim().min(1).optional(),
      inference_reason: z.string().trim().min(1).max(500).optional(),
      notes: z.string().trim().min(1).max(1_000).optional(),
      color: colorSchema.optional(),
      visible: z.boolean().optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  (input) =>
    traceToolCall("update_object", input, () =>
      safely(async () => {
        const {
          id,
          surface_policy,
          validation_rule,
          component_ids,
          source_region_ids,
          inferred_component_ids,
          assigned_drone_id,
          region_id,
          inference_reason,
          ...direct
        } = input;
        const patch = Object.fromEntries(
          Object.entries({
            ...direct,
            surfacePolicy: surface_policy,
            validationRule: validation_rule,
            componentIds: component_ids,
            sourceRegionIds: source_region_ids,
            inferredComponentIds: inferred_component_ids,
            assignedDroneId: assigned_drone_id,
            regionId: region_id,
            inferenceReason: inference_reason,
          }).filter(([, value]) => value !== undefined),
        ) as Partial<Omit<SceneObjectState, "id">>;
        if (Object.keys(patch).length === 0) {
          throw new Error("Provide at least one object field to update.");
        }
        const updated = (await bridge.call({
          type: "object.update",
          args: { id, patch },
        })) as SceneObjectState;
        return jsonResult({
          id: updated.id,
          ...Object.fromEntries(
            (Object.keys(patch) as Array<keyof SceneObjectState>).map(
              (key) => [key, updated[key]],
            ),
          ),
        });
      }),
    ),
);

mcp.registerTool(
  "delete_object",
  {
    title: "Delete one scene object",
    description:
      "Delete an object and its owned descendants and CAD. Returns the deleted ID without echoing the removed geometry or extraction data.",
    inputSchema: {
      id: z.string().trim().min(1).max(80),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ id }) =>
    traceToolCall("delete_object", { id }, () =>
      safely(async () => {
        await bridge.call({
          type: "object.delete",
          args: { id },
        });
        return jsonResult({ deleted: id });
      }),
    ),
);

mcp.registerTool(
  "set_visibility",
  {
    title: "Set scene layer visibility",
    description:
      "Show or hide the textured source mesh, point representation, CAD model, and residual heatmap across every open CADground page. Provide at least one field.",
    inputSchema: {
      source_mesh: z.boolean().optional(),
      point_cloud: z.boolean().optional(),
      cad: z.boolean().optional(),
      residual_heatmap: z.boolean().optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ source_mesh, point_cloud, cad, residual_heatmap }) =>
    traceToolCall(
      "set_visibility",
      { source_mesh, point_cloud, cad, residual_heatmap },
      () =>
        safely(async () => {
          if (
            source_mesh === undefined &&
            point_cloud === undefined &&
            cad === undefined &&
            residual_heatmap === undefined
          ) {
            throw new Error("Provide at least one visibility field.");
          }
          return jsonResult(
            await bridge.call({
              type: "visibility.set",
              args: {
                sourceMesh: source_mesh,
                pointCloud: point_cloud,
                cad,
                residualHeatmap: residual_heatmap,
              },
            }),
          );
        }),
    ),
);

mcp.registerTool(
  "evaluate_fit",
  {
    title: "Evaluate point-cloud to CAD fit",
    description:
      "Optionally compare source points and CAD geometry at a declared tolerance. Cloud-to-CAD uses hybrid exact distances to supported CAD geometry. CAD-to-cloud samples CAD surfaces and measures distance to source mesh triangles when available, otherwise nearest source points. distanceMethod reports which was used. Mesh support respects focus and exclusion volumes, including triangles crossing their boundaries. Distances are unsigned and are not occlusion-aware. Point density affects support for point-only sources. Omit drone_id for global comparison or supply a focused drone for a local OBB comparison. Results apply only to the evaluated scope and inputs. Acceptance measures distance coverage; assess completeness and inferred geometry separately using source evidence and visual review.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
      tolerance: positiveNumber
        .optional()
        .describe(
          "Declared engineering tolerance in scene meters; omitted uses the fixed 0.03 m default. Never increase it merely to obtain acceptance.",
        ),
      min_coverage: finiteNumber.min(0.95).max(1).optional().default(0.95),
      min_entity_coverage: finiteNumber.min(0.9).max(1).optional().default(0.9),
      cloud_sample_limit: z
        .number()
        .int()
        .min(100)
        .max(100_000)
        .optional()
        .default(30_000),
      cad_sample_limit: z
        .number()
        .int()
        .min(100)
        .max(100_000)
        .optional()
        .default(30_000),
      show_heatmap: z.boolean().optional().default(true),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({
    drone_id,
    tolerance,
    min_coverage,
    min_entity_coverage,
    cloud_sample_limit,
    cad_sample_limit,
    show_heatmap,
  }) =>
    traceToolCall(
      "evaluate_fit",
      {
        drone_id,
        tolerance,
        min_coverage,
        min_entity_coverage,
        cloud_sample_limit,
        cad_sample_limit,
        show_heatmap,
      },
      () =>
        safely(async () => {
          const result = (await bridge.call(
            {
              type: "fit.evaluate",
              args: {
                droneId: drone_id,
                tolerance,
                minCoverage: min_coverage,
                minEntityCoverage: min_entity_coverage,
                cloudSampleLimit: cloud_sample_limit,
                cadSampleLimit: cad_sample_limit,
                showHeatmap: show_heatmap,
              },
            },
            FIT_COMMAND_TIMEOUT_MS,
          )) as FitEvaluationResult;
          if (
            !result ||
            typeof result.accepted !== "boolean" ||
            !result.cloudToCad ||
            !result.cadToCloud ||
            result.modelRevision === undefined
          ) {
            throw new Error("The browser returned an invalid fit evaluation.");
          }
          return jsonResult(result);
        }),
    ),
);

mcp.registerTool(
  "spawn_drone",
  {
    title: "Spawn a drone",
    inputSchema: {
      name: z.string().trim().min(1).max(80).optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ name }) =>
    traceToolCall("spawn_drone", { name }, () =>
      safely(async () => {
        const drone = (await bridge.call({
          type: "drone.spawn",
          args: name ? { name } : undefined,
        })) as DroneState;
        return jsonResult(drone);
      }),
    ),
);

mcp.registerTool(
  "select_drone",
  {
    title: "Select a drone",
    description:
      "Select which drone the browser controls and previews. Targeted camera calls can still operate any drone independently.",
    inputSchema: {
      drone_id: droneIdSchema,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ drone_id }) =>
    traceToolCall("select_drone", { drone_id }, () =>
      safely(async () =>
        jsonResult(
          (await bridge.call({
            type: "drone.select",
            args: { id: drone_id },
          })) as DroneState,
        ),
      ),
    ),
);

mcp.registerTool(
  "delete_drone",
  {
    title: "Delete a drone",
    description:
      "Delete one drone. CADground rejects deletion of the final remaining drone.",
    inputSchema: {
      drone_id: droneIdSchema,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ drone_id }) =>
    traceToolCall("delete_drone", { drone_id }, () =>
      safely(async () =>
        jsonResult(
          (await bridge.call({
            type: "drone.delete",
            args: { id: drone_id },
          })) as DroneState,
        ),
      ),
    ),
);

mcp.registerTool(
  "set_focus",
  {
    title: "Set drone reconstruction focus",
    description:
      "Set a drone's local OBB scope and immediately reframe its camera around that volume, even if the focus is unchanged. This changes the camera pose as well as the inspection scope; it does not modify geometry. Use drone_id with evaluate_fit to evaluate that local scope.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
      region_id: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Stable inspect-mode point-region ID"),
      volume: spatialVolumeSchema
        .optional()
        .describe(
          "Inline OBB. Axes are right-handed local +X/+Y/+Z world vectors; quaternion is [x,y,z,w] active local-to-world.",
        ),
      object_ids: z
        .array(z.string().trim().min(1))
        .min(1)
        .max(500)
        .optional()
        .describe(
          "Optional stable scene-object IDs; omitted means every CAD component intersecting the focus volume",
        ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ drone_id, region_id, volume, object_ids }) =>
    traceToolCall(
      "set_focus",
      { drone_id, region_id, volume, object_ids },
      () =>
        safely(async () => {
          const inlineVolume = volume ? toSpatialVolume(volume) : undefined;
          const hasRegion = region_id !== undefined;
          if (hasRegion === (inlineVolume !== undefined)) {
            throw new Error(
              "Provide exactly one spatial source: region_id or inline volume.",
            );
          }
          return jsonResult(
            (await bridge.call({
              type: "focus.set",
              args: {
                droneId: drone_id,
                regionId: region_id,
                volume: inlineVolume,
                objectIds: object_ids,
              },
            })) as DroneState,
          );
        }),
    ),
);

mcp.registerTool(
  "clear_focus",
  {
    title: "Clear drone reconstruction focus",
    description:
      "Return one drone to the complete point cloud and CAD scene. This does not modify geometry, noise exclusions, or other drones.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ drone_id }) =>
    traceToolCall("clear_focus", { drone_id }, () =>
      safely(async () =>
        jsonResult(
          (await bridge.call({
            type: "focus.clear",
            args: { droneId: drone_id },
          })) as DroneState,
        ),
      ),
    ),
);

mcp.registerTool(
  "set_viewport",
  {
    title: "Set main viewport",
    description:
      "Switch every open CADground page between the interactive overview and the selected drone’s live POV.",
    inputSchema: {
      mode: z.enum(["overview", "drone"]),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ mode }) =>
    traceToolCall("set_viewport", { mode }, () =>
      safely(async () =>
        jsonResult(
          await bridge.call({
            type: "viewport.set",
            args: { mode },
          }),
        ),
      ),
    ),
);

mcp.registerTool(
  "move_camera",
  {
    title: "Move drone camera",
    description:
      "Move the drone relative to its current orientation. Positive forward follows its view; positive right follows its right axis; positive up follows its local up axis. Values are meters.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
      forward: finiteNumber.optional().default(0),
      right: finiteNumber.optional().default(0),
      up: finiteNumber.optional().default(0),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ drone_id, forward, right, up }) =>
    traceToolCall("move_camera", { drone_id, forward, right, up }, () =>
      safely(async () =>
        cameraPoseResult({
          type: "camera.move",
          args: { droneId: drone_id, forward, right, up },
        }),
      ),
    ),
);

mcp.registerTool(
  "rotate_camera",
  {
    title: "Rotate drone camera",
    description:
      "Rotate the drone from its current orientation. Yaw, pitch, and roll are relative angles in degrees.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
      yaw: finiteNumber.optional().default(0),
      pitch: finiteNumber.optional().default(0),
      roll: finiteNumber.optional().default(0),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ drone_id, yaw, pitch, roll }) =>
    traceToolCall("rotate_camera", { drone_id, yaw, pitch, roll }, () =>
      safely(async () =>
        cameraPoseResult({
          type: "camera.rotate",
          args: { droneId: drone_id, yaw, pitch, roll },
        }),
      ),
    ),
);

mcp.registerTool(
  "look_at",
  {
    title: "Aim drone camera",
    description:
      "Aim the drone camera at an absolute [x, y, z] target in the shared scene.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
      target: vec3Schema,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ drone_id, target }) =>
    traceToolCall("look_at", { drone_id, target }, () =>
      safely(async () =>
        cameraPoseResult({
          type: "camera.lookAt",
          args: { droneId: drone_id, target: toVec3(target) },
        }),
      ),
    ),
);

mcp.registerTool(
  "reset_camera",
  {
    title: "Reset drone camera",
    description:
      "Reset the drone to CADground’s initial camera pose and clear its focus so the full scene is visible.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ drone_id }) =>
    traceToolCall("reset_camera", { drone_id }, () =>
      safely(async () =>
        cameraPoseResult({
          type: "camera.reset",
          args: { droneId: drone_id },
        }),
      ),
    ),
);

interface PersistedCapture {
  metadata: Record<string, unknown>;
  content: CallToolResult["content"];
}

interface PersistCaptureOptions {
  includeImage: boolean;
  role?: RegistrationCaptureRole;
  sampleLimit?: number;
}

const validVec3 = (value: unknown): value is Vec3 =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((coordinate) => Number.isFinite(coordinate));

const validPictureProjection = (capture: CameraCapture): boolean => {
  if (!capture.projection) {
    return (
      Number.isFinite(capture.fieldOfViewDegrees) &&
      (capture.fieldOfViewDegrees ?? 0) > 0
    );
  }
  if (capture.projection.kind === "perspective") {
    return (
      Number.isFinite(capture.projection.verticalFieldOfViewDegrees) &&
      capture.projection.verticalFieldOfViewDegrees > 0 &&
      Number.isFinite(capture.projection.aspectRatio) &&
      capture.projection.aspectRatio > 0
    );
  }
  const projection = capture.projection;
  return (
    validVec3(projection.planeOrigin) &&
    validVec3(projection.planeNormal) &&
    validVec3(projection.imageRight) &&
    validVec3(projection.imageUp) &&
    validVec3(projection.viewCenter) &&
    Number.isFinite(projection.horizontalSpan) &&
    projection.horizontalSpan > 0 &&
    Number.isFinite(projection.verticalSpan) &&
    projection.verticalSpan > 0 &&
    Array.isArray(projection.depthRange) &&
    projection.depthRange.length === 2 &&
    projection.depthRange.every(Number.isFinite) &&
    projection.depthRange[0] <= projection.depthRange[1] &&
    Number.isFinite(projection.metersPerPixel) &&
    projection.metersPerPixel > 0 &&
    (projection.sectionThickness === undefined ||
      (Number.isFinite(projection.sectionThickness) &&
        projection.sectionThickness > 0))
  );
};

const captureGeometryMetadata = (
  geometry: CameraCapture["geometry"],
  sampleLimit = 0,
): Record<string, unknown> => {
  const { sample, ...assets } = geometry;
  if (sampleLimit <= 0 || sample.length === 0) {
    return {
      ...assets,
      sampleCount: sample.length,
    };
  }
  const returnedSample =
    sample.length <= sampleLimit
      ? sample
      : Array.from(
          { length: sampleLimit },
          (_unused, index) =>
            sample[Math.floor(((index + 0.5) * sample.length) / sampleLimit)]!,
        );
  return {
    ...assets,
    sampleCount: sample.length,
    sample: returnedSample,
  };
};

const persistCameraCapture = async (
  value: unknown,
  options: PersistCaptureOptions,
): Promise<PersistedCapture> => {
  const { includeImage, role, sampleLimit = 0 } = options;
  const captureRoot = captureRootFor(bridge.workspaceId);
  const capture = value as CameraCapture;
  if (
    !capture ||
    typeof capture.pictureId !== "string" ||
    capture.pictureId.length === 0 ||
    typeof capture.dataUrl !== "string" ||
    !capture.dataUrl.startsWith("data:image/png;base64,") ||
    !Array.isArray(capture.visibleObjects) ||
    !Number.isFinite(capture.width) ||
    capture.width <= 0 ||
    !Number.isFinite(capture.height) ||
    capture.height <= 0 ||
    !validPictureProjection(capture) ||
    !Number.isInteger(capture.modelRevision) ||
    !capture.visibility ||
    !capture.scene ||
    !capture.coordinates ||
    !capture.geometry ||
    !Array.isArray(capture.geometry.sample)
  ) {
    throw new Error("The browser did not return a calibrated PNG capture.");
  }
  const { scenePoints, visiblePoints } = capture.geometry;
  const modelOnly = capture.scene.source?.kind === "model" &&
    capture.scene.pointCloud?.pointCount === 0 && capture.geometry.sample.length === 0;
  if (modelOnly ? scenePoints || visiblePoints : !scenePoints || !visiblePoints) {
    throw new Error("The browser returned incomplete point-cloud evidence for this picture.");
  }

  const png = Buffer.from(capture.dataUrl.split(",", 2)[1] ?? "", "base64");
  if (png.length === 0) {
    throw new Error("The browser returned an empty PNG capture.");
  }

  await mkdir(captureRoot, { recursive: true });
  const timestamp = new Date()
    .toISOString()
    .replaceAll(":", "-")
    .replaceAll(".", "-");
  const filename =
    `cadground-${timestamp}-${randomUUID().slice(0, 8)}` +
    `${role ? `-${role}` : ""}.png`;
  const path = resolve(captureRoot, filename);
  await writeFile(path, png);

  let annotatedImage:
    | {
        path: string;
        uri: string;
        mimeType: "image/png";
        bytes: number;
      }
    | undefined;
  if (capture.annotatedDataUrl) {
    if (!capture.annotatedDataUrl.startsWith("data:image/png;base64,")) {
      throw new Error("The browser returned an invalid annotated PNG capture.");
    }
    const annotatedPng = Buffer.from(
      capture.annotatedDataUrl.split(",", 2)[1] ?? "",
      "base64",
    );
    if (annotatedPng.length === 0) {
      throw new Error("The browser returned an empty annotated PNG capture.");
    }
    const annotatedPath = resolve(
      captureRoot,
      `cadground-${timestamp}-${randomUUID().slice(0, 8)}-annotated.png`,
    );
    await writeFile(annotatedPath, annotatedPng);
    annotatedImage = {
      path: annotatedPath,
      uri: pathToFileURL(annotatedPath).href,
      mimeType: "image/png",
      bytes: annotatedPng.length,
    };
  }
  let regionBoundsImage:
    | {
        path: string;
        uri: string;
        mimeType: "image/png";
        bytes: number;
        regionBounds: NonNullable<
          CameraCapture["regionBoundsImage"]
        >["regionBounds"];
        contextUnclipped: boolean;
      }
    | undefined;
  if (capture.regionBoundsImage) {
    if (
      !capture.regionBoundsImage.dataUrl.startsWith("data:image/png;base64,")
    ) {
      throw new Error(
        "The browser returned an invalid region-bounds PNG capture.",
      );
    }
    const overlayPng = Buffer.from(
      capture.regionBoundsImage.dataUrl.split(",", 2)[1] ?? "",
      "base64",
    );
    if (overlayPng.length === 0) {
      throw new Error(
        "The browser returned an empty region-bounds PNG capture.",
      );
    }
    const overlayPath = resolve(
      captureRoot,
      `cadground-${timestamp}-${randomUUID().slice(0, 8)}-region-bounds.png`,
    );
    await writeFile(overlayPath, overlayPng);
    regionBoundsImage = {
      path: overlayPath,
      uri: pathToFileURL(overlayPath).href,
      mimeType: "image/png",
      bytes: overlayPng.length,
      regionBounds: capture.regionBoundsImage.regionBounds,
      contextUnclipped: capture.regionBoundsImage.contextUnclipped === true,
    };
  }

  const metadata = {
    ...(role ? { role } : {}),
    pictureId: capture.pictureId,
    path,
    uri: pathToFileURL(path).href,
    mimeType: "image/png",
    width: capture.width,
    height: capture.height,
    bytes: png.length,
    capturedAt: capture.capturedAt,
    camera: capture.camera,
    droneId: capture.droneId,
    droneName: capture.droneName,
    focus: capture.focus,
    fieldOfViewDegrees: capture.fieldOfViewDegrees,
    projection: capture.projection,
    modelRevision: capture.modelRevision,
    visibility: capture.visibility,
    fitEvaluation: capture.fitEvaluation,
    coordinates: capture.coordinates,
    activeScene: capture.scene,
    visibleObjects: capture.visibleObjects,
    geometry: captureGeometryMetadata(capture.geometry, sampleLimit),
    annotationLegend: capture.annotationLegend,
    annotatedImage,
    regionBoundsImage,
  };
  const content: CallToolResult["content"] = [
    {
      type: "resource_link",
      uri: metadata.uri,
      name: basename(path),
      mimeType: metadata.mimeType,
      size: metadata.bytes,
      description: role
        ? `${role} locked-camera registration PNG`
        : capture.projection?.kind === "orthographic"
          ? "Calibrated orthographic CADground PNG"
          : "Calibrated CADground camera PNG",
    },
  ];
  if (annotatedImage) {
    content.push({
      type: "resource_link",
      uri: annotatedImage.uri,
      name: basename(annotatedImage.path),
      mimeType: annotatedImage.mimeType,
      size: annotatedImage.bytes,
      description:
        "Annotated CADground PNG; A-labels map through annotationLegend",
    });
  }
  if (regionBoundsImage) {
    content.push({
      type: "resource_link",
      uri: regionBoundsImage.uri,
      name: basename(regionBoundsImage.path),
      mimeType: regionBoundsImage.mimeType,
      size: regionBoundsImage.bytes,
      description:
        "Same-pose requested region/focus bounds overlay over the unclipped surrounding cloud; the focused clean PNG remains canonical and pickable",
    });
  }
  for (const asset of scenePoints ? [scenePoints, visiblePoints] : []) {
    content.push({
      type: "resource_link",
      uri: asset.uri,
      name: basename(asset.path),
      mimeType: asset.mimeType,
      size: asset.bytes,
      description:
        asset.kind === "scene-points"
          ? asset.format === "copc"
            ? "Complete source COPC; source coordinates use sourceOrigin to map into CADground scene coordinates and point chunks are fetched progressively"
            : "Complete active-scene point cloud in CADground scene coordinates"
          : "Picture-visible point subset, including world/camera coordinates, pixels, forward depths, Euclidean camera distances, stable IDs, and colors",
    });
  }
  for (const asset of capture.geometry.poissonMeshes ?? []) {
    if (!asset.uri) {
      continue;
    }
    content.push({
      type: "resource_link",
      uri: asset.uri,
      name: basename(asset.path ?? `${asset.id}.json`),
      mimeType: asset.mimeType,
      size: asset.bytes,
      description: `Cached ${asset.method} mesh ${asset.meshId} in scene coordinates`,
    });
  }
  if (includeImage) {
    content.push({
      type: "image",
      data: png.toString("base64"),
      mimeType: "image/png",
    });
  }
  return { metadata, content };
};

mcp.registerTool(
  "get_user_viewpoint",
  {
    title: "Get user viewpoint",
    description:
      "Read the user viewpoint. Free returns the live browser camera (source=live). Pro uses the camera, visible layers and focus saved when this task was sent (source=task-start, capturedAt); Chromium renders current project geometry from that pose without the user browser. Do not claim it tracks later user camera changes. By default returns a compact pose, projection, and visible-layer state. Set include_picture=true for a calibrated PNG from that exact viewpoint without moving the camera.",
    inputSchema: {
      include_picture: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Capture a calibrated PNG from this exact user viewpoint. Scan pictures also support point picking.",
        ),
      width: z.number().int().min(1).optional(),
      height: z.number().int().min(1).optional(),
      wait_for_view_detail: z.boolean().optional().default(true)
        .describe("Wait until progressive COPC detail for this view is resident"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ include_picture, width, height, wait_for_view_detail }) =>
    traceToolCall(
      "get_user_viewpoint",
      { include_picture, width, height, wait_for_view_detail },
      () =>
        safely(async () => {
          const viewpoint = expectUserViewpoint(
            await bridge.call(
              {
                type: "viewport.getUserViewpoint",
                args: {
                  includePicture: include_picture,
                  width,
                  height,
                  waitForViewDetail: wait_for_view_detail,
                },
              },
              include_picture ? FIT_COMMAND_TIMEOUT_MS : 15_000,
            ),
          );
          const metadata = userViewpointForAgent(viewpoint);
          if (!include_picture) {
            return jsonResult(metadata);
          }
          if (!viewpoint.picture) {
            throw new Error(
              "The browser did not capture the requested user viewport picture.",
            );
          }
          const saved = await persistCameraCapture(viewpoint.picture, {
            includeImage: true,
          });
          const picture = {
            pictureId: saved.metadata.pictureId,
            path: saved.metadata.path,
            uri: saved.metadata.uri,
            mimeType: saved.metadata.mimeType,
            width: saved.metadata.width,
            height: saved.metadata.height,
            bytes: saved.metadata.bytes,
            capturedAt: saved.metadata.capturedAt,
          };
          const pictureResource = saved.content.find(
            (item) =>
              item.type === "resource_link" &&
              item.uri === saved.metadata.uri,
          );
          const inlineImage = saved.content.find(
            (item) => item.type === "image",
          );
          if (!pictureResource || !inlineImage) {
            throw new Error(
              "The user viewport picture was saved without its image content.",
            );
          }
          const responseMetadata = {
            ...metadata,
            picture,
          };
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(responseMetadata, null, 2),
              },
              pictureResource,
              inlineImage,
            ],
            structuredContent: responseMetadata,
          };
        }),
    ),
);

mcp.registerTool(
  "take_picture",
  {
    title: "Take drone picture",
    description:
      "Capture the selected drone view. By default, GLB scenes show the original textured mesh together with its analysis vertices; point-only scenes show points, and model-only scenes show CAD. After CAD exists, use view=all to inspect mesh + points + CAD together for gaps, or choose mesh-cad / points-cad for a clearer comparison. The temporary picture view does not change the operator's browser view.",
    inputSchema: {
      drone_id: droneIdSchema.optional(),
      view: z
        .enum([
          "current",
          "mesh",
          "points",
          "mesh-points",
          "cad",
          "mesh-cad",
          "points-cad",
          "all",
        ])
        .optional()
        .default("mesh-points")
        .describe(
          "Defaults to scan layers in scan projects and CAD geometry in model-only projects.",
        ),
      width: z.number().int().min(1).optional().default(1280)
        .describe("PNG width in pixels; defaults to 1280"),
      height: z.number().int().min(1).optional().default(720)
        .describe("PNG height in pixels; defaults to 720"),
      wait_for_view_detail: z.boolean().optional().default(true)
        .describe("Wait until progressive COPC detail for this camera view is resident"),
      include_image: z.boolean().optional().default(false)
        .describe("Include the clean PNG as inline MCP image content"),
      include_samples: z.boolean().optional().default(false)
        .describe("Include a bounded exact point sample; normally use pick or linked PLY assets"),
      sample_limit: z.number().int().min(1).max(256).optional().default(64),
      annotate: z.boolean().optional().default(false)
        .describe("Also create a separate image labeled A1, A2, and so on"),
      show_region_bounds: z
        .object({
          region_ids: z.array(z.string().trim().min(1)).max(100).default([]),
          include_active_focus: z.boolean().default(false),
        })
        .optional()
        .describe(
          "Create a separate same-pose OBB overlay over the unclipped surrounding cloud for exactly these regions and/or active focus. It never depends on browser selection.",
        ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({
    drone_id,
    view,
    width,
    height,
    wait_for_view_detail,
    include_image,
    include_samples,
    sample_limit,
    annotate,
    show_region_bounds,
  }) =>
    traceToolCall(
      "take_picture",
      {
        drone_id,
        view,
        width,
        height,
        wait_for_view_detail,
        include_image,
        include_samples,
        sample_limit,
        annotate,
        show_region_bounds,
      },
      () =>
        safely(async () => {
          const capture = (await bridge.call(
            {
              type: "camera.takePicture",
              args: {
                droneId: drone_id,
                view,
                width,
                height,
                waitForViewDetail: wait_for_view_detail,
                annotate,
                showRegionBounds: show_region_bounds
                  ? {
                      regionIds: show_region_bounds.region_ids,
                      includeActiveFocus:
                        show_region_bounds.include_active_focus,
                    }
                  : undefined,
              },
            },
            FIT_COMMAND_TIMEOUT_MS,
          )) as CameraCapture;
          const saved = await persistCameraCapture(capture, {
            includeImage: include_image,
            sampleLimit: include_samples ? sample_limit : 0,
          });
          const responseMetadata = {
            ...saved.metadata,
          };
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(responseMetadata, null, 2),
              },
              ...saved.content,
            ],
            structuredContent: responseMetadata,
          };
        }),
    ),
);

mcp.registerTool(
  "take_orthographic_picture",
  {
    title: "Take orthographic picture",
    description:
      "Best for floor plans, elevations, and section-style 2D drawings where parallel lines and constant scale matter. Projects visible scene geometry onto a flat image plane without perspective convergence. Set section_thickness for a centered slice with mesh intersection contours, or omit it for a full-depth orthographic projection. The capture is auto-framed and does not move a drone or change the operator's browser view.",
    inputSchema: {
      plane_origin: vec3Schema.describe(
        "Point on the projection or section plane, in scene meters",
      ),
      plane_normal: vec3Schema.describe(
        "Non-zero plane normal pointing from the plane toward the viewer",
      ),
      image_up: vec3Schema
        .optional()
        .describe(
          "Direction toward the top of the image; must not be parallel to plane_normal. Defaults to +Y for plans and +Z for elevations.",
        ),
      section_thickness: positiveNumber
        .optional()
        .describe(
          "Centered slice thickness in meters. Omit to project the complete scene depth.",
        ),
      view: z
        .enum([
          "mesh",
          "points",
          "mesh-points",
          "cad",
          "mesh-cad",
          "points-cad",
          "all",
        ])
        .optional()
        .default("mesh-points")
        .describe(
          "Defaults to scan layers in scan projects and CAD geometry in model-only projects.",
        ),
      width: z.number().int().min(1).optional().default(1280),
      height: z.number().int().min(1).optional().default(720),
      wait_for_view_detail: z.boolean().optional().default(true)
        .describe("Wait until progressive COPC detail for this orthographic view is resident"),
      include_image: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include the clean PNG as inline MCP image content"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({
    plane_origin,
    plane_normal,
    image_up,
    section_thickness,
    view,
    width,
    height,
    wait_for_view_detail,
    include_image,
  }) =>
    traceToolCall(
      "take_orthographic_picture",
      {
        plane_origin,
        plane_normal,
        image_up,
        section_thickness,
        view,
        width,
        height,
        wait_for_view_detail,
        include_image,
      },
      () =>
        safely(async () => {
          const capture = (await bridge.call(
            {
              type: "picture.takeOrthographic",
              args: {
                planeOrigin: toVec3(plane_origin),
                planeNormal: toVec3(plane_normal),
                imageUp: image_up ? toVec3(image_up) : undefined,
                sectionThickness: section_thickness,
                view,
                width,
                height,
                waitForViewDetail: wait_for_view_detail,
              },
            },
            FIT_COMMAND_TIMEOUT_MS,
          )) as CameraCapture;
          const saved = await persistCameraCapture(capture, {
            includeImage: include_image,
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(saved.metadata, null, 2),
              },
              ...saved.content,
            ],
            structuredContent: saved.metadata,
          };
        }),
    ),
);

const expectPotentialSurfaceExtraction = (
  value: unknown,
): PotentialSurfaceExtractionResult => {
  const result = value as PotentialSurfaceExtractionResult;
  if (
    !result ||
    typeof result !== "object" ||
    typeof result.id !== "string" ||
    result.classification !== "potential" ||
    typeof result.pictureId !== "string" ||
    typeof result.objectDescription !== "string" ||
    typeof result.coloredImagePath !== "string" ||
    !Array.isArray(result.pointIds) ||
    !result.pointIds.every(
      (pointId) => Number.isInteger(pointId) && pointId >= 0,
    ) ||
    result.pointCount !== result.pointIds.length ||
    !result.volume ||
    result.volume.kind !== "obb"
  ) {
    throw new Error(
      "The CADground hub returned an invalid potential surface extraction.",
    );
  }
  return result;
};

mcp.registerTool(
  "extract_potential_surface",
  {
    title: "Extract potential surface from one picture",
    description:
      "Extract potential target-surface points from exactly one existing clean cloud-only picture without creating or modifying a scene object. Uses the same coloring, image registration, mask mapping, and stable point-selection implementation as create_object. Returns the colored PNG, exact mapped source point IDs, and an approximate canonical OBB. Target membership remains approximate; compare the derivative with the clean picture before use.",
    inputSchema: {
      picture_id: pictureIdSchema,
      object_description: objectDescriptionSchema,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  ({ picture_id, object_description }) =>
    traceToolCall(
      "extract_potential_surface",
      {
        picture_id,
        object_description,
      },
      () =>
        safely(async () => {
          const extraction = expectPotentialSurfaceExtraction(
            await bridge.call(
              {
                type: "surface.extractPotential",
                args: {
                  pictureId: picture_id,
                  objectDescription: object_description,
                },
              },
              POTENTIAL_SURFACE_TIMEOUT_MS,
            ),
          );
          const [coloredPng, coloredImageStat] = await Promise.all([
            readFile(extraction.coloredImagePath),
            stat(extraction.coloredImagePath),
          ]);
          if (coloredPng.length === 0 || !coloredImageStat.isFile()) {
            throw new Error(
              `Potential surface extraction ${extraction.id} returned an invalid colored PNG.`,
            );
          }
          const coloredImage = {
            path: extraction.coloredImagePath,
            uri: pathToFileURL(extraction.coloredImagePath).href,
            mimeType: "image/png" as const,
            bytes: coloredImageStat.size,
          };
          const metadata = {
            id: extraction.id,
            classification: extraction.classification,
            pictureId: extraction.pictureId,
            objectDescription: extraction.objectDescription,
            coloredImage,
            pointIds: extraction.pointIds,
            pointCount: extraction.pointCount,
            volume: extraction.volume,
            interpretation:
              "Potential surface evidence only. Compare the colored image with the original picture. Stable IDs and coordinates are exact; target membership is approximate.",
          };
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(metadata, null, 2),
              },
              {
                type: "resource_link",
                uri: coloredImage.uri,
                name: basename(coloredImage.path),
                mimeType: coloredImage.mimeType,
                size: coloredImage.bytes,
                description:
                  "Potential target-surface coloring; compare with the original picture before using its mapped points",
              },
              {
                type: "image",
                data: coloredPng.toString("base64"),
                mimeType: coloredImage.mimeType,
              },
            ],
            structuredContent: metadata,
          };
        }),
    ),
);

mcp.registerTool(
  "pick",
  {
    title: "Pick exact cloud points in a picture",
    description:
      "Resolve one pixel, or a batch of known pixels from the same picture with its point layer visible, to the exact point-cloud vertex rendered by that layer at each pixel. Mesh and CAD layers may also be visible. It never snaps to neighboring pixels. Returns stable point IDs, scene XYZ, camera-relative XYZ, depth, and distance. Never search for geometry by issuing a grid of one-pixel calls. During AI reconstruction, CADground allows at most two single-pixel probes after each picture; use one batch for known pixels or calculate over the linked visible-point PLY asset.",
    inputSchema: {
      picture_id: pictureIdSchema,
      x: finiteNumber.nonnegative().optional(),
      y: finiteNumber.nonnegative().optional(),
      pixels: z
        .array(vec2Schema)
        .min(1)
        .max(64)
        .optional()
        .describe(
          "Batch of [x, y] top-left-origin pixels; do not also provide x/y",
        ),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ picture_id, x, y, pixels }) =>
    traceToolCall("pick", { picture_id, x, y, pixels }, () =>
      safely(async () => {
        if (pixels) {
          if (x !== undefined || y !== undefined) {
            throw new Error("Provide either pixels or x/y, not both.");
          }
          const picks = await exactPointPicks(picture_id, pixels.map(toVec2));
          return jsonResult({
            pictureId: picture_id,
            count: picks.length,
            picks,
          });
        }
        if (x === undefined || y === undefined) {
          throw new Error("Provide both x and y, or provide pixels.");
        }
        return jsonResult(await exactPointPick(picture_id, [x, y]));
      }),
    ),
);

mcp.registerTool(
  "pick_nearest_visible",
  {
    title: "Pick nearest visible cloud point",
    description:
      "Deterministically return the nearest point rendered by a picture's visible point layer. Mesh and CAD layers may also be visible. Perspective pictures use minimum Euclidean camera distance; orthographic pictures use minimum forward depth along their parallel viewing direction. Ties use the lowest stable point ID. Returns its exact pixel, scene XYZ, camera XYZ, forward depth, and camera distance; no guessed pixel is required.",
    inputSchema: {
      picture_id: pictureIdSchema,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ picture_id }) =>
    traceToolCall("pick_nearest_visible", { picture_id }, () =>
      safely(async () => {
        const picked = (await bridge.call({
          type: "picture.pickNearestVisible",
          args: { pictureId: picture_id },
        })) as ObjectPickResult;
        return jsonResult({
          pictureId: picked.pictureId,
          pointId: picked.pointId,
          pixel: picked.pixel,
          worldPoint: picked.worldPoint,
          cameraPoint: picked.cameraPoint,
          depth: picked.depth,
          cameraDistance: picked.distance,
        });
      }),
    ),
);

mcp.registerTool(
  "measure",
  {
    title: "Measure between exact cloud points",
    description:
      "Pick two cloud points and return exact 3D distance, XYZ delta, horizontal distance, vertical delta, azimuth, and elevation. Supply a third point to also measure angle A-B-C. Pixels may come from different pictures of the same scene when their point layers are visible.",
    inputSchema: {
      anchors: z
        .array(
          z.object({
            picture_id: pictureIdSchema,
            pixel: vec2Schema.describe("[x, y] pixel with top-left origin"),
          }),
        )
        .min(2)
        .max(3),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ anchors }) =>
    traceToolCall("measure", { anchors }, () =>
      safely(async () => {
        const picks = new Array<ObjectPickResult>(anchors.length);
        const groups = new Map<string, Array<{ index: number; pixel: Vec2 }>>();
        anchors.forEach((anchor, index) => {
          const group = groups.get(anchor.picture_id) ?? [];
          group.push({ index, pixel: toVec2(anchor.pixel) });
          groups.set(anchor.picture_id, group);
        });
        for (const [pictureId, group] of groups) {
          const resolved = await exactPointPicks(
            pictureId,
            group.map(({ pixel }) => pixel),
          );
          group.forEach(({ index }, resultIndex) => {
            picks[index] = resolved[resultIndex]!;
          });
        }
        const first = picks[0]!.worldPoint;
        const second = picks[1]!.worldPoint;
        const delta = vectorDifference(second, first);
        const horizontalDistance = Math.hypot(delta[0], delta[1]);
        const result: Record<string, unknown> = {
          anchors: picks,
          firstSegment: {
            delta,
            distance: vectorLength(delta),
            horizontalDistance,
            verticalDelta: delta[2],
            azimuthDegrees: (Math.atan2(delta[1], delta[0]) * 180) / Math.PI,
            elevationDegrees:
              (Math.atan2(delta[2], horizontalDistance) * 180) / Math.PI,
          },
        };
        if (picks.length === 3) {
          const third = picks[2]!.worldPoint;
          const secondDelta = vectorDifference(third, second);
          result.secondSegment = {
            delta: secondDelta,
            distance: vectorLength(secondDelta),
          };
          result.angleAbcDegrees = angleBetween(
            vectorDifference(first, second),
            secondDelta,
          );
        }
        return jsonResult(result);
      }),
    ),
);

mcp.registerTool(
  "select_object",
  {
    title: "Select a scene object",
    description:
      "Select an exact stable scene object, CAD component, point region, or point-cloud ID from a picture manifest or scene state across every open CADground page.",
    inputSchema: {
      id: z.string().min(1),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ id }) =>
    traceToolCall("select_object", { id }, () =>
      safely(async () => {
        await bridge.call({
          type: "selection.set",
          args: { id },
        });
        return jsonResult({ selectedObjectId: id });
      }),
    ),
);

mcp.registerTool(
  "update_component",
  {
    title: "Update CAD component appearance",
    description:
      "Rename, recolor, and/or show or hide one shape, surface, or mesh while preserving its geometry. Returns only ID, name, stored color, and visibility. Object color overrides component color; the outermost parent object's color takes precedence. A stored component color change may therefore have no visible effect. Use update_object to change the effective object color.",
    inputSchema: {
      id: z.string().min(1),
      name: z.string().trim().min(1).max(120).optional(),
      color: colorSchema.optional(),
      visible: z.boolean().optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ id, name, color, visible }) =>
    traceToolCall("update_component", { id, name, color, visible }, () =>
      safely(async () => {
        if (
          name === undefined &&
          color === undefined &&
          visible === undefined
        ) {
          throw new Error("Provide a name, color, or visibility to update.");
        }
        return jsonResult(
          componentAppearanceForAgent(
            (await bridge.call({
              type: "component.update",
              args: { id, name, color, visible },
            })) as ShapeState | SurfaceState | MeshState,
          ),
        );
      }),
    ),
);

mcp.registerTool(
  "merge_objects",
  {
    title: "Merge scene objects",
    description:
      "Group root objects under a logical parent and return its compact summary and child IDs. Geometry remains owned by the children. The parent's color overrides descendant object and component colors. Use get_object for full state.",
    inputSchema: {
      ids: z
        .array(z.string().min(1))
        .min(2)
        .max(500)
        .describe("Stable IDs of root scene objects"),
      name: z.string().trim().min(1).max(120).optional(),
      color: colorSchema.optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ ids, name, color }) =>
    traceToolCall("merge_objects", { ids, name, color }, () =>
      safely(async () => {
        const merged = (await bridge.call({
          type: "object.merge",
          args: { ids, name, color },
        })) as SceneObjectState;
        return jsonResult({
          ...objectMutationResultForAgent(merged),
          childObjectIds: merged.childObjectIds,
        });
      }),
    ),
);

mcp.registerTool(
  "unmerge_object",
  {
    title: "Unmerge a logical parent object",
    description:
      "Remove one logical parent while preserving every child object, stable ID, geometry, and stored individual color. Returns the removed parent ID and restored child IDs. Children display their own colors again after the parent override is removed.",
    inputSchema: {
      id: z.string().min(1),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ id }) =>
    traceToolCall("unmerge_object", { id }, () =>
      safely(async () => {
        const removed = (await bridge.call({
          type: "object.unmerge",
          args: { id },
        })) as SceneObjectState;
        return jsonResult({
          deleted: removed.id,
          childObjectIds: removed.childObjectIds,
        });
      }),
    ),
);

mcp.registerTool(
  "import_model",
  {
    title: "Import a project 3D model",
    description:
      "Import STEP/STP, IFC, GLB, OBJ, STL or a face-bearing PLY from files/. Creates a movable object. STEP exports reuse exact original geometry. IFC components expose element IDs, scalar properties and quantities. STEP/STL default to millimeters, other formats to meters. GLB/OBJ/IFC import Y-up, others Z-up. Display bounds use the mesh. stepSurfaceAreaM2 is measured on the original STEP faces.",
    inputSchema: {
      project_file_path: z
        .string()
        .trim()
        .regex(/^files\/[^/]+$/)
        .describe("Workspace-relative path such as files/cabinet.glb"),
      name: z.string().trim().min(1).max(120).optional(),
      unit: importedModelUnitSchema.optional(),
      scale_multiplier: positiveNumber.optional().default(1),
      source_up_axis: z.enum(["Y", "Z"]).optional(),
      anchor: z.enum(["origin", "bottom-center"]).optional().default("bottom-center"),
      rotation: vec3Schema.optional().describe("Degrees about the selected anchor, applied around world X, then Y, then Z."),
      position: vec3Schema.optional().default([0, 0, 0]),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({
    project_file_path,
    name,
    unit,
    scale_multiplier,
    source_up_axis,
    anchor,
    rotation,
    position,
  }) =>
    traceToolCall(
      "import_model",
      {
        project_file_path,
        name,
        unit,
        scale_multiplier,
        source_up_axis,
        anchor,
        rotation,
        position,
      },
      () =>
        safely(async () => {
          const imported = (await bridge.call(
            {
              type: "model.import",
              args: {
                projectFilePath: project_file_path,
                name,
                unit,
                scaleMultiplier: scale_multiplier,
                sourceUpAxis: source_up_axis,
                ...(rotation && { rotation: toVec3(rotation) }),
                anchor,
                position: toVec3(position),
              },
            },
            MODEL_IMPORT_TIMEOUT_MS,
          )) as {
            object: SceneObjectState;
            components: Array<{
              id: string;
              name: string;
              color: string;
              vertexCount: number;
              faceCount: number;
            }>;
            bounds: { min: Vec3; max: Vec3; size: Vec3 };
          };
          const scene = await readScene();
          return jsonResult({
            modelRevision: scene.modelRevision,
            object: objectMutationResultForAgent(imported.object),
            components: imported.components,
            bounds: imported.bounds,
          });
        }),
    ),
);

mcp.registerTool(
  "move_object",
  {
    title: "Move a scene object",
    description:
      "Set an imported model’s optional absolute rotation about its anchor. Translate every CAD component owned by one scene object, including child objects, by the same relative [x,y,z] meter delta. Returns compact object and component summaries plus the model revision. The surveyed planningVolume stays fixed; the returned geometryVolume is recomputed from the moved CAD. Use get_object for geometry details.",
    inputSchema: {
      id: z.string().min(1),
      rotation: vec3Schema.optional().describe("Imported models only. Absolute degrees about world X, then Y, then Z."),
      translation: vec3Schema.describe(
        "Relative [x,y,z] translation in scene meters",
      ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ id, translation, rotation }) =>
    traceToolCall("move_object", { id, translation, rotation }, () =>
      safely(async () => {
        const moved = (await bridge.call({
          type: "object.move",
          args: {
            id,
            translation: toVec3(translation),
            ...(rotation && { rotation: toVec3(rotation) }),
          },
        })) as {
          object: SceneObjectState;
          translation: Vec3;
          components: Array<ShapeState | SurfaceState | MeshState>;
        };
        const scene = await readScene();
        const object = scene.objects.find((candidate) => candidate.id === id);
        if (!object) {
          throw new Error(`Unknown scene object after move: ${id}`);
        }
        return jsonResult({
          translation: moved.translation,
          modelRevision: scene.modelRevision,
          object: {
            ...objectMutationResultForAgent(object),
            planningVolume: object.planningVolume,
            geometryVolume: deriveObjectGeometryVolumes(scene).get(id) ?? null,
          },
          components: moved.components.map(componentAppearanceForAgent),
        });
      }),
    ),
);

const exactSelectionSchema = z.union([
  z.object({ kind: z.enum(["points", "faces"]), source_key: z.string().min(1), ids: z.array(z.number().int().nonnegative()).min(1).max(4096) }),
  z.object({ kind: z.literal("mesh_faces"), mesh_id: stableObjectIdSchema, topology_key: z.string().min(1), ids: z.array(z.number().int().nonnegative()).min(1).max(4096) }),
  z.object({ kind: z.literal("components"), ids: z.array(stableObjectIdSchema).min(1).max(100) }),
]);
const regionSelectionSchema = z.union([
  exactSelectionSchema,
  z.object({ items: z.array(exactSelectionSchema).min(1).max(100) }),
  z.object({ project_file_path: z.string().min(1).describe("Project files/ or outputs/ JSON containing exact selection IDs or {membership: ...} encoded masks") }),
  z.object({ kind: z.literal("unassigned") }),
]);
const regionInput = {
  name: z.string().trim().min(1).max(160).optional(),
  volume: spatialVolumeSchema.optional(),
  selection: regionSelectionSchema.optional(),
  mode: z.enum(["inspect", "exclude"]).optional(),
  reason: z.string().trim().max(500).optional(),
};
const compactRegion = (region: PointRegionState) => {
  const { membership, ...state } = region;
  return { ...state, counts: regionMembershipCounts(membership), membership: {
    kind: membership?.kind ?? "volume",
    items: regionElements(membership).map(item => {
      if (item.kind === "components") return item;
      const { data, ...identity } = item;
      return identity;
    }),
  } };
};
mcp.registerTool("add_point_region", {
  title: "Mark a source or CAD region",
  description: "Provide exactly one volume or exact selection. Supports source points/faces, mesh faces, whole CAD components, mixed selections and the unassigned source remainder. Marking does not assign ownership.",
  inputSchema: regionInput,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
}, input => traceToolCall("add_point_region", input, () => safely(async () => {
  if (Boolean(input.volume) === Boolean(input.selection)) throw new Error("Provide exactly one volume or selection.");
  const region = await bridge.call({ type: "region.add", args: {
    ...input, volume: input.volume ? toSpatialVolume(input.volume) : undefined,
  } }, FIT_COMMAND_TIMEOUT_MS) as PointRegionState;
  return jsonResult(compactRegion(region));
})));

mcp.registerTool("update_point_region", {
  title: "Update a source or CAD region",
  description: "Update metadata/exclusion or replace exact membership. Omitted membership is preserved. Provide at most one volume or selection. Exclusion is independent of object visibility.",
  inputSchema: { id: stableObjectIdSchema, ...regionInput },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, input => traceToolCall("update_point_region", input, () => safely(async () => {
  if (input.volume && input.selection) throw new Error("Provide at most one volume or selection.");
  const region = await bridge.call({ type: "region.update", args: {
    ...input, volume: input.volume ? toSpatialVolume(input.volume) : undefined,
  } }, FIT_COMMAND_TIMEOUT_MS) as PointRegionState;
  return jsonResult(compactRegion(region));
})));

mcp.registerTool("export_scene", {
  title: "Export scene geometry",
  description: "Save GLB (textured scan plus CAD, meters/Y up), STEP or STL (CAD, millimeters). Visible scope is the default. All includes hidden geometry; both omit explicit exclusions and reference/diagnostic geometry.",
  inputSchema: {
    format: z.enum(["glb", "step", "stl"]), scope: z.enum(["visible", "all"]).optional(),
    project_file_path: z.string().min(1).optional().describe("New output file under project outputs/"),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
}, input => traceToolCall("export_scene", input, () => safely(async () => jsonResult(await bridge.call({
  type: "scene.export", args: { format: input.format, scope: input.scope ?? "visible", projectFilePath: input.project_file_path },
}, FIT_COMMAND_TIMEOUT_MS)))));

mcp.registerTool(
  "delete_point_region",
  {
    title: "Delete point-cloud region",
    description:
      "Delete one point-cloud region by its stable region ID. Deleting an exclusion region immediately restores its points to future fit evaluations.",
    inputSchema: {
      id: z.string().min(1),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ id }) =>
    traceToolCall("delete_point_region", { id }, () =>
      safely(async () => {
        await bridge.call(
          {
            type: "region.delete",
            args: { id },
          },
          FIT_COMMAND_TIMEOUT_MS,
        );
        return jsonResult({ deleted: id });
      }),
    ),
);

mcp.registerTool(
  "add_shape",
  {
    title: "Add CAD primitive",
    inputSchema: {
      object_id: z.string().trim().min(1).max(80),
      kind: z.enum(["sphere", "box", "cylinder"]),
      position: vec3Schema.optional(),
      radius: positiveNumber.optional(),
      height: positiveNumber.optional(),
      size: positiveVec3Schema.optional(),
      rotation: rotationSchema.optional().describe(
        "Box-only [x, y, z] Euler angles in degrees, XYZ order, active local-to-world rotation",
      ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({
    object_id,
    kind,
    position,
    radius,
    height,
    size,
    rotation,
  }) =>
    traceToolCall(
      "add_shape",
      {
        object_id,
        kind,
        position,
        radius,
        height,
        size,
        rotation,
      },
      () =>
        safely(async () => {
          const { object } = await requireObjectCadScope(
            object_id,
            ["analytic", "composed"],
            undefined,
            "analytic",
          );
          let resolvedPosition = position ? toVec3(position) : undefined;
          let resolvedRotation = rotation ? toVec3(rotation) : undefined;
          const values = { radius, height, size, rotation };
          let parameters: ShapeParameters | undefined;
          let construction: ShapeState["construction"];

          if (kind === "sphere") {
            rejectFields(kind, values, ["height", "size", "rotation"]);
            parameters = radius === undefined ? undefined : { radius };
          } else if (kind === "box") {
            rejectFields(kind, values, ["radius", "height"]);
            parameters =
              size === undefined ? undefined : { size: toVec3(size) };
          } else {
            rejectFields(kind, values, ["size", "rotation"]);
            parameters =
              radius === undefined && height === undefined
                ? undefined
                : {
                    radius: radius ?? 1,
                    height: height ?? 3,
                  };
          }

          const created = await bridge.call({
            type: "shape.add",
            args: {
              kind,
              position: resolvedPosition,
              rotation: resolvedRotation,
              parameters,
              construction,
            },
          });
          const createdId = (created as { id?: unknown })?.id;
          if (typeof createdId !== "string") {
            throw new Error("CADground did not return the new shape ID.");
          }
          try {
            await attachComponentToObject(object, createdId);
          } catch (error) {
            await bridge.call({
              type: "shape.delete",
              args: { id: createdId },
            });
            throw error;
          }
          return jsonResult(objectOwnedResult(created, object_id));
        }),
    ),
);

mcp.registerTool(
  "delete_component",
  {
    title: "Delete CAD component",
    inputSchema: {
      id: z.string().min(1),
      object_id: z.string().trim().min(1).max(80).optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ id, object_id }) =>
    traceToolCall("delete_component", { id, object_id }, () =>
      safely(async () => {
        const scene = await readScene();
        const owners = scene.objects.filter((object) =>
          object.componentIds.includes(id),
        );
        if (object_id) {
          if (owners.length !== 1 || owners[0]!.id !== object_id) {
            throw new Error(
              `Component ${id} is not owned exclusively by ${object_id}.`,
            );
          }
        }
        await bridge.call({
          type: "component.delete",
          args: { id },
        });
        return jsonResult({ deleted: id });
      }),
    ),
);

mcp.registerTool(
  "update_shape",
  {
    title: "Update CAD primitive",
    description:
      "Update a primitive's absolute position, dimensions, and box orientation. Box rotation uses [x, y, z] Euler angles in degrees, XYZ order, active local-to-world. Positions and full dimensions are in scene meters.",
    inputSchema: {
      id: z.string().min(1),
      position: vec3Schema.optional(),
      radius: positiveNumber.optional(),
      height: positiveNumber.optional(),
      size: positiveVec3Schema.optional(),
      rotation: rotationSchema.optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ id, position, radius, height, size, rotation }) =>
    traceToolCall(
      "update_shape",
      { id, position, radius, height, size, rotation },
      () =>
        safely(async () => {
          if (
            position === undefined &&
            radius === undefined &&
            height === undefined &&
            size === undefined &&
            rotation === undefined
          ) {
            throw new Error(
              "Provide a position or at least one dimension to update.",
            );
          }

          const scene = await readScene();
          const shape = findShape(scene, id);
          const values = { radius, height, size, rotation };
          let parameters: ShapeParameters | undefined;
          if (shape.kind === "sphere") {
            rejectFields(shape.kind, values, ["height", "size", "rotation"]);
            parameters = radius === undefined ? undefined : { radius };
          } else if (shape.kind === "box") {
            rejectFields(shape.kind, values, ["radius", "height"]);
            parameters =
              size === undefined ? undefined : { size: toVec3(size) };
          } else {
            rejectFields(shape.kind, values, ["size", "rotation"]);
            const current = shape.parameters as {
              radius: number;
              height: number;
            };
            parameters =
              radius === undefined && height === undefined
                ? undefined
                : {
                    radius: radius ?? current.radius,
                    height: height ?? current.height,
                  };
          }

          return jsonResult(
            await bridge.call({
              type: "shape.update",
              args: {
                id,
                position: position ? toVec3(position) : undefined,
                rotation: rotation ? toVec3(rotation) : undefined,
                parameters,
              },
            }),
          );
        }),
    ),
);

mcp.registerTool(
  "reconstruct_scan_surface_mesh",
  {
    title: "Reconstruct scan surface mesh",
    description:
      "Reconstruct the selected scan surface. Provide object_id and region_id together: triangle-mesh sources preserve eligible original faces, while point-only sources run bounded regional Screened Poisson. Omit both IDs to create a whole-scene reference mesh. Accepted regional output is attached to the object; rejected output remains reference-only. Returns reconstructed meshes in meshes[].",
    inputSchema: {
      object_id: z.string().trim().min(1).max(80).optional(),
      region_id: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Inspect-region ID; omit for a whole-scene reference"),
      name: z.string().trim().min(1).max(120).optional(),
      detail: poissonDetailSchema,
      trim_strength: poissonTrimStrengthSchema,
      boundary_mode: poissonBoundaryModeSchema,
      boundary_padding: poissonBoundaryPaddingSchema,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({
    object_id,
    region_id,
    name,
    detail,
    trim_strength,
    boundary_mode,
    boundary_padding,
  }) =>
    traceToolCall(
      "reconstruct_scan_surface_mesh",
      {
        object_id,
        region_id,
        name,
        scope: region_id ? "object-region" : "scene-reference",
        detail,
        trim_strength,
        boundary_mode,
        boundary_padding,
      },
      () =>
        safely(async () => {
          if (Boolean(region_id) !== Boolean(object_id)) {
            throw new Error(
              "Provide object_id and region_id together, or omit both for a whole-scene reference.",
            );
          }
          const scope =
            object_id && region_id
              ? await requireObjectCadScope(
                  object_id,
                  ["source-topology", "regional-poisson"],
                  region_id,
                )
              : undefined;
          if (scope) {
            const expectedRepresentation =
              scope.scene.pointCloud.topology?.kind === "triangle-mesh"
                ? "source-topology"
                : "regional-poisson";
            if (scope.object.representation !== expectedRepresentation) {
              throw new Error(
                `${object_id} must use ${expectedRepresentation} for this source topology.`,
              );
            }
          }
          const controls = {
            detail,
            trimStrength: trim_strength,
            boundaryMode: boundary_mode,
            boundaryPadding: boundary_padding,
          };
          const result = await bridge.call(
            scope
              ? {
                  type: "region.reconstruct",
                  args: {
                    regionId: region_id!,
                    name,
                    controls,
                  },
                }
              : {
                  type: "poisson.reconstruct",
                  args: { name, controls },
                },
            POISSON_COMMAND_TIMEOUT_MS,
          );
          const mesh = (
            result as {
              mesh?: { id?: unknown; reference?: unknown };
            }
          )?.mesh;
          if (
            scope &&
            typeof mesh?.id === "string" &&
            mesh.reference !== true
          ) {
            const existed = scope.scene.meshes.some(({ id }) => id === mesh.id);
            try {
              await attachComponentToObject(scope.object, mesh.id);
            } catch (error) {
              if (!existed) {
                await bridge.call({
                  type: "mesh.delete",
                  args: { id: mesh.id },
                });
              }
              throw error;
            }
          }
          return jsonResult(scanSurfaceResultForAgent(result, object_id));
        }),
    ),
);

mcp.registerTool(
  "fit_minimum_oriented_box",
  {
    title: "Fit minimum oriented box to point cloud",
    description:
      "Fit one minimum-volume oriented box around selected source points. With object_id alone, uses stored potential-surface IDs; extraction must be ready with at least four points. Inspect get_object extraction evidence before fitting. Supply region_id to use an inspect region assigned to that object via update_object(region_id=...). Planned objects can be assigned composed representation automatically. Omit both IDs to create a whole-scene reference. Returns one mesh with eight vertices and six rectangular faces. Active exclusion regions are removed.",
    inputSchema: {
      object_id: z.string().trim().min(1).max(80).optional(),
      region_id: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Optional inspect-region ID assigned to object_id; defaults point_source to region",
        ),
      name: z.string().trim().min(1).max(120).optional(),
      point_source: reconstructionPointSourceSchema.optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ object_id, region_id, name, point_source }) =>
    traceToolCall(
      "fit_minimum_oriented_box",
      { object_id, region_id, name, point_source },
      () =>
        safely(async () => {
          const input = await pointCloudReconstructionInput({
            objectId: object_id,
            regionId: region_id,
            name,
            allowedRepresentations: ["analytic", "composed"],
            targetRepresentation: "composed",
            pointSource: point_source,
          });
          const result = await runMinimumObb({
            inputPath: input.asset.path,
            artifactRoot: resolve(
              mcpArtifactRootFor(bridge.workspaceId),
              "reconstruction",
            ),
            volume: input.volume,
            exclusions: input.exclusions,
            pointIds: input.workerPointIds,
          });
          await requireReconstructionInputUnchanged(input);
          return jsonResult(
            await addReconstructionMeshes(input, result, "Minimum OBB"),
          );
        }),
    ),
);

mcp.registerTool(
  "fit_mesh_with_fixed_topology",
  {
    title: "Fit mesh with fixed topology to point cloud",
    description:
      "Fit the requested planar mesh topology to source points without changing mesh count, vertex counts, or face connections. Each vertex needs at least three incident faces whose fitted planes define one point. initial_vertices is required for multiple meshes or non-box topology; one eight-vertex six-quad box may omit it. With object_id alone, uses stored extraction IDs; extraction must be ready with at least four points. Inspect get_object extraction evidence first. Supply region_id to use an inspect region assigned via update_object(region_id=...). Planned objects can be assigned composed representation automatically. Omit both IDs for a whole-scene reference. Active exclusion regions are removed.",
    inputSchema: {
      object_id: z.string().trim().min(1).max(80).optional(),
      region_id: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Optional inspect-region ID assigned to object_id; defaults point_source to region",
        ),
      name: z.string().trim().min(1).max(120).optional(),
      point_source: reconstructionPointSourceSchema.optional(),
      meshes: z
        .array(
          z.object({
            vertex_count: z.number().int().min(4).max(MCP_MESH_VERTEX_LIMIT),
            faces: meshFacesSchema.describe(
              "The exact polygon faces to preserve",
            ),
            initial_vertices: meshVerticesSchema
              .optional()
              .describe(
                "Initial absolute XYZ placement; required unless this is the only mesh and has box topology",
              ),
          }),
        )
        .min(1)
        .max(50),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ object_id, region_id, name, point_source, meshes }) =>
    traceToolCall(
      "fit_mesh_with_fixed_topology",
      {
        object_id,
        region_id,
        name,
        point_source,
        mesh_count: meshes.length,
        vertex_counts: meshes.map(({ vertex_count }) => vertex_count),
        face_counts: meshes.map(({ faces }) => faces.length),
      },
      () =>
        safely(async () => {
          let totalVertices = 0;
          let totalFaces = 0;
          const specifications: FixedTopologySpecification[] = meshes.map(
            ({ vertex_count, faces, initial_vertices }) => {
              if (
                initial_vertices &&
                initial_vertices.length !== vertex_count
              ) {
                throw new Error(
                  "Each initial_vertices array must contain exactly vertex_count points.",
                );
              }
              for (const face of faces) {
                for (const index of face) {
                  if (index >= vertex_count) {
                    throw new Error(
                      `Face vertex ${index} is outside 0..${vertex_count - 1}.`,
                    );
                  }
                }
              }
              totalVertices += vertex_count;
              totalFaces += faces.length;
              return {
                vertexCount: vertex_count,
                faces: faces.map((face) => [...face]),
                initialVertices: initial_vertices?.map(toVec3),
              };
            },
          );
          if (
            totalVertices > MCP_MESH_VERTEX_LIMIT ||
            totalFaces > MCP_MESH_FACE_LIMIT
          ) {
            throw new Error(
              `The requested topologies exceed CADground's ${MCP_MESH_VERTEX_LIMIT.toLocaleString()}-vertex or ${MCP_MESH_FACE_LIMIT.toLocaleString()}-face total limit.`,
            );
          }

          const input = await pointCloudReconstructionInput({
            objectId: object_id,
            regionId: region_id,
            name,
            allowedRepresentations: ["analytic", "composed"],
            targetRepresentation: "composed",
            pointSource: point_source,
          });
          const result = await runFixedTopology({
            inputPath: input.asset.path,
            artifactRoot: resolve(
              mcpArtifactRootFor(bridge.workspaceId),
              "reconstruction",
            ),
            volume: input.volume,
            exclusions: input.exclusions,
            pointIds: input.workerPointIds,
            meshes: specifications,
          });
          await requireReconstructionInputUnchanged(input);
          return jsonResult(
            await addReconstructionMeshes(input, result, "Fixed topology"),
          );
        }),
    ),
);

mcp.registerTool(
  "fit_bspline_surface",
  {
    title: "Fit bounded B-spline surface to point cloud",
    description:
      "Fit one editable bounded tensor-product B-spline to an isolated smooth open point-cloud surface. Requires an existing object and its exact inspect-region OBB. control_grid fixes the requested U×V control topology and is never changed silently. tolerance is the maximum accepted p95 source-point-to-surface distance. A rejected fit returns residuals and creates no CAD. This tool never falls back to Poisson or another method.",
    inputSchema: {
      object_id: z.string().trim().min(1).max(80),
      region_id: z.string().trim().min(1),
      point_source: reconstructionPointSourceSchema.optional(),
      control_grid: z
        .array(z.number().int().min(4).max(32))
        .length(2)
        .describe("Exact [U,V] control-point grid; each count is 4..32"),
      tolerance: positiveNumber.describe(
        "Required p95 source-point-to-surface tolerance in scene meters",
      ),
      name: z.string().trim().min(1).max(120).optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ object_id, region_id, point_source, control_grid, tolerance, name }) =>
    traceToolCall(
      "fit_bspline_surface",
      {
        object_id,
        region_id,
        point_source,
        control_grid,
        tolerance,
        name,
      },
      () =>
        safely(async () => {
          const input = await pointCloudReconstructionInput({
            objectId: object_id,
            regionId: region_id,
            name,
            allowedRepresentations: ["analytic", "composed"],
            targetRepresentation: "analytic",
            pointSource: point_source,
          });
          if (!input.object || !input.volume) {
            throw new Error(
              "B-spline fitting requires one object and its inspect-region OBB.",
            );
          }
          const result = await runBsplineSurface({
            inputPath: input.asset.path,
            artifactRoot: resolve(
              mcpArtifactRootFor(bridge.workspaceId),
              "reconstruction",
            ),
            volume: input.volume,
            exclusions: input.exclusions,
            pointIds: input.workerPointIds,
            controlGrid: [control_grid[0]!, control_grid[1]!],
            tolerance,
          });
          await requireReconstructionInputUnchanged(input);
          if (!result.accepted) {
            return jsonResult({
              method: result.method,
              accepted: false,
              objectId: object_id,
              regionId: region_id,
              pointSource: input.pointSource,
              surface: null,
              residuals: result.residuals,
              statistics: result.statistics,
              artifacts: result.artifacts,
              reason: `p95 residual ${result.residuals.p95} exceeds tolerance ${tolerance}.`,
            });
          }
          const created = (await bridge.call({
            type: "surface.add",
            args: {
              kind: "bspline",
              frame: result.surface.frame,
              parameters: result.surface.parameters,
              domain: result.surface.domain,
              reconstruction: {
                method: "bspline-fit",
                objectId: object_id,
                regionId: region_id,
                pointSource: input.pointSource,
                sourcePointIds: input.pointIds ?? [],
                tolerance,
                residuals: result.residuals,
              },
            },
          })) as SurfaceState;
          if (!created?.id) {
            throw new Error("CADground did not return the fitted B-spline ID.");
          }
          try {
            await bridge.call({
              type: "object.update",
              args: {
                id: object_id,
                patch: {
                  componentIds: [
                    ...new Set([...input.object.componentIds, created.id]),
                  ],
                  status: "in-progress",
                },
              },
            });
          } catch (error) {
            await bridge.call({
              type: "surface.delete",
              args: { id: created.id },
            });
            throw error;
          }
          return jsonResult({
            method: result.method,
            accepted: true,
            objectId: object_id,
            regionId: region_id,
            pointSource: input.pointSource,
            surface: created,
            residuals: result.residuals,
            statistics: result.statistics,
            artifacts: result.artifacts,
          });
        }),
    ),
);

mcp.registerTool(
  "add_mesh",
  {
    title: "Add polygon mesh",
    inputSchema: {
      object_id: z.string().trim().min(1).max(80),
      name: z.string().trim().min(1).max(120).optional(),
      vertices: meshVerticesSchema.optional(),
      faces: meshFacesSchema,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({ object_id, name, vertices, faces }) =>
    traceToolCall(
      "add_mesh",
      {
        object_id,
        name,
        vertex_count: vertices?.length,
        face_count: faces.length,
      },
      () =>
        safely(async () => {
          const { object } = await requireObjectCadScope(
            object_id,
            ["composed"],
            undefined,
            "composed",
          );
          if (!vertices) {
            throw new Error("Provide vertices.");
          }
          const resolvedVertices = vertices.map(toVec3);
          const created = await bridge.call({
            type: "mesh.add",
            args: {
              name,
              vertices: resolvedVertices,
              faces: faces.map((face) => [...face]),
            },
          });
          const createdId = (created as { id?: unknown })?.id;
          if (typeof createdId !== "string") {
            throw new Error("CADground did not return the new mesh ID.");
          }
          try {
            await attachComponentToObject(object, createdId);
          } catch (error) {
            await bridge.call({
              type: "mesh.delete",
              args: { id: createdId },
            });
            throw error;
          }
          return jsonResult(objectOwnedResult(created, object_id));
        }),
    ),
);

mcp.registerTool(
  "update_mesh",
  {
    title: "Update polygon mesh",
    description:
      "Update a polygon mesh while preserving its stable ID. Supply a new name, vertices, faces, or any combination. When vertex indices change, send vertices and faces together.",
    inputSchema: {
      id: z.string().min(1),
      name: z.string().trim().min(1).max(120).optional(),
      vertices: meshVerticesSchema.optional(),
      faces: meshFacesSchema.optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ id, name, vertices, faces }) =>
    traceToolCall(
      "update_mesh",
      {
        id,
        name,
        vertex_count: vertices?.length,
        face_count: faces?.length,
      },
      () =>
        safely(async () => {
          if (
            name === undefined &&
            vertices === undefined &&
            faces === undefined
          ) {
            throw new Error("Provide a name, vertices, or faces to update.");
          }
          return jsonResult(
            meshMutationResultForAgent(
              await bridge.call({
                type: "mesh.update",
                args: {
                  id,
                  name,
                  vertices: vertices?.map(toVec3),
                  faces: faces?.map((face) => [...face]),
                },
              }),
            ),
          );
        }),
    ),
);

mcp.registerTool(
  "add_surface",
  {
    title: "Add bounded analytic surface",
    description:
      "Add a named finite analytic surface. Origin is in world meters; rotation maps the local frame to world coordinates using XYZ Euler degrees. A plane lies in local XY (U/V), with normal +Z, and accepts a rectangular domain or outer_loop with true hole_loops. Plane U/V and loops are in local meters; loops close implicitly and remain analytic faces in STEP. Cylinder U is radians around local Z and V is axial meters; sphere U/V are longitude/latitude radians. Omit name to keep the generated name.",
    inputSchema: {
      object_id: z.string().trim().min(1).max(80),
      name: z.string().trim().min(1).max(120).optional(),
      kind: z.enum(["plane", "cylinder", "sphere"]),
      origin: vec3Schema.optional(),
      rotation: rotationSchema.optional(),
      radius: positiveNumber.optional(),
      u_domain: vec2Schema
        .optional()
        .describe("[minimum, maximum] finite U interval: plane meters, cylinder/sphere radians"),
      v_domain: vec2Schema
        .optional()
        .describe("[minimum, maximum] finite V interval: plane/cylinder meters, sphere radians"),
      outer_loop: planarLoopSchema
        .optional()
        .describe(
          "Plane outer boundary as ordered local [u, v] vertices in meters",
        ),
      hole_loops: z
        .array(planarLoopSchema)
        .max(1_000)
        .optional()
        .describe(
          "Plane opening boundaries as local [u, v] loops; requires outer_loop",
        ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  ({
    object_id,
    name,
    kind,
    origin,
    rotation,
    radius,
    u_domain,
    v_domain,
    outer_loop,
    hole_loops,
  }) =>
    traceToolCall(
      "add_surface",
      {
        object_id,
        name,
        kind,
        origin,
        rotation,
        radius,
        u_domain,
        v_domain,
        outer_loop,
        hole_loops,
      },
      () =>
        safely(async () => {
          const { object } = await requireObjectCadScope(
            object_id,
            ["analytic", "composed"],
            undefined,
            "analytic",
          );
          if (kind === "plane" && radius !== undefined) {
            throw new Error("Plane surfaces do not use radius.");
          }
          const parameters: SurfaceParameters | undefined =
            kind === "plane" || radius === undefined ? undefined : { radius };
          const frame =
            origin || rotation
              ? {
                  origin: origin ? toVec3(origin) : undefined,
                  rotation: rotation ? toVec3(rotation) : undefined,
                }
              : undefined;
          const domain = optionalSurfaceDomain(u_domain, v_domain);
          const boundary = optionalPlanarBoundary(outer_loop, hole_loops);
          if (boundary && kind !== "plane") {
            throw new Error(
              "Only plane surfaces support outer_loop and hole_loops.",
            );
          }
          if (boundary && domain) {
            throw new Error(
              "Provide either u_domain/v_domain or outer_loop/hole_loops, not both.",
            );
          }
          const created = await bridge.call({
            type: "surface.add",
            args: {
              kind,
              name,
              frame,
              parameters,
              domain,
              boundary,
            },
          });
          const createdId = (created as { id?: unknown })?.id;
          if (typeof createdId !== "string") {
            throw new Error("CADground did not return the new surface ID.");
          }
          try {
            await attachComponentToObject(object, createdId);
          } catch (error) {
            await bridge.call({
              type: "surface.delete",
              args: { id: createdId },
            });
            throw error;
          }
          return jsonResult(objectOwnedResult(created, object_id));
        }),
    ),
);

mcp.registerTool(
  "update_surface",
  {
    title: "Update analytic surface",
    description:
      "Update a surface's absolute world-space origin in meters, active local-to-world XYZ Euler rotation in degrees, or support radius in meters while preserving its stable ID. Use trim_surface to change its finite domain or planar boundary loops.",
    inputSchema: {
      id: z.string().min(1),
      origin: vec3Schema.optional(),
      rotation: rotationSchema.optional(),
      radius: positiveNumber.optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ id, origin, rotation, radius }) =>
    traceToolCall("update_surface", { id, origin, rotation, radius }, () =>
      safely(async () => {
        if (
          origin === undefined &&
          rotation === undefined &&
          radius === undefined
        ) {
          throw new Error("Provide an origin, rotation, or radius to update.");
        }
        const scene = await readScene();
        const surface = findSurface(scene, id);
        if (surface.kind === "plane" && radius !== undefined) {
          throw new Error("Plane surfaces do not use radius.");
        }

        return jsonResult(
          await bridge.call({
            type: "surface.update",
            args: {
              id,
              frame:
                origin || rotation
                  ? {
                      origin: origin ? toVec3(origin) : undefined,
                      rotation: rotation ? toVec3(rotation) : undefined,
                    }
                  : undefined,
              parameters: radius === undefined ? undefined : { radius },
            },
          }),
        );
      }),
    ),
);

mcp.registerTool(
  "trim_surface",
  {
    title: "Trim analytic surface",
    description:
      "Replace a surface patch’s finite trim. Use u_domain with v_domain for a rectangle, or use outer_loop with optional hole_loops for a plane with real openings. Plane loop coordinates are local [u, v] meters and implicitly closed. Cylinder U is radians and V is axial meters; sphere U/V are longitude/latitude radians.",
    inputSchema: {
      id: z.string().min(1),
      u_domain: vec2Schema
        .optional()
        .describe("[minimum, maximum] U interval"),
      v_domain: vec2Schema
        .optional()
        .describe("[minimum, maximum] V interval"),
      outer_loop: planarLoopSchema
        .optional()
        .describe(
          "Plane outer boundary as ordered local [u, v] vertices in meters",
        ),
      hole_loops: z
        .array(planarLoopSchema)
        .max(1_000)
        .optional()
        .describe(
          "Plane opening boundaries as local [u, v] loops; requires outer_loop",
        ),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  ({ id, u_domain, v_domain, outer_loop, hole_loops }) =>
    traceToolCall(
      "trim_surface",
      { id, u_domain, v_domain, outer_loop, hole_loops },
      () =>
        safely(async () => {
          const domain = optionalSurfaceDomain(u_domain, v_domain);
          const boundary = optionalPlanarBoundary(outer_loop, hole_loops);
          if ((domain === undefined) === (boundary === undefined)) {
            throw new Error(
              "Provide exactly one u_domain/v_domain pair or outer_loop/hole_loops trim.",
            );
          }
          return jsonResult(
            await bridge.call({
              type: "surface.trim",
              args: {
                id,
                domain,
                boundary,
              },
            }),
          );
        }),
    ),
);

const transport = new StdioServerTransport();
let shuttingDown = false;

const shutdown = async (): Promise<void> => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await Promise.allSettled([mcp.close(), bridge.stop()]);
};

transport.onclose = () => {
  void shutdown();
};
transport.onerror = (error) => {
  console.error("[CADground MCP] stdio transport error:", error);
};

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});

try {
  await mcp.connect(transport);
  console.error(
    `[CADground MCP] ready; shared session hub at ${bridge.origin} will be checked on the first tool call`,
  );
} catch (error) {
  console.error("[CADground MCP] failed to start:", error);
  await shutdown();
  process.exitCode = 1;
}
