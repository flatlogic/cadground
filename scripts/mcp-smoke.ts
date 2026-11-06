import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SpatialVolume, Vec3 } from "../src/core/types";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--import", "tsx", "src/mcp/server.ts"],
  cwd: projectRoot,
  env: {
    ...getDefaultEnvironment(),
    ...(process.env.CADGROUND_WORKSPACE_ID
      ? {
          CADGROUND_WORKSPACE_ID:
            process.env.CADGROUND_WORKSPACE_ID,
        }
      : {}),
  },
  stderr: "inherit",
});
const client = new Client({
  name: "cadground-smoke-test",
  version: "0.1.0",
});
const smokeObjectId = "mcp-smoke-assembly";
let cleanupObjectId: string | undefined;
let cleanupDroneId: string | undefined;
let cleanupRegionId: string | undefined;

const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const textOf = (result: CallToolResult): string =>
  result.content.find((item) => item.type === "text")?.text ?? "";

const call = async (
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallToolResult> => {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(`${name}: ${textOf(result)}`);
  }
  return result;
};

const expectError = async (
  name: string,
  args: Record<string, unknown>,
  expected: string,
): Promise<void> => {
  try {
    await call(name, args);
  } catch (error) {
    if (error instanceof Error && error.message.includes(expected)) {
      return;
    }
    throw error;
  }
  throw new Error(`${name} unexpectedly accepted invalid input.`);
};

const waitForBrowser = async (): Promise<CallToolResult> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await call("get_scene_state");
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }
  throw lastError;
};

try {
  await client.connect(transport);
  const tools = await client.listTools();
  const toolNames = new Set(tools.tools.map(({ name }) => name));
  for (const required of [
    "list_objects",
    "get_object",
    "create_object",
    "update_object",
    "delete_object",
    "update_component",
    "delete_component",
    "move_object",
    "reconstruct_scan_surface_mesh",
    "fit_minimum_oriented_box",
    "fit_mesh_with_fixed_topology",
    "fit_bspline_surface",
    "pick",
    "pick_nearest_visible",
    "measure",
  ]) {
    if (!toolNames.has(required)) {
      throw new Error(`MCP tool list is missing ${required}.`);
    }
  }
  for (const retired of [
    "set_scene_inventory",
    "list_inventory_items",
    "reconstruct_region",
    "poisson_reconstruct",
    "delete_shape",
    "delete_surface",
    "delete_mesh",
    "pick_object",
    "reconstruct_mesh",
    "fit_minimum_obb",
    "fit_fixed_topology_mesh",
    "reconstruct_polyfit_mesh",
    "get_polyfit_mesh_result",
    "start_piecewise_planar_mesh_reconstruction",
    "get_piecewise_planar_mesh_result",
    "get_validation_state",
    "capture_registration_set",
    "record_registration_review",
    "record_relationship_review",
    "check_intersections",
    "exclude_point_region",
    "set_point_region_mode",
    "cut_shape",
    "clear_shape_cut",
  ]) {
    if (toolNames.has(retired)) {
      throw new Error(`MCP tool list still exposes retired tool ${retired}.`);
    }
  }
  const createObjectSchema = tools.tools.find(
    ({ name }) => name === "create_object",
  )?.inputSchema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  const createObjectFields = [
    "id",
    "name",
    "class",
    "object_description",
    "discovery_picture_ids",
  ];
  for (const field of createObjectFields) {
    if (!(field in (createObjectSchema.properties ?? {}))) {
      throw new Error(
        `create_object input schema is missing ${field}.`,
      );
    }
  }
  if ("approximate_bounds" in (createObjectSchema.properties ?? {})) {
    throw new Error(
      "create_object must derive bounds from discovery pictures.",
    );
  }
  const updateObjectSchema = tools.tools.find(
    ({ name }) => name === "update_object",
  )?.inputSchema as { properties?: Record<string, unknown> };
  if (
    "discovery_picture_ids" in (updateObjectSchema.properties ?? {})
  ) {
    throw new Error(
      "update_object still exposes immutable atlas-picture membership.",
    );
  }
  if (
    createObjectSchema.required?.some(
      (field) => !createObjectFields.includes(field),
    )
  ) {
    throw new Error(
      "create_object requires an unexpected agent-supplied field.",
    );
  }
  for (const name of [
    "reconstruct_scan_surface_mesh",
    "fit_minimum_oriented_box",
    "fit_mesh_with_fixed_topology",
    "fit_bspline_surface",
  ]) {
    const schema = tools.tools.find((tool) => tool.name === name)
      ?.inputSchema as {
      properties?: Record<string, unknown>;
    };
    for (const commonField of ["object_id", "region_id", "name"]) {
      if (!(commonField in (schema.properties ?? {}))) {
        throw new Error(
          `${name} input schema is missing ${commonField}.`,
        );
      }
    }
  }
  const initialScene = await waitForBrowser();
  const staleObjects = JSON.parse(
    textOf(await call("list_objects", { query: "smoke assembly" })),
  ) as {
    objects?: Array<{
      id: string;
      assignedDroneId?: string;
      regionId?: string;
    }>;
  };
  const staleSmokeIds = new Set([smokeObjectId, "smoke-assembly"]);
  for (const stale of staleObjects.objects ?? []) {
    if (!staleSmokeIds.has(stale.id)) {
      continue;
    }
    await call("delete_object", { id: stale.id });
    if (stale.assignedDroneId) {
      await call("delete_drone", { drone_id: stale.assignedDroneId });
    }
    if (stale.regionId) {
      await call("delete_point_region", { id: stale.regionId });
    }
  }
  const initialState = JSON.parse(textOf(initialScene)) as {
    pointCloud?: {
      pointCount?: number;
      volume?: SpatialVolume;
    };
  };
  const moved = await call("move_camera", {
    forward: 0.25,
    right: -0.1,
    up: 0.05,
  });
  const movedPose = JSON.parse(textOf(moved)) as {
    camera?: { position?: unknown; orientation?: unknown };
    coordinates?: { units?: string; upAxis?: string };
  };
  if (
    !Array.isArray(movedPose.camera?.position) ||
    !Array.isArray(movedPose.camera?.orientation) ||
    movedPose.coordinates?.units !== "meters" ||
    movedPose.coordinates.upAxis !== "Z"
  ) {
    throw new Error("move_camera did not return a full coordinate-bearing pose.");
  }
  await call("rotate_camera", { yaw: 3, pitch: -2 });
  await call("look_at", { target: [0, 0, 0] });
  await call("set_visibility", {
    point_cloud: true,
    cad: false,
    residual_heatmap: false,
  });
  const cloudVolume = initialState.pointCloud?.volume;
  if (!cloudVolume) {
    throw new Error("get_scene_state did not return the point-cloud OBB.");
  }
  const addedRegion = await call("add_point_region", {
    volume: {
      kind: "obb",
      center: cloudVolume.center,
      axes: cloudVolume.axes,
      half_extents: cloudVolume.halfExtents,
    },
  });
  const region = JSON.parse(textOf(addedRegion)) as {
    id: string;
    sourcePointCount: number;
    eligiblePointCount: number;
  };
  cleanupRegionId = region.id;
  if (
    region.sourcePointCount !== initialState.pointCloud.pointCount ||
    region.eligiblePointCount !== initialState.pointCloud.pointCount
  ) {
    throw new Error("The full-cloud point region has the wrong point count.");
  }
  const focusDrone = JSON.parse(
    textOf(await call("spawn_drone", { name: "Focus smoke drone" })),
  ) as { id: string };
  cleanupDroneId = focusDrone.id;
  const discoveryPicture = JSON.parse(
    textOf(
      await call("take_picture", {
        drone_id: focusDrone.id,
      }),
    ),
  ) as { pictureId?: string };
  if (!discoveryPicture.pictureId) {
    throw new Error(
      "Smoke object discovery picture has no stable picture ID.",
    );
  }
  await call("create_object", {
    id: smokeObjectId,
    name: "Smoke assembly",
    class: "structure",
    object_description:
      "the complete point-cloud subject visible in the smoke-test discovery picture",
    discovery_picture_ids: [discoveryPicture.pictureId],
  });
  cleanupObjectId = smokeObjectId;
  const createdObject = await call("get_object", { id: smokeObjectId });
  if (!createdObject.content.some((item) => item.type === "image")) {
    throw new Error(
      "get_object did not return its clean reusable atlas picture inline.",
    );
  }
  await call("update_object", {
    id: smokeObjectId,
    representation: "composed",
    assigned_drone_id: focusDrone.id,
    region_id: region.id,
  });
  await call("set_visibility", {
    point_cloud: true,
    cad: true,
    residual_heatmap: false,
  });

  await expectError(
    "fit_minimum_oriented_box",
    { region_id: region.id },
    "requires object_id",
  );
  await expectError(
    "fit_minimum_oriented_box",
    { object_id: smokeObjectId },
    "atlas evidence passes or the detailed region workflow",
  );

  const globalBox = JSON.parse(
    textOf(
      await call("fit_minimum_oriented_box", {
        name: "Whole-scene OBB smoke reference",
      }),
    ),
  ) as {
    scope?: string;
    objectId?: string;
    regionId?: string;
    meshes?: Array<{
      id?: string;
      reference?: boolean;
      vertexCount?: number;
      faceCount?: number;
    }>;
  };
  if (
    globalBox.scope !== "scene-reference" ||
    globalBox.objectId !== undefined ||
    globalBox.regionId !== undefined ||
    globalBox.meshes?.length !== 1 ||
    globalBox.meshes[0]?.reference !== true ||
    globalBox.meshes[0]?.vertexCount !== 8 ||
    globalBox.meshes[0]?.faceCount !== 6 ||
    !globalBox.meshes[0]?.id
  ) {
    throw new Error(
      "Whole-scene oriented-box reconstruction did not return one reference mesh.",
    );
  }
  await call("update_component", {
    id: globalBox.meshes[0].id,
    name: "Updated whole-scene OBB smoke reference",
    visible: false,
  });
  await call("delete_component", { id: globalBox.meshes[0].id });

  const boxFaces = [
    [0, 3, 2, 1],
    [4, 5, 6, 7],
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
  ];
  await expectError(
    "fit_mesh_with_fixed_topology",
    {
      object_id: smokeObjectId,
      region_id: region.id,
      name: "Premature fixed-topology MCP smoke mesh",
      meshes: [{ vertex_count: 8, faces: boxFaces }],
    },
    "atlas evidence passes or the detailed region workflow",
  );
  await expectError(
    "fit_bspline_surface",
    {
      object_id: smokeObjectId,
      region_id: region.id,
      control_grid: [4, 4],
      tolerance: 0.03,
      name: "Premature B-spline MCP smoke surface",
    },
    "atlas evidence passes or the detailed region workflow",
  );
  const fixedTopology = JSON.parse(
    textOf(
      await call("fit_mesh_with_fixed_topology", {
        name: "Whole-scene fixed-topology MCP smoke reference",
        meshes: [
          {
            vertex_count: 8,
            faces: boxFaces,
          },
        ],
      }),
    ),
  ) as {
    method?: string;
    scope?: string;
    objectId?: string;
    regionId?: string;
    meshes?: Array<{
      id?: string;
      reference?: boolean;
      vertexCount?: number;
      faceCount?: number;
    }>;
    statistics?: unknown;
    warnings?: unknown[];
  };
  const fixedTopologyMeshId = fixedTopology.meshes?.[0]?.id;
  if (
    fixedTopology.method !== "fixed-topology" ||
    fixedTopology.scope !== "scene-reference" ||
    fixedTopology.objectId !== undefined ||
    fixedTopology.regionId !== undefined ||
    fixedTopology.meshes?.length !== 1 ||
    !fixedTopologyMeshId ||
    fixedTopology.meshes[0]?.reference !== true ||
    fixedTopology.meshes[0]?.vertexCount !== 8 ||
    fixedTopology.meshes[0]?.faceCount !== 6 ||
    !fixedTopology.statistics ||
    !Array.isArray(fixedTopology.warnings)
  ) {
    throw new Error(
      "Fixed-topology reconstruction did not return the common scene-reference contract.",
    );
  }
  await call("update_mesh", {
    id: fixedTopologyMeshId,
    name: "Updated fixed-topology smoke reference",
  });
  await call("delete_component", { id: fixedTopologyMeshId });
  const focusedDrone = JSON.parse(
    textOf(
      await call("set_focus", {
        drone_id: focusDrone.id,
        region_id: region.id,
        object_ids: [smokeObjectId],
      }),
    ),
  ) as {
    id?: string;
    focus?: {
      regionId?: string;
      objectIds?: string[];
    };
  };
  if (
    focusedDrone.id !== focusDrone.id ||
    focusedDrone.focus?.regionId !== region.id ||
    focusedDrone.focus.objectIds?.length !== 1 ||
    focusedDrone.focus.objectIds[0] !== smokeObjectId
  ) {
    throw new Error("set_focus did not return the targeted drone scope.");
  }
  await call("set_visibility", {
    point_cloud: true,
    cad: false,
    residual_heatmap: false,
  });
  const cloudOnlyPicture = JSON.parse(
    textOf(
      await call("take_picture", {
        drone_id: focusDrone.id,
        include_samples: true,
        sample_limit: 64,
        show_region_bounds: {
          region_ids: [region.id],
          include_active_focus: true,
        },
      }),
    ),
  ) as {
    pictureId?: string;
    visibleObjects?: Array<{
      id: string;
      kind: string;
      screenCenter: [number, number];
      screenBounds: {
        min: [number, number];
        max: [number, number];
      };
    }>;
    geometry?: {
      sampleCount?: number;
      sample?: Array<{
        pointId: number;
        pixel: [number, number];
        worldPoint: Vec3;
      }>;
      scenePoints?: {
        id?: string;
        path?: string;
        pointCount?: number;
        scope?: string;
      };
      visiblePoints?: {
        path?: string;
        pointCount?: number;
        scope?: string;
        subsetOf?: string;
      };
    };
    regionBoundsImage?: {
      path?: string;
      regionBounds?: Array<{
        id?: string;
        sourcePointCount?: number;
        eligiblePointCount?: number;
        estimatedPointSpacing?: number;
        corners?: unknown[];
        boundaryCrossing?: unknown[];
      }>;
    };
  };
  const cloudObservation = cloudOnlyPicture.visibleObjects?.find(
    ({ kind }) => kind === "point-cloud",
  );
  const pointSample = cloudOnlyPicture.geometry?.sample;
  if (
    !cloudOnlyPicture.pictureId ||
    !cloudObservation ||
    !pointSample ||
    pointSample.length < 2 ||
    pointSample.length > 64 ||
    !Number.isInteger(cloudOnlyPicture.geometry?.sampleCount) ||
    cloudOnlyPicture.geometry.sampleCount < pointSample.length ||
    !cloudOnlyPicture.geometry?.scenePoints?.path ||
    !cloudOnlyPicture.geometry.visiblePoints?.path ||
    !existsSync(cloudOnlyPicture.geometry.scenePoints.path) ||
    !existsSync(cloudOnlyPicture.geometry.visiblePoints.path) ||
    cloudOnlyPicture.geometry.scenePoints.scope !==
      "complete-active-scene" ||
    cloudOnlyPicture.geometry.visiblePoints.scope !==
      "picture-visible-subset" ||
    cloudOnlyPicture.geometry.visiblePoints.subsetOf !==
      cloudOnlyPicture.geometry.scenePoints.id ||
    !cloudOnlyPicture.regionBoundsImage?.path ||
    cloudOnlyPicture.regionBoundsImage.regionBounds?.[0]?.id !== region.id ||
    !Number.isFinite(
      cloudOnlyPicture.regionBoundsImage.regionBounds[0]
        ?.estimatedPointSpacing,
    ) ||
    cloudOnlyPicture.regionBoundsImage.regionBounds[0]?.corners?.length !== 8 ||
    cloudOnlyPicture.regionBoundsImage.regionBounds[0]?.boundaryCrossing
      ?.length !== 6
  ) {
    throw new Error(
      "Cloud-only picture did not expose exact point geometry assets.",
    );
  }
  const firstSample = pointSample[0]!;
  const secondSample = pointSample.at(-1)!;
  const cloudAnchor = JSON.parse(
    textOf(
      await call("pick", {
        picture_id: cloudOnlyPicture.pictureId,
        x: firstSample.pixel[0],
        y: firstSample.pixel[1],
      }),
    ),
  ) as {
    kind?: string;
    pointId?: number;
    worldPoint?: unknown;
    cameraPoint?: unknown;
    depth?: number;
  };
  if (
    cloudAnchor.kind !== "point-cloud" ||
    cloudAnchor.pointId !== firstSample.pointId ||
    !Array.isArray(cloudAnchor.worldPoint) ||
    cloudAnchor.worldPoint.length !== 3 ||
    !Array.isArray(cloudAnchor.cameraPoint) ||
    !Number.isFinite(cloudAnchor.depth)
  ) {
    throw new Error(
      "pick did not return an exact cloud point.",
    );
  }
  const nearestVisible = JSON.parse(
    textOf(
      await call("pick_nearest_visible", {
        picture_id: cloudOnlyPicture.pictureId,
      }),
    ),
  ) as {
    pointId?: number;
    pixel?: unknown;
    worldPoint?: unknown;
    cameraPoint?: unknown;
    depth?: number;
    cameraDistance?: number;
  };
  if (
    !Number.isInteger(nearestVisible.pointId) ||
    !Array.isArray(nearestVisible.pixel) ||
    !Array.isArray(nearestVisible.worldPoint) ||
    !Array.isArray(nearestVisible.cameraPoint) ||
    !Number.isFinite(nearestVisible.depth) ||
    !Number.isFinite(nearestVisible.cameraDistance)
  ) {
    throw new Error(
      "pick_nearest_visible did not return exact deterministic geometry.",
    );
  }
  const measurement = JSON.parse(
    textOf(
      await call("measure", {
        anchors: [
          {
            picture_id: cloudOnlyPicture.pictureId,
            pixel: firstSample.pixel,
          },
          {
            picture_id: cloudOnlyPicture.pictureId,
            pixel: secondSample.pixel,
          },
        ],
      }),
    ),
  ) as {
    firstSegment?: {
      distance?: number;
      delta?: unknown;
    };
  };
  if (
    !Number.isFinite(measurement.firstSegment?.distance) ||
    !Array.isArray(measurement.firstSegment?.delta)
  ) {
    throw new Error("measure did not return an exact 3D segment.");
  }
  await call("set_visibility", {
    point_cloud: true,
    cad: true,
    residual_heatmap: false,
  });
  const picture = await call("take_picture", {
    drone_id: focusDrone.id,
    include_image: true,
    annotate: true,
  });
  const pictureMetadata = JSON.parse(textOf(picture)) as {
    pictureId?: string;
    path?: string;
    uri?: string;
    width?: number;
    height?: number;
    fieldOfViewDegrees?: number;
    camera?: { position?: unknown; orientation?: unknown };
    coordinates?: { units?: string; upAxis?: string };
    modelRevision?: number;
    visibility?: { pointCloud?: boolean; cad?: boolean };
    activeScene?: { source?: { id?: string }; pointCloud?: { name?: string } };
    visibleObjects?: Array<{
      id: string;
      screenCenter: [number, number];
    }>;
    annotationLegend?: Array<{ label: string; id: string }>;
    annotatedImage?: { path?: string; uri?: string };
    focus?: { regionId?: string };
    geometry?: {
      sampleCount?: number;
      sample?: unknown;
    };
  };
  if (
    !pictureMetadata.pictureId ||
    !pictureMetadata.path ||
    !pictureMetadata.uri ||
    pictureMetadata.width !== 1280 ||
    pictureMetadata.height !== 720 ||
    pictureMetadata.fieldOfViewDegrees !== 55 ||
    !Array.isArray(pictureMetadata.camera?.position) ||
    !Array.isArray(pictureMetadata.camera?.orientation) ||
    !Number.isInteger(pictureMetadata.modelRevision) ||
    pictureMetadata.visibility?.pointCloud !== true ||
    pictureMetadata.visibility.cad !== true ||
    pictureMetadata.coordinates?.units !== "meters" ||
    pictureMetadata.coordinates.upAxis !== "Z" ||
    !pictureMetadata.activeScene?.source?.id ||
    !pictureMetadata.activeScene.pointCloud?.name ||
    !pictureMetadata.visibleObjects?.length ||
    !pictureMetadata.annotationLegend?.length ||
    !pictureMetadata.annotatedImage?.path ||
    !pictureMetadata.annotatedImage.uri ||
    pictureMetadata.focus?.regionId !== region.id ||
    !Number.isInteger(pictureMetadata.geometry?.sampleCount) ||
    pictureMetadata.geometry.sample !== undefined ||
    textOf(picture).length >= 100_000
  ) {
    throw new Error("take_picture metadata is incomplete.");
  }
  let mixedPicturePickRejected = false;
  try {
    await call("pick", {
      picture_id: pictureMetadata.pictureId,
      x: firstSample.pixel[0],
      y: firstSample.pixel[1],
    });
  } catch (error) {
    mixedPicturePickRejected =
      error instanceof Error &&
      error.message.includes("cloud-only picture");
  }
  if (!mixedPicturePickRejected) {
    throw new Error(
      "pick accepted a mixed CAD/cloud picture instead of requiring exact cloud-only evidence.",
    );
  }
  const imageLink = picture.content.find(
    (item) => item.type === "resource_link",
  );
  const inlineImage = picture.content.some((item) => item.type === "image");

  const clearedFocus = JSON.parse(
    textOf(await call("clear_focus", { drone_id: focusDrone.id })),
  ) as { focus?: unknown };
  if (clearedFocus.focus !== undefined) {
    throw new Error("clear_focus did not restore the full scene.");
  }
  await call("delete_object", { id: smokeObjectId });
  cleanupObjectId = undefined;
  await call("delete_drone", { drone_id: focusDrone.id });
  cleanupDroneId = undefined;
  await call("delete_point_region", { id: region.id });
  cleanupRegionId = undefined;
  await call("reset_camera");
  const finalScene = await call("get_scene_state");

  console.log(
    JSON.stringify(
      {
        tools: tools.tools.map((tool) => tool.name),
        capture:
          imageLink?.type === "resource_link" ? imageLink.uri : "missing",
        captureMetadata: {
          ...pictureMetadata,
          geometry: undefined,
        },
        inlineImage,
        measurement,
        pointGeometry: {
          sampleCount: cloudOnlyPicture.geometry.sampleCount,
          returnedSampleCount:
            cloudOnlyPicture.geometry.sample?.length,
          scenePoints: cloudOnlyPicture.geometry.scenePoints,
          visiblePoints: cloudOnlyPicture.geometry.visiblePoints,
        },
        compactPictureCharacters: textOf(picture).length,
        pointRegion: region,
        cloudAnchor,
        nearestVisible,
        validation,
        initialPointCloud: (
          JSON.parse(textOf(initialScene)) as {
            pointCloud?: unknown;
          }
        ).pointCloud,
        finalScene: JSON.parse(textOf(finalScene)),
      },
      null,
      2,
    ),
  );
} finally {
  if (cleanupObjectId) {
    await call("delete_object", { id: cleanupObjectId }).catch(() => undefined);
  }
  if (cleanupDroneId) {
    await call("delete_drone", { drone_id: cleanupDroneId }).catch(
      () => undefined,
    );
  }
  if (cleanupRegionId) {
    await call("delete_point_region", { id: cleanupRegionId }).catch(
      () => undefined,
    );
  }
  await call("set_visibility", {
    residual_heatmap: false,
  }).catch(() => undefined);
  await client.close();
}
