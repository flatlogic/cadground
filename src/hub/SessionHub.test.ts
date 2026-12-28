import { CODEX_MODEL_CATALOG_ARGS } from "../codex/modelCatalog";
import { type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BrowserSceneDocument,
  BrowserScenePatchDocument,
  HubBrowserMessage,
  PotentialSurfaceExtractionResult,
  ReconstructionRunState,
} from "../bridge/protocol";
import { BROWSER_PROTOCOL_VERSION } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type {
  CameraCapture,
  FitStatistics,
  ObbVolume,
  ObjectMeasurementEvidence,
  ObjectOrthogonalFinalEvidence,
  ObjectReconstructionEvidence,
  SceneObjectState,
  Vec3,
} from "../core/types";
import type {
  ObjectSurfaceExtractionInput,
  ObjectSurfaceExtractionOutput,
  ObjectSurfaceExtractor,
} from "../extraction/objectSurfaceExtraction";
import {
  parseSceneExport,
  serializeSceneExport,
} from "../persistence/sceneExchange";
import { objectGeometrySignature } from "../validation/objectGeometrySignature";
import { SessionHub } from "./SessionHub";
import { meshTopologyKey, maskFromIds } from "../geometry/regionMembership";
import { encodePointRegionMask } from "../geometry/pointRegionMask";

const identityVolume = (
  min: Vec3,
  max: Vec3,
): ObbVolume => ({
  kind: "obb",
  center: [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  halfExtents: [
    (max[0] - min[0]) / 2,
    (max[1] - min[1]) / 2,
    (max[2] - min[2]) / 2,
  ],
});

const visiblePointPly = (
  points: Array<{ id: number; point: Vec3; pixel: [number, number] }>,
): Buffer => {
  const header = Buffer.from(
    `ply
format binary_little_endian 1.0
element vertex ${points.length}
property float x
property float y
property float z
property float camera_x
property float camera_y
property float camera_z
property float pixel_x
property float pixel_y
property float depth
property float camera_distance
property uint point_id
property uchar red
property uchar green
property uchar blue
end_header
`,
    "ascii",
  );
  const records = Buffer.alloc(points.length * 47);
  points.forEach((point, index) => {
    const offset = index * 47;
    records.writeFloatLE(point.point[0], offset);
    records.writeFloatLE(point.point[1], offset + 4);
    records.writeFloatLE(point.point[2], offset + 8);
    records.writeFloatLE(point.pixel[0], offset + 24);
    records.writeFloatLE(point.pixel[1], offset + 28);
    records.writeUInt32LE(point.id, offset + 40);
  });
  return Buffer.concat([header, records]);
};

const openSocket = (url: string): Promise<WebSocket> =>
  new Promise((resolveOpen, rejectOpen) => {
    const socket = new WebSocket(url);
    let revision = 0;
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.session) revision = message.session.revision;
      if (message.kind === "session.patch" || message.kind === "scene.saved" || message.kind === "scene.saveFailed") revision = message.revision;
    });
    const send = socket.send.bind(socket);
    socket.send = ((raw: string) => {
      const message = JSON.parse(raw);
      if (message.kind === "scene.publish" || message.kind === "scene.patch") {
        message.baseRevision = revision;
      }
      send(JSON.stringify(message));
    }) as typeof socket.send;
    socket.once("open", () => resolveOpen(socket));
    socket.once("error", rejectOpen);
  });

const nextMessage = <K extends HubBrowserMessage["kind"]>(
  socket: WebSocket,
  kind: K,
): Promise<Extract<HubBrowserMessage, { kind: K }>> =>
  new Promise((resolveMessage, rejectMessage) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      rejectMessage(new Error(`Timed out waiting for ${kind}.`));
    }, 2_000);
    const onMessage = (data: WebSocket.RawData): void => {
      const message = JSON.parse(data.toString()) as HubBrowserMessage;
      if (message.kind !== kind) {
        return;
      }
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolveMessage(
        message as Extract<HubBrowserMessage, { kind: K }>,
      );
    };
    socket.on("message", onMessage);
  });

const publishAndRespond = (
  socket: WebSocket,
  pageId: string,
  id: string,
  result: unknown,
  document: BrowserSceneDocument,
): void => {
  socket.send(
    JSON.stringify({
      kind: "scene.publish",
      pageId,
      document,
    }),
  );
  socket.send(
    JSON.stringify({
      kind: "response",
      id,
      ok: true,
      result,
    }),
  );
};

const patchFor = (
  document: BrowserSceneDocument,
): BrowserScenePatchDocument => ({
  source: structuredClone(document.source),
  scene: {
    ...structuredClone({
      ...document.scene,
      meshes: undefined,
    }),
    meshes: document.scene.meshes.map(
      ({ vertices, faces, ...mesh }) => ({
        ...mesh,
        vertexCount: vertices.length,
        faceCount: faces.length,
      }),
    ),
  },
});

const documentFor = (
  sceneId: string,
  name: string,
): BrowserSceneDocument => ({
  source: {
    kind: "builtin",
    id: sceneId,
  },
  scene: {
    ...new CadgroundEngine().snapshot(),
    coordinates: {
      units: "meters",
      handedness: "right",
      upAxis: "Z",
    },
    pointCloud: {
      name,
      pointCount: 8,
      volume: identityVolume([-1, -1, -1], [1, 1, 1]),
      centroid: [0, 0, 0],
    },
  },
});

const perfectStatistics = (count: number): FitStatistics => ({
  count,
  mean: 0.01,
  median: 0.01,
  p95: 0.02,
  max: 0.03,
  rmse: 0.012,
  withinTolerance: count,
  coverage: 1,
});

const perfectSpatial = (cellCount: number) => ({
  cellSize: 0.8,
  cellCount,
  passingCells: cellCount,
  requiredCellCoverage: 0.8,
  coverage: 1,
  meanCellCoverage: 1,
  p10CellCoverage: 1,
  worstCellCoverage: 1,
});

const sceneObjectFor = (
  overrides: Partial<SceneObjectState> = {},
): SceneObjectState => ({
  id: "cube-01",
  name: "Cube",
  class: "structure",
  planningVolume: identityVolume([-1, -1, -1], [1, 1, 1]),
  visibility: "clear",
  evidence: "observed",
  confidence: 1,
  representation: "analytic",
  surfacePolicy: "watertight",
  validationRule:
    "Match every visible boundary and preserve a closed solid.",
  relationships: [],
  status: "validated",
  componentIds: ["shape-1"],
  assignedDroneId: "drone-1",
  color: "#ff8c32",
  visible: true,
  ...structuredClone(overrides),
});

const acceptedDocument = (
  startedAt: string,
): BrowserSceneDocument => {
  const document = documentFor("cube", "Cube · PLY");
  document.scene.modelRevision = 1;
  document.scene.shapes.push({
    id: "shape-1",
    name: "Box 1",
    kind: "box",
    position: [0, 0, 0],
    parameters: { size: [2, 2, 2] },
    color: "#ff8c32",
    visible: true,
  });
  document.scene.objects = [sceneObjectFor()];
  document.scene.fitEvaluation = {
    evaluationVersion: 2,
    evaluatedAt: new Date(Date.parse(startedAt) + 1_000).toISOString(),
    modelRevision: 1,
    accepted: true,
    tolerance: 0.1,
    toleranceSource: "explicit",
    estimatedPointSpacing: 0.04,
    cloudToCad: perfectStatistics(8),
    cadToCloud: perfectStatistics(1_000),
    scales: [],
    spatial: {
      cloudToCad: perfectSpatial(8),
      cadToCloud: perfectSpatial(20),
    },
    distanceMethod: {
      cloudToCad: "hybrid-exact",
      cadToCloud: "surface-sampled",
    },
    entities: [
      {
        id: "shape-1",
        kind: "shape.box",
        cloudAssignments: 8,
        cadSamples: 1_000,
        cloudToCad: perfectStatistics(8),
        cadToCloud: perfectStatistics(1_000),
        accepted: true,
      },
    ],
    worstRegions: [],
    reasons: [],
    warnings: [],
    sampling: {
      cloudPoints: 8,
      totalCloudPoints: 8,
      activeCloudPoints: 8,
      excludedCloudPoints: 0,
      excludedFraction: 0,
      exclusionRegions: [],
      supportCloudPoints: 8,
      cadPoints: 1_000,
      strategy: "provided",
      occupiedCloudCells: 8,
      approximate: false,
    },
    options: {
      tolerance: 0.1,
      minCoverage: 0.95,
      minEntityCoverage: 0.9,
      minSpatialCoverage: 0.9,
      minCellCoverage: 0.8,
      cloudSampleLimit: 30_000,
      cadSampleLimit: 30_000,
      showHeatmap: true,
    },
  };
  return document;
};

const validationPicture = (
  id: string,
  document: BrowserSceneDocument,
  capturedAt: string,
  position: Vec3,
  forward: Vec3,
): CameraCapture => {
  const objectGeometrySignatures = Object.fromEntries(
    document.scene.objects.map(({ id }) => [
      id,
      objectGeometrySignature(document.scene, id),
    ]),
  );
  return {
  pictureId: id,
  dataUrl: "data:image/png;base64,dGVzdA==",
  filename: `${id}.png`,
  capturedAt,
  width: 1280,
  height: 720,
  fieldOfViewDegrees: 55,
  camera: {
    position,
    orientation: [0, 0, 0, 1],
    forward,
    right: [1, 0, 0],
    up: [0, 0, 1],
  },
  droneId: "drone-1",
  droneName: "Drone 1",
  modelRevision: document.scene.modelRevision,
  objectGeometrySignatures,
  visibility: {
    pointCloud: true,
    cad: true,
    residualHeatmap: false,
  },
  fitEvaluation: {
    evaluatedAt: document.scene.fitEvaluation!.evaluatedAt,
    modelRevision: document.scene.modelRevision,
    targetGeometrySignatures: objectGeometrySignatures,
    accepted: document.scene.fitEvaluation!.accepted,
    tolerance: 0.1,
  },
  visibleObjects: [
    {
      id: "shape-1",
      label: "A1",
      kind: "shape.box",
      screenBounds: { min: [300, 180], max: [900, 620] },
      screenCenter: [600, 400],
      distance: 8,
      visibility: "full",
    },
    {
      id: "point-cloud",
      label: "A2",
      kind: "point-cloud",
      screenBounds: { min: [280, 160], max: [920, 640] },
      screenCenter: [600, 400],
      distance: 8,
      visibility: "full",
    },
  ],
  geometry: {
    pointSize: 1,
    sample: [],
    scenePoints: {
      id: "test-scene-points",
      kind: "scene-points",
      path: "/tmp/test-scene.ply",
      uri: "file:///tmp/test-scene.ply",
      mimeType: "application/octet-stream",
      format: "binary-little-endian-ply",
      bytes: 0,
      pointCount: document.scene.pointCloud.pointCount,
      coordinateSpace: "scene",
      scope: "complete-active-scene",
    },
    visiblePoints: {
      id,
      kind: "visible-points",
      path: `/tmp/${id}.ply`,
      uri: `file:///tmp/${id}.ply`,
      mimeType: "application/octet-stream",
      format: "binary-little-endian-ply",
      bytes: 0,
      pointCount: 0,
      coordinateSpace: "scene",
      scope: "picture-visible-subset",
      subsetOf: "test-scene-points",
    },
  },
  coordinates: {
    units: "meters",
    handedness: "right",
    upAxis: "Z",
  },
  scene: {
    source: structuredClone(document.source),
    pointCloud: {
      name: document.scene.pointCloud.name,
      pointCount: document.scene.pointCloud.pointCount,
    },
  },
  };
};

const registrationQuartet = (
  prefix: string,
  document: BrowserSceneDocument,
  capturedAt: string,
  position: Vec3,
  forward: Vec3,
  targetId = "cube-01",
): [
  CameraCapture,
  CameraCapture,
  CameraCapture,
  CameraCapture,
] => {
  const focus = {
    volume: identityVolume([-1, -1, -1], [1, 1, 1]),
    objectIds: [targetId],
  };
  const picture = (
    suffix: string,
    pointCloud: boolean,
    cad: boolean,
  ): CameraCapture => {
    const capture = validationPicture(
      `${prefix}-${suffix}`,
      document,
      capturedAt,
      position,
      forward,
    );
    capture.focus = structuredClone(focus);
    capture.visibility = {
      pointCloud,
      cad,
      residualHeatmap: false,
    };
    capture.visibleObjects = capture.visibleObjects.filter((object) =>
      object.kind === "point-cloud" ? pointCloud : cad,
    );
    return capture;
  };
  return [
    picture("empty", false, false),
    picture("cloud", true, false),
    picture("cad", false, true),
    picture("overlay", true, true),
  ];
};

const reconstructionEvidencePictures = (
  prefix: string,
  document: BrowserSceneDocument,
  capturedAt: string,
  objectId: string,
  regionId: string,
): {
  pictures: CameraCapture[];
  evidence: ObjectReconstructionEvidence & {
    measurement: ObjectMeasurementEvidence;
    final: ObjectOrthogonalFinalEvidence;
  };
} => {
  const region = document.scene.regions.find(({ id }) => id === regionId)!;
  const definitions = [
    {
      key: "positiveX" as const,
      suffix: "positive-x",
      position: [5, 0, 0] as Vec3,
      forward: [-1, 0, 0] as Vec3,
    },
    {
      key: "negativeX" as const,
      suffix: "negative-x",
      position: [-5, 0, 0] as Vec3,
      forward: [1, 0, 0] as Vec3,
    },
    {
      key: "positiveY" as const,
      suffix: "positive-y",
      position: [0, 5, 0] as Vec3,
      forward: [0, -1, 0] as Vec3,
    },
    {
      key: "negativeY" as const,
      suffix: "negative-y",
      position: [0, -5, 0] as Vec3,
      forward: [0, 1, 0] as Vec3,
    },
    {
      key: "positiveZ" as const,
      suffix: "positive-z",
      position: [0, 0, 5] as Vec3,
      forward: [0, 0, -1] as Vec3,
    },
    {
      key: "negativeZ" as const,
      suffix: "negative-z",
      position: [0, 0, -5] as Vec3,
      forward: [0, 0, 1] as Vec3,
    },
  ];
  const pictures: CameraCapture[] = [];
  const unfocusedCloudPictureIds = {} as Record<
    (typeof definitions)[number]["key"],
    string
  >;
  const regionBoundsPictureIds = {} as Record<
    (typeof definitions)[number]["key"],
    string
  >;
  const overlayPictureIds = {} as Record<
    (typeof definitions)[number]["key"],
    string
  >;
  const focus = {
    regionId,
    objectIds: [objectId],
    volume: structuredClone(region.volume),
  };

  for (const definition of definitions) {
    const unfocused = validationPicture(
      `${prefix}-unfocused-${definition.suffix}`,
      document,
      capturedAt,
      definition.position,
      definition.forward,
    );
    unfocused.visibility = {
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    };
    unfocused.visibleObjects = unfocused.visibleObjects.filter(
      ({ kind }) => kind === "point-cloud",
    );
    unfocusedCloudPictureIds[definition.key] = unfocused.pictureId;

    const bounds = validationPicture(
      `${prefix}-bounds-${definition.suffix}`,
      document,
      capturedAt,
      definition.position,
      definition.forward,
    );
    bounds.focus = structuredClone(focus);
    bounds.visibility = {
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    };
    bounds.visibleObjects = bounds.visibleObjects.filter(
      ({ kind }) => kind === "point-cloud",
    );
    bounds.regionBoundsImage = {
      dataUrl: "data:image/png;base64,dGVzdA==",
      filename: `${bounds.pictureId}-region-bounds.png`,
      contextUnclipped: true,
      regionBounds: [
        {
          id: regionId,
          kind: "obb",
          volume: structuredClone(region.volume),
          requested: true,
          focused: true,
          sourcePointCount: 8,
          eligiblePointCount: 8,
          estimatedPointSpacing: 0.1,
          corners: [],
          edges: [],
          boundaryCrossing: ["-x", "+x", "-y", "+y", "-z", "+z"].map(
            (face) => ({
              face: face as "-x" | "+x" | "-y" | "+y" | "-z" | "+z",
              insidePointCount: 0,
              outsidePointCount: 0,
              crossingMatchCount: 0,
              crossingCellCount: 0,
              bandWidth: 0.1,
              likelyClipped: false,
            }),
          ),
        },
      ],
    };
    regionBoundsPictureIds[definition.key] = bounds.pictureId;

    const overlay = validationPicture(
      `${prefix}-overlay-${definition.suffix}`,
      document,
      capturedAt,
      definition.position,
      definition.forward,
    );
    overlay.focus = structuredClone(focus);
    overlay.fitEvaluation!.focus = {
      ...structuredClone(focus),
      droneId: "drone-1",
    };
    overlayPictureIds[definition.key] = overlay.pictureId;
    pictures.push(unfocused, bounds, overlay);
  }

  return {
    pictures,
    evidence: {
      measurement: {
        regionId,
        regionVolume: structuredClone(region.volume),
        unfocusedCloudPictureIds,
        regionBoundsPictureIds,
      },
      final: {
        regionId,
        modelRevision: document.scene.modelRevision,
        overlayPictureIds,
      },
    },
  };
};

describe("SessionHub", () => {
  const sockets: WebSocket[] = [];
  let hub: SessionHub | undefined;
  let cloudRoot: string | undefined;

  afterEach(async () => {
    for (const socket of sockets) {
      socket.terminate();
    }
    sockets.length = 0;
    await hub?.stop();
    hub = undefined;
    if (cloudRoot) {
      await rm(cloudRoot, { recursive: true });
      cloudRoot = undefined;
    }
  });

  it("returns one retained picture by its stable picture ID", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const document = acceptedDocument("2026-07-23T12:00:00.000Z");
    const picture = validationPicture(
      "picture-for-lead-review",
      document,
      "2026-07-23T12:00:01.000Z",
      [5, -6, 5],
      [-0.5, 0.6, -0.6],
    );
    (
      hub as unknown as {
        pictures: CameraCapture[];
      }
    ).pictures.push(picture);

    await expect(
      hub.call({
        type: "picture.get",
        args: { pictureId: picture.pictureId },
      }),
    ).resolves.toEqual(picture);
    await expect(
      hub.call({
        type: "picture.get",
        args: { pictureId: "missing-picture" },
      }),
    ).rejects.toThrow("Unknown or expired picture: missing-picture");
  });

  it("streams a human-opened point cloud to other pages", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-cloud-test-"));
    hub = new SessionHub("127.0.0.1", 0, cloudRoot);
    await hub.start();

    const uploaded = await fetch(`${hub.origin}/clouds`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent("basic cube.ply"),
      },
      body: "ply\nformat ascii 1.0\nend_header\n",
    });
    const metadata = (await uploaded.json()) as {
      ok: boolean;
      id: string;
    };
    expect(uploaded.status).toBe(201);
    expect(metadata.ok).toBe(true);

    const downloaded = await fetch(
      `${hub.origin}/clouds/${metadata.id}/basic%20cube.ply`,
    );
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(
      "ply\nformat ascii 1.0\nend_header\n",
    );
  });

  it("restores an archived shared point cloud after a hub restart", async () => {
    cloudRoot = await mkdtemp(
      join(tmpdir(), "cadground-archived-cloud-test-"),
    );
    const runDirectory = join(
      cloudRoot,
      "reconstructions",
      "uploaded--run-1",
    );
    await Promise.all([
      mkdir(join(runDirectory, "scene"), { recursive: true }),
      mkdir(join(runDirectory, "source"), { recursive: true }),
    ]);
    const document = documentFor("placeholder", "Uploaded cloud");
    document.source = {
      kind: "shared-file",
      id: "archived-cloud-id",
      name: "uploaded.ply",
    };
    await Promise.all([
      writeFile(
        join(runDirectory, "scene", "latest.json"),
        serializeSceneExport(document, {
          reconstructionId: "run-1",
        }),
      ),
      writeFile(
        join(runDirectory, "source", "archived-cloud-id.ply"),
        "ply\nformat ascii 1.0\nend_header\n",
      ),
    ]);

    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(cloudRoot, "clouds"),
      undefined,
      join(cloudRoot, "conversions"),
      join(cloudRoot, "poisson"),
      join(cloudRoot, "geometry"),
      join(cloudRoot, "reconstructions"),
    );
    await hub.start();

    const restored = await fetch(
      `${hub.origin}/clouds/archived-cloud-id/uploaded.ply`,
    );
    expect(restored.status).toBe(200);
    expect(await restored.text()).toBe(
      "ply\nformat ascii 1.0\nend_header\n",
    );
  });

  it("acknowledges scene edits only after persistence and lets the browser retry a failed write", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-save-retry-"));
    hub = new SessionHub("127.0.0.1", 0, join(cloudRoot, "clouds"), undefined,
      join(cloudRoot, "conversions"), undefined, undefined, undefined, "test", join(cloudRoot, "workspace"));
    await hub.start();
    const browser = await openSocket(hub.origin.replace("http", "ws") + "/ws");
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    const pageId = "save-retry";
    browser.send(JSON.stringify({
      kind: "hello", protocolVersion: BROWSER_PROTOCOL_VERSION, pageId, document: documentFor("demo", "Original"),
    }));
    await bootstrap;
    const owner = hub as unknown as { sessionSavePromise: Promise<void>; persistSession(): Promise<void> };
    await owner.sessionSavePromise;
    const quota = Object.assign(new Error("Unknown system error -122, write"), { errno: -122 });
    const persist = vi.spyOn(owner, "persistSession").mockRejectedValueOnce(quota);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const saves: string[] = [];
    browser.on("message", data => saves.push(JSON.parse(data.toString()).kind));
    const edit = JSON.stringify({ kind: "scene.publish", pageId, document: documentFor("demo", "Edited") });
    try {
      const failed = nextMessage(browser, "scene.saveFailed");
      browser.send(edit);
      expect(await failed).toMatchObject({ revision: 2, error: expect.stringContaining("storage limit") });
      expect(log).toHaveBeenCalledWith(expect.stringContaining("Scene persistence failed"), quota);
      const saved = nextMessage(browser, "scene.saved");
      browser.send(edit);
      expect(await saved).toMatchObject({ revision: 2 });
      expect(saves).toEqual(["scene.saveFailed", "scene.saved"]);
      expect(persist).toHaveBeenCalledTimes(2);
      const file = join(cloudRoot, "workspace/scenes/builtin--demo/scene/latest.json");
      expect(parseSceneExport(await readFile(file, "utf8")).document.scene.pointCloud?.name).toBe("Edited");
    } finally {
      log.mockRestore();
      persist.mockRestore();
    }
  });

  it("stores local binary point-geometry assets", async () => {
    cloudRoot = await mkdtemp(
      join(tmpdir(), "cadground-geometry-asset-test-"),
    );
    const geometryRoot = join(cloudRoot, "geometry");
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(cloudRoot, "clouds"),
      undefined,
      join(cloudRoot, "conversions"),
      join(cloudRoot, "poisson"),
      geometryRoot,
    );
    await hub.start();
    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "geometry-asset-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        sceneId: "demo",
        document: documentFor("demo", "Demo"),
      }),
    );
    await bootstrap;
    const bytes = Buffer.from(
      "ply\nformat binary_little_endian 1.0\nelement vertex 0\nend_header\n",
    );

    const response = await fetch(
      `${hub.origin}/geometry/scenes/${encodeURIComponent("builtin:demo")}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-CADground-Point-Count": "0",
        },
        body: bytes,
      },
    );
    const result = (await response.json()) as {
      ok: boolean;
      asset: {
        id: string;
        kind: string;
        path: string;
        uri: string;
        bytes: number;
        pointCount: number;
      };
    };

    expect(response.status).toBe(200);
    expect(result).toMatchObject({
      ok: true,
      asset: {
        id: expect.stringMatching(/^scene-points-/),
        kind: "scene-points",
        uri: expect.stringMatching(/^file:/),
        bytes: bytes.length,
        pointCount: 0,
      },
    });
    expect(await readFile(result.asset.path)).toEqual(bytes);
  });

  it("serves a persisted indexed mesh asset by opaque ID", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-mesh-asset-test-"));
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(cloudRoot, "clouds"),
      undefined,
      join(cloudRoot, "conversions"),
      join(cloudRoot, "poisson"),
    );
    const assetPath = join(cloudRoot, "mesh.json");
    const statistics = {
      sourcePointCount: 3,
      eligiblePointCount: 3,
      inputPointCount: 3,
      usablePointCount: 3,
      estimatedPointSpacing: 1,
      depth: 8,
      rawVertexCount: 3,
      rawFaceCount: 1,
      vertexCount: 3,
      faceCount: 1,
      boundaryEdgeCount: 3,
      nonManifoldEdgeCount: 0,
      edgeManifold: true,
      vertexManifold: true,
      elapsedSeconds: 0.1,
    };
    await writeFile(
      assetPath,
      JSON.stringify({
        method: "screened-poisson",
        vertices: [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 0],
        ],
        faces: [[0, 1, 2]],
        statistics,
        warnings: [],
      }),
    );
    (
      hub as unknown as {
        sharedMeshAssets: Map<
          string,
          {
            path: string;
            descriptor: {
              id: string;
              method: "screened-poisson";
              url: string;
              statistics: typeof statistics;
              warnings: string[];
            };
          }
        >;
      }
    ).sharedMeshAssets.set("asset-1", {
      path: assetPath,
      descriptor: {
        id: "asset-1",
        method: "screened-poisson",
        url: "/mesh-assets/asset-1",
        statistics,
        warnings: [],
      },
    });
    await hub.start();

    const response = await fetch(`${hub.origin}/mesh-assets/asset-1`);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-cadground-mesh-asset")).toBe("asset-1");
    expect(await response.json()).toMatchObject({
      method: "screened-poisson",
      vertices: expect.any(Array),
      faces: [[0, 1, 2]],
    });
  });

  it("serves CAD-only GLB from a COPC scene and rejects unsupported combined exports explicitly", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-native-export-test-"));
    hub = new SessionHub("127.0.0.1", 0, join(cloudRoot, "clouds"), undefined,
      join(cloudRoot, "conversions"), join(cloudRoot, "poisson"), join(cloudRoot, "geometry"),
      join(cloudRoot, "reconstructions"), "native-export-test", join(cloudRoot, "state"));
    await hub.start();
    const engine = new CadgroundEngine();
    engine.addShape("box");
    const document = documentFor("tower", "Tower.laz");
    document.source = { kind: "shared-file", id: "tower", name: "Tower.laz" };
    document.scene = { ...document.scene, ...engine.snapshot() };
    document.scene.pointCloud.pointCount = 215_356_646;
    (hub as unknown as { sharedClouds: Map<string, { path: string; name: string }> }).sharedClouds.set(
      "tower", { path: join(cloudRoot, "tower.copc.laz"), name: "Tower.laz" },
    );
    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(JSON.stringify({ kind: "hello", pageId: "export-page", protocolVersion: BROWSER_PROTOCOL_VERSION, document }));
    await bootstrap;
    const request = (includeSource: unknown) => fetch(`${hub!.origin}/cad-exports`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost:5173" },
      body: JSON.stringify({ format: "glb", scope: "all", includeSource }),
    });
    const response = await request(false);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("model/gltf-binary");
    const bytes = await response.arrayBuffer();
    expect(new DataView(bytes).getUint32(0, true)).toBe(0x46546c67);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const combined = await request(true);
      expect(combined.status).toBe(422);
      expect(await combined.json()).toMatchObject({ error: expect.stringContaining("Choose CAD only (.glb)") });
      const legacy = await request(undefined);
      expect(legacy.status).toBe(422);
      expect((await legacy.json()).error).toContain("Download CADground (.json)");
      const invalid = await request("false");
      expect(invalid.status).toBe(400);
    } finally {
      log.mockRestore();
    }
  });

  it("exports exact scoped geometry and publishes selection assets through project files", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-selection-export-test-"));
    hub = new SessionHub("127.0.0.1", 0, join(cloudRoot, "clouds"), undefined,
      join(cloudRoot, "conversions"), join(cloudRoot, "poisson"), join(cloudRoot, "geometry"),
      join(cloudRoot, "reconstructions"), "selection-export-test", join(cloudRoot, "state"));
    await hub.start();
    const engine = new CadgroundEngine();
    const mesh = engine.addMesh([[0,0,0],[1,0,0],[0,1,0],[1,1,0]], [[0,1,2],[1,3,2]], "Selected mesh");
    const region = engine.addRegion(identityVolume([-1,-1,-1], [2,2,1]), 0, 0, "inspect", undefined, "First face", {
      kind: "selection", items: [{ kind: "mesh-face-mask", meshId: mesh.id, topologyKey: meshTopologyKey(mesh), faceCount: 2,
        encoding: "base64-bitset-lsb0-v1", data: encodePointRegionMask(maskFromIds(2, [0])) }],
    });
    engine.createObject(sceneObjectFor({ id: "hidden-face", componentIds: [], sourceRegionIds: [region.id], visible: false, assignedDroneId: undefined, status: "planned" }));
    const document = documentFor("selection-export", "Mesh only");
    document.scene = { ...document.scene, ...engine.snapshot(), pointCloud: { ...document.scene.pointCloud, pointCount: 0 } };
    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(JSON.stringify({ kind: "hello", pageId: "export-page", protocolVersion: BROWSER_PROTOCOL_VERSION, document }));
    await bootstrap;

    const scene = await hub.call({ type: "scene.get", args: { meshTopology: "summary" } }) as {
      meshes: Array<{ geometryAsset: { url: string } }>;
      regions: Array<{ membershipAsset: { url: string } }>;
    };
    const geometry = await (await fetch(`${hub.origin}${scene.meshes[0]!.geometryAsset.url}`)).json();
    expect(geometry).toMatchObject({ meshId: mesh.id, topologyKey: meshTopologyKey(mesh), renderedTriangleFaceIds: [0,1] });
    const selection = await (await fetch(`${hub.origin}${scene.regions[0]!.membershipAsset.url}`)).json();
    expect(selection).toEqual({ membership: region.membership });

    const exported = await hub.call({ type: "scene.export", args: { format: "glb", projectFilePath: "outputs/visible.glb" } }) as {
      url: string; scope: string; sceneRevision: number; counts: { cadTriangles: number };
    };
    expect(exported).toMatchObject({ scope: "visible", sceneRevision: 1, counts: { cadTriangles: 1 } });
    const bytes = new Uint8Array(await (await fetch(`${hub.origin}${exported.url}`)).arrayBuffer());
    expect(new DataView(bytes.buffer).getUint32(0, true)).toBe(0x46546c67);
    const all = await hub.call({ type: "scene.export", args: { format: "stl", scope: "all", projectFilePath: "outputs/all.stl" } });
    expect(all).toMatchObject({ scope: "all", counts: { cadTriangles: 2 } });
    await expect(hub.call({ type: "scene.export", args: { format: "glb", projectFilePath: "outputs/visible.glb" } })).rejects.toThrow(/exist/);
  });

  it("returns compact scene reads without transferring mesh topology", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const document = documentFor("dense-mesh", "Dense mesh");
    document.scene.meshes.push({
      id: "mesh-1",
      name: "Dense reconstruction",
      vertices: Array.from({ length: 50_000 }, (_, index) => [
        index / 1_000,
        (index % 100) / 10,
        (index % 10) / 10,
      ]),
      faces: [[0, 1, 2]],
      color: "#1689a2",
      visible: true,
    });
    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "compact-scene-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const full = await hub.call({ type: "scene.get" });
    const compact = (await hub.call({
      type: "scene.get",
      args: { meshTopology: "summary" },
    })) as {
      meshes: Array<Record<string, unknown>>;
    };

    expect(compact.meshes[0]).toMatchObject({
      id: "mesh-1",
      vertexCount: 50_000,
      faceCount: 1,
      volume: expect.objectContaining({ kind: "obb" }),
    });
    expect(compact.meshes[0]).not.toHaveProperty("vertices");
    expect(JSON.stringify(compact).length).toBeLessThan(
      JSON.stringify(full).length / 20,
    );
  });

  it("broadcasts AI-picked point highlights to every open page", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const document = documentFor("point-picking", "Point picking");
    const url = `${hub.origin.replace("http", "ws")}/ws`;

    const first = await openSocket(url);
    sockets.push(first);
    const firstBootstrap = nextMessage(first, "session.bootstrap");
    first.send(
      JSON.stringify({
        kind: "hello",
        pageId: "point-page-a",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await firstBootstrap;

    const second = await openSocket(url);
    sockets.push(second);
    const secondBootstrap = nextMessage(second, "session.bootstrap");
    second.send(
      JSON.stringify({
        kind: "hello",
        pageId: "point-page-b",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await secondBootstrap;

    const requestOnSecond = nextMessage(second, "request");
    const highlightOnFirst = nextMessage(first, "point.highlight");
    const highlightOnSecond = nextMessage(second, "point.highlight");
    const picked = [
      {
        pictureId: "picture-ai",
        pixel: [10, 20],
        objectId: "point-cloud",
        kind: "point-cloud",
        pointId: 7,
        worldPoint: [1, 2, 3],
        cameraPoint: [0.1, 0.2, -3],
        depth: 3,
        distance: 3,
      },
      {
        pictureId: "picture-ai",
        pixel: [30, 40],
        objectId: "point-cloud",
        kind: "point-cloud",
        pointId: 9,
        worldPoint: [4, 5, 6],
        cameraPoint: [0.3, 0.4, -6],
        depth: 6,
        distance: 6,
      },
    ];
    const call = hub.call({
      type: "picture.pickMany",
      args: {
        pictureId: "picture-ai",
        pixels: [
          [10, 20],
          [30, 40],
        ],
      },
    });

    const request = await requestOnSecond;
    expect(request.command).toMatchObject({
      type: "picture.pickMany",
      args: { pictureId: "picture-ai" },
    });
    second.send(
      JSON.stringify({
        kind: "response",
        id: request.id,
        ok: true,
        result: picked,
      }),
    );

    await expect(call).resolves.toEqual(picked);
    const [firstHighlight, secondHighlight] = await Promise.all([
      highlightOnFirst,
      highlightOnSecond,
    ]);
    for (const message of [firstHighlight, secondHighlight]) {
      expect(message.highlights).toEqual([
        {
          pointId: 7,
          worldPoint: [1, 2, 3],
          startedAt: expect.any(Number),
          durationMs: 120_000,
        },
        {
          pointId: 9,
          worldPoint: [4, 5, 6],
          startedAt: expect.any(Number),
          durationMs: 120_000,
        },
      ]);
    }
    expect(firstHighlight.highlights[0]?.startedAt).toBe(
      secondHighlight.highlights[0]?.startedAt,
    );
  });

  it("broadcasts one shared scene and survives either renderer closing", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const demo = documentFor("demo", "Demo");
    const cube = documentFor("cube", "Cube · PLY");

    const first = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(first);
    const firstBootstrap = nextMessage(first, "session.bootstrap");
    first.send(
      JSON.stringify({
        kind: "hello",
        pageId: "page-a",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: demo,
      }),
    );
    expect((await firstBootstrap).session.document.source).toEqual({
      kind: "builtin",
      id: "demo",
    });

    const second = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(second);
    const secondBootstrap = nextMessage(second, "session.bootstrap");
    second.send(
      JSON.stringify({
        kind: "hello",
        pageId: "page-b",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: documentFor("plane", "Plane"),
      }),
    );
    expect((await secondBootstrap).session.document.source).toEqual({
      kind: "builtin",
      id: "demo",
    });

    const cubeApplied = nextMessage(second, "session.apply");
    first.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "page-a",
        document: cube,
      }),
    );
    expect((await cubeApplied).session.document.source).toEqual({
      kind: "builtin",
      id: "cube",
    });

    const traceA = nextMessage(first, "trace.record");
    const traceB = nextMessage(second, "trace.record");
    await hub.call({
      type: "trace.record",
      args: {
        entry: {
          id: "trace-1",
          tool: "add_shape",
          phase: "started",
          timestamp: "2026-07-23T12:00:00.000Z",
          arguments: { kind: "box" },
        },
      },
    });
    expect((await traceA).entry.tool).toBe("add_shape");
    expect((await traceB).entry.tool).toBe("add_shape");

    const addRequestOnSecond = nextMessage(second, "request");
    const addCall = hub.call({
      type: "shape.add",
      args: {
        kind: "box",
        position: [0, 0, 0],
        parameters: { size: [2, 2, 2] },
      },
    });
    const request = await addRequestOnSecond;
    const withBox = structuredClone(cube);
    withBox.scene.shapes.push({
      id: "shape-1",
      name: "Box 1",
      kind: "box",
      position: [0, 0, 0],
      parameters: { size: [2, 2, 2] },
      color: "#ff8c32",
      visible: true,
    });
    publishAndRespond(
      second,
      "page-b",
      request.id,
      withBox.scene.shapes[0],
      withBox,
    );
    await expect(addCall).resolves.toMatchObject({ id: "shape-1" });

    const firstClosed = new Promise<void>((resolveClose) => {
      first.once("close", () => resolveClose());
    });
    first.terminate();
    await firstClosed;
    await vi.waitFor(() => {
      expect(hub?.browserCount).toBe(1);
    });

    const moveRequestOnSecond = nextMessage(second, "request");
    const moveCall = hub.call({
      type: "camera.move",
      args: { forward: 1 },
    });
    const moveRequest = await moveRequestOnSecond;
    const moved = structuredClone(withBox);
    moved.scene.camera.position = [4, -5, 4];
    second.send(
      JSON.stringify({
        kind: "scene.patch",
        pageId: "page-b",
        document: patchFor(moved),
      }),
    );
    second.send(
      JSON.stringify({
        kind: "response",
        id: moveRequest.id,
        ok: true,
        result: moved.scene.camera,
      }),
    );
    await expect(moveCall).resolves.toMatchObject({
      position: [4, -5, 4],
    });

    expect((await hub.call({ type: "scene.get" }))).toMatchObject({
      pointCloud: { name: "Cube · PLY" },
      shapes: [{ id: "shape-1" }],
      camera: { position: [4, -5, 4] },
    });

    const third = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(third);
    const lateBootstrap = nextMessage(third, "session.bootstrap");
    third.send(
      JSON.stringify({
        kind: "hello",
        pageId: "page-c",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: demo,
      }),
    );
    const lateSession = await lateBootstrap;
    expect(lateSession.session.document).toMatchObject({
      source: {
        kind: "builtin",
        id: "cube",
      },
      scene: {
        shapes: [{ id: "shape-1" }],
        camera: { position: [4, -5, 4] },
      },
    });
    expect(lateSession.traces).toHaveLength(1);
  });

  it("persists independent CAD documents for every workspace scene", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-scene-storage-test-"));
    const stateRoot = join(cloudRoot, "workspace-state");
    const createHub = (): SessionHub =>
      new SessionHub(
        "127.0.0.1",
        0,
        join(cloudRoot!, "clouds"),
        undefined,
        join(cloudRoot!, "conversions"),
        join(cloudRoot!, "poisson"),
        join(cloudRoot!, "geometry"),
        join(cloudRoot!, "reconstructions"),
        "scene-storage-test",
        stateRoot,
      );
    const tower = documentFor(
      "transmission-tower-22",
      "Transmission tower 22",
    );
    tower.scene.modelRevision = 7;
    tower.scene.shapes.push({
      id: "tower-cad",
      name: "Tower CAD",
      kind: "box",
      position: [0, 0, 10],
      parameters: { size: [1, 1, 20] },
      color: "#ff8c32",
      visible: true,
      cut: { z: 18, keep: "below" },
    });
    tower.scene.meshes.push({
      id: "tower-imported-mesh",
      name: "Imported tower equipment",
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      faces: [[0, 1, 2]],
      color: "#aeb8c4",
      visible: true,
      reconstruction: {
        method: "imported",
        scope: "local",
      },
    });
    tower.scene.objects.push(
      sceneObjectFor({
        id: "tower-imported-object",
        name: "Imported tower equipment",
        class: "manufactured",
        evidence: "external-design",
        representation: "source-topology",
        surfacePolicy: "not-applicable",
        status: "modeled",
        componentIds: ["tower-imported-mesh"],
        importedModel: {
          format: "glb",
          originalName: "tower-equipment.glb",
          projectFilePath: "files/tower-equipment.glb",
          unit: "meters",
          scaleMultiplier: 1,
          scaleToMeters: 1,
          sourceUpAxis: "Y",
          anchor: "bottom-center",
          position: [0, 0, 0],
        },
      }),
      sceneObjectFor({
        id: "antenna-u3a",
        name: "Antenna U3A",
        representation: "unresolved",
        surfacePolicy: "not-applicable",
        status: "planned",
        componentIds: [],
        surfaceExtraction: {
          status: "ready",
          pictures: [],
          pointIds: [7],
        },
      }),
    );
    const e1 = documentFor("e1", "E1");
    e1.scene.modelRevision = 3;
    e1.scene.shapes.push({
      id: "e1-cad",
      name: "E1 CAD",
      kind: "box",
      position: [2, 3, 1],
      parameters: { size: [4, 5, 2] },
      color: "#4788d8",
      visible: true,
    });

    hub = createHub();
    await hub.start();
    const url = `${hub.origin.replace("http", "ws")}/ws`;
    const towerBrowser = await openSocket(url);
    sockets.push(towerBrowser);
    const towerBootstrap = nextMessage(towerBrowser, "session.bootstrap");
    towerBrowser.send(JSON.stringify({
      kind: "hello",
      pageId: "tower-page",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      sceneId: "transmission-tower-22",
      document: tower,
    }));
    const towerSession = await towerBootstrap;
    expect(towerSession.session.document.scene.shapes).toEqual([
      expect.objectContaining({
        id: "tower-cad",
        cut: { z: 18, keep: "below" },
      }),
    ]);
    expect(towerSession.session.document.scene.meshes).toEqual([
      expect.objectContaining({ id: "tower-imported-mesh" }),
    ]);
    expect(towerSession.session.document.scene.objects).toEqual([
      expect.objectContaining({ id: "tower-imported-object" }),
      expect.objectContaining({ id: "antenna-u3a" }),
    ]);

    const e1Browser = await openSocket(url);
    sockets.push(e1Browser);
    const e1Bootstrap = nextMessage(e1Browser, "session.bootstrap");
    e1Browser.send(JSON.stringify({
      kind: "hello",
      pageId: "e1-page",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      sceneId: "e1",
      document: e1,
    }));
    const e1Session = await e1Bootstrap;
    expect(e1Session.session.document.scene.shapes).toEqual([
      expect.objectContaining({ id: "e1-cad" }),
    ]);
    expect(e1Session.session.document.scene.meshes).toEqual([]);
    expect(e1Session.session.document.scene.objects).toEqual([]);

    const rejectedReplacement = nextMessage(e1Browser, "session.apply");
    e1Browser.send(JSON.stringify({
      kind: "scene.publish",
      pageId: "e1-page",
      document: documentFor(
        "transmission-tower-22",
        "Empty replacement",
      ),
    }));
    expect(
      (await rejectedReplacement).session.document.scene.shapes,
    ).toEqual([expect.objectContaining({ id: "tower-cad" })]);

    await hub.stop();
    hub = undefined;
    const persistedTower = parseSceneExport(await readFile(join(
      stateRoot,
      "scenes",
      "builtin--transmission-tower-22",
      "scene",
      "latest.json",
    ), "utf8"));
    const persistedE1 = parseSceneExport(await readFile(join(
      stateRoot,
      "scenes",
      "builtin--e1",
      "scene",
      "latest.json",
    ), "utf8"));
    expect(persistedTower.document.scene.shapes).toEqual([
      expect.objectContaining({
        id: "tower-cad",
        cut: { z: 18, keep: "below" },
      }),
    ]);
    expect(persistedTower.document.scene.meshes).toEqual([
      expect.objectContaining({ id: "tower-imported-mesh" }),
    ]);
    expect(persistedTower.document.scene.objects).toEqual([
      expect.objectContaining({ id: "tower-imported-object" }),
      expect.objectContaining({ id: "antenna-u3a" }),
    ]);
    expect(persistedE1.document.scene.shapes).toEqual([
      expect.objectContaining({ id: "e1-cad" }),
    ]);
    expect(persistedE1.document.scene.meshes).toEqual([]);
    expect(persistedE1.document.scene.objects).toEqual([]);

    hub = createHub();
    await hub.start();
    const restoredE1Browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(restoredE1Browser);
    const restoredE1 = nextMessage(restoredE1Browser, "session.bootstrap");
    restoredE1Browser.send(JSON.stringify({
      kind: "hello",
      pageId: "e1-restored-page",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      sceneId: "e1",
      document: documentFor("e1", "Empty E1 browser state"),
    }));
    const restoredE1Session = await restoredE1;
    expect(restoredE1Session.session.document.scene.shapes).toEqual([
      expect.objectContaining({ id: "e1-cad" }),
    ]);
    expect(restoredE1Session.session.document.scene.meshes).toEqual([]);
    expect(restoredE1Session.session.document.scene.objects).toEqual([]);
    const catalog = await (await fetch(`${hub.origin}/conversions`)).json();
    expect(catalog.savedScenes).toHaveLength(2);
    expect(catalog.savedScenes).toEqual(expect.arrayContaining([
      { value: "transmission-tower-22", name: "Transmission tower 22" },
      { value: "e1", name: "E1" },
    ]));
  });

  it("migrates a legacy workspace snapshot into its scene folder", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-scene-migration-test-"));
    const stateRoot = join(cloudRoot, "workspace-state");
    const legacyDirectory = join(stateRoot, "scene");
    await mkdir(legacyDirectory, { recursive: true });
    const legacy = documentFor("transmission-tower-22", "Legacy tower");
    legacy.scene.modelRevision = 19;
    legacy.scene.shapes.push({
      id: "legacy-tower-cad",
      name: "Legacy tower CAD",
      kind: "box",
      position: [0, 0, 1],
      parameters: { size: [1, 1, 2] },
      color: "#ff8c32",
      visible: true,
    });
    await writeFile(
      join(legacyDirectory, "latest.json"),
      serializeSceneExport(legacy, { sessionRevision: 42 }),
    );
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(cloudRoot, "clouds"),
      undefined,
      join(cloudRoot, "conversions"),
      join(cloudRoot, "poisson"),
      join(cloudRoot, "geometry"),
      join(cloudRoot, "reconstructions"),
      "scene-migration-test",
      stateRoot,
    );

    await hub.start();

    const migrated = parseSceneExport(await readFile(join(
      stateRoot,
      "scenes",
      "builtin--transmission-tower-22",
      "scene",
      "latest.json",
    ), "utf8"));
    expect(migrated.sessionRevision).toBe(42);
    expect(migrated.document.scene.shapes).toEqual([
      expect.objectContaining({ id: "legacy-tower-cad" }),
    ]);
  });

  it("does not let camera saves overwrite the prior CAD checkpoint", async () => {
    cloudRoot = await mkdtemp(join(tmpdir(), "cadground-checkpoint-test-"));
    const stateRoot = join(cloudRoot, "workspace-state");
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(cloudRoot, "clouds"),
      undefined,
      join(cloudRoot, "conversions"),
      join(cloudRoot, "poisson"),
      join(cloudRoot, "geometry"),
      join(cloudRoot, "reconstructions"),
      "checkpoint-test",
      stateRoot,
    );
    await hub.start();
    const tower = documentFor(
      "transmission-tower-22",
      "Transmission tower 22",
    );
    tower.scene.modelRevision = 7;
    tower.scene.shapes.push({
      id: "recoverable-tower-cad",
      name: "Recoverable tower CAD",
      kind: "box",
      position: [0, 0, 10],
      parameters: { size: [1, 1, 20] },
      color: "#ff8c32",
      visible: true,
    });
    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(JSON.stringify({
      kind: "hello",
      pageId: "checkpoint-page",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      sceneId: "transmission-tower-22",
      document: tower,
    }));
    await bootstrap;
    const checkpointDirectory = join(
      stateRoot,
      "scenes",
      "builtin--transmission-tower-22",
      "scene",
      "model-checkpoints",
    );
    await vi.waitFor(async () => {
      const checkpoint = parseSceneExport(
        await readFile(join(checkpointDirectory, "latest.json"), "utf8"),
      );
      expect(checkpoint.document.scene.modelRevision).toBe(7);
    });

    const empty = documentFor(
      "transmission-tower-22",
      "Transmission tower 22",
    );
    browser.send(JSON.stringify({
      kind: "scene.publish",
      pageId: "checkpoint-page",
      document: empty,
    }));
    await vi.waitFor(async () => {
      expect(
        (await hub!.call({ type: "scene.get" }) as { shapes: unknown[] })
          .shapes,
      ).toHaveLength(0);
    });
    empty.scene.camera.position = [1, 2, 3];
    browser.send(JSON.stringify({
      kind: "scene.publish",
      pageId: "checkpoint-page",
      document: empty,
    }));
    await hub.stop();
    hub = undefined;

    const priorModel = parseSceneExport(
      await readFile(join(checkpointDirectory, "previous.json"), "utf8"),
    );
    expect(priorModel.document.scene.modelRevision).toBe(7);
    expect(priorModel.document.scene.shapes).toEqual([
      expect.objectContaining({ id: "recoverable-tower-cad" }),
    ]);
  });

  it("routes commands through the newest connection for each browser tab", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const document = documentFor("cube", "Cube · PLY");
    const url = `${hub.origin.replace("http", "ws")}/ws`;

    const stale = await openSocket(url);
    sockets.push(stale);
    const staleBootstrap = nextMessage(stale, "session.bootstrap");
    stale.send(
      JSON.stringify({
        kind: "hello",
        pageId: "stable-tab",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await staleBootstrap;

    const current = await openSocket(url);
    sockets.push(current);
    const currentBootstrap = nextMessage(current, "session.bootstrap");
    current.send(
      JSON.stringify({
        kind: "hello",
        pageId: "stable-tab",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await currentBootstrap;
    expect(hub.browserCount).toBe(1);

    let staleRequests = 0;
    stale.on("message", (data) => {
      const message = JSON.parse(data.toString()) as HubBrowserMessage;
      if (message.kind === "request") {
        staleRequests += 1;
      }
    });
    const currentRequest = nextMessage(current, "request");
    const resetCall = hub.call({ type: "camera.reset" });
    const request = await currentRequest;
    publishAndRespond(
      current,
      "stable-tab",
      request.id,
      document.scene.camera,
      document,
    );

    await expect(resetCall).resolves.toEqual(document.scene.camera);
    expect(staleRequests).toBe(0);
  });

  it("extracts a potential surface directly through the shared object extractor", async () => {
    cloudRoot = await mkdtemp(
      join(tmpdir(), "cadground-potential-surface-test-"),
    );
    const visiblePointsPath = join(
      cloudRoot,
      "potential-picture.ply",
    );
    await writeFile(
      visiblePointsPath,
      visiblePointPly([
        { id: 101, point: [-1, 2, 3], pixel: [100, 100] },
        { id: 205, point: [4, 5, 6], pixel: [200, 200] },
      ]),
    );
    const extractor: ObjectSurfaceExtractor = vi.fn(
      async (input: ObjectSurfaceExtractionInput) => {
        expect(input.objectId).toMatch(/^potential-surface-/);
        expect(input.objectDescription).toBe(
          "white bathtub beside the west wall",
        );
        expect(input.pictures).toHaveLength(1);
        expect(input.pictures[0]).toMatchObject({
          pictureId: "potential-picture",
          visiblePointsPath,
        });
        expect(input.outputDirectory).toBe(
          join(
            cloudRoot!,
            "scenes",
            "builtin--cube",
            "potential-surfaces",
            input.objectId,
          ),
        );
        await mkdir(input.outputDirectory, { recursive: true });
        const coloredImage = join(
          input.outputDirectory,
          "01-potential-picture-colored.png",
        );
        await writeFile(coloredImage, "colored");
        return {
          pictures: [
            {
              pictureId: "potential-picture",
              maskImagePath: coloredImage,
              coloredImagePath: coloredImage,
              pointIds: [101, 205],
            },
          ],
          pointIds: [101, 205],
          volume: identityVolume([-1, 2, 3], [4, 5, 6]),
        };
      },
    );
    hub = new SessionHub(
      "127.0.0.1",
      0,
      cloudRoot,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "potential-surface-test",
      cloudRoot,
      extractor,
    );
    await hub.start();

    const document = acceptedDocument(
      "2026-07-30T12:00:00.000Z",
    );
    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "potential-surface-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const picture = validationPicture(
      "potential-picture",
      document,
      "2026-07-30T12:00:01.000Z",
      [4, -6, 5],
      [-0.4, 0.8, -0.4],
    );
    picture.visibility = {
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    };
    picture.geometry.visiblePoints!.path = visiblePointsPath;
    browser.send(
      JSON.stringify({
        kind: "picture.publish",
        pageId: "potential-surface-page",
        picture,
      }),
    );
    await vi.waitFor(() => {
      expect(
        (
          hub as unknown as {
            pictures: CameraCapture[];
          }
        ).pictures,
      ).toHaveLength(1);
    });

    const result = (await hub.call({
      type: "surface.extractPotential",
      args: {
        pictureId: "potential-picture",
        objectDescription:
          "white bathtub beside the west wall",
      },
    })) as PotentialSurfaceExtractionResult;

    expect(result).toMatchObject({
      classification: "potential",
      pictureId: "potential-picture",
      objectDescription:
        "white bathtub beside the west wall",
      pointIds: [101, 205],
      pointCount: 2,
      volume: identityVolume([-1, 2, 3], [4, 5, 6]),
    });
    expect(result.id).toMatch(/^potential-surface-/);
    expect(result.coloredImagePath).toBe(
      join(
        cloudRoot,
        "scenes",
        "builtin--cube",
        "potential-surfaces",
        result.id,
        "01-potential-picture-colored.png",
      ),
    );
    expect(extractor).toHaveBeenCalledOnce();
    await expect(hub.call({ type: "scene.get" })).resolves.toMatchObject({
      objects: [{ id: "cube-01" }],
    });
  });

  it("allows object creation evidence when the enabled CAD layer is empty", () => {
    const document = acceptedDocument(
      "2026-07-30T12:00:00.000Z",
    );
    document.scene.shapes = [];
    document.scene.surfaces = [];
    document.scene.meshes = [];
    document.scene.objects = [];
    const picture = validationPicture(
      "empty-cad-layer-picture",
      document,
      "2026-07-30T12:00:01.000Z",
      [4, -6, 5],
      [-0.4, 0.8, -0.4],
    );
    picture.visibleObjects = picture.visibleObjects.filter(
      ({ kind }) => kind === "point-cloud",
    );
    const object = sceneObjectFor({
      id: "first-inventory-object",
      objectDescription: "first object discovered in the point cloud",
      discoveryPictureIds: [picture.pictureId],
      surfaceExtraction: {
        status: "queued",
        pictures: [],
        pointIds: [],
      },
      componentIds: [],
    });
    hub = new SessionHub("127.0.0.1", 0);
    const objectCreationGate = hub as unknown as {
      session: {
        revision: number;
        document: BrowserSceneDocument;
      };
      pictures: CameraCapture[];
      objectSurfaceExtractionInput: (
        candidate: SceneObjectState,
        pictureIds: string[],
      ) => ObjectSurfaceExtractionInput;
    };
    objectCreationGate.session = { revision: 1, document };
    objectCreationGate.pictures.push(picture);

    expect(
      objectCreationGate.objectSurfaceExtractionInput(
        object,
        [picture.pictureId],
      ),
    ).toMatchObject({
      objectId: "first-inventory-object",
      pictures: [
        { pictureId: "empty-cad-layer-picture" },
      ],
    });

    const reconstructedDocument = acceptedDocument(
      "2026-07-30T12:00:00.000Z",
    );
    const reconstructedPicture = validationPicture(
      "non-empty-cad-layer-picture",
      reconstructedDocument,
      "2026-07-30T12:00:01.000Z",
      [4, -6, 5],
      [-0.4, 0.8, -0.4],
    );
    reconstructedPicture.visibleObjects =
      reconstructedPicture.visibleObjects.filter(
        ({ kind }) => kind === "point-cloud",
      );
    objectCreationGate.session = {
      revision: 1,
      document: reconstructedDocument,
    };
    objectCreationGate.pictures.length = 0;
    objectCreationGate.pictures.push(reconstructedPicture);

    expect(() =>
      objectCreationGate.objectSurfaceExtractionInput(
        object,
        [reconstructedPicture.pictureId],
      ),
    ).toThrow(
      "Discovery picture non-empty-cad-layer-picture must be a clean point-cloud-only picture.",
    );
  });

  it("keeps clean discovery pictures valid after a CAD model revision", () => {
    const document = acceptedDocument(
      "2026-07-30T12:00:00.000Z",
    );
    const picture = validationPicture(
      "pre-revision-discovery-picture",
      document,
      "2026-07-30T12:00:01.000Z",
      [4, -6, 5],
      [-0.4, 0.8, -0.4],
    );
    picture.visibility = {
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    };
    picture.visibleObjects = picture.visibleObjects.filter(
      ({ kind }) => kind === "point-cloud",
    );
    const object = sceneObjectFor({
      id: "post-revision-object",
      objectDescription: "object discovered before CAD changed",
      discoveryPictureIds: [picture.pictureId],
      surfaceExtraction: {
        status: "queued",
        pictures: [],
        pointIds: [],
      },
      componentIds: [],
    });
    hub = new SessionHub("127.0.0.1", 0);
    const objectCreationGate = hub as unknown as {
      session: {
        revision: number;
        document: BrowserSceneDocument;
      };
      pictures: CameraCapture[];
      objectSurfaceExtractionInput: (
        candidate: SceneObjectState,
        pictureIds: string[],
      ) => ObjectSurfaceExtractionInput;
    };
    objectCreationGate.session = { revision: 1, document };
    objectCreationGate.pictures.push(picture);

    document.scene.modelRevision += 1;

    expect(
      objectCreationGate.objectSurfaceExtractionInput(
        object,
        [picture.pictureId],
      ),
    ).toMatchObject({
      objectId: "post-revision-object",
      pictures: [
        { pictureId: "pre-revision-discovery-picture" },
      ],
    });
  });

  it("runs object surface extraction after object creation and stores the result", async () => {
    cloudRoot = await mkdtemp(
      join(tmpdir(), "cadground-object-hook-test-"),
    );
    const visiblePointsPath = join(
      cloudRoot,
      "discovery-01.ply",
    );
    const generalVisiblePointsPath = join(
      cloudRoot,
      "general-01.ply",
    );
    await writeFile(
      generalVisiblePointsPath,
      visiblePointPly([
        { id: 1, point: [-100, -100, -100], pixel: [10, 10] },
        { id: 2, point: [100, 100, 100], pixel: [20, 20] },
      ]),
    );
    await writeFile(
      visiblePointsPath,
      visiblePointPly([
        { id: 101, point: [-4, 2, 6], pixel: [100, 100] },
        { id: 205, point: [3, 8, 10], pixel: [200, 200] },
      ]),
    );
    let finishExtraction:
      | ((result: ObjectSurfaceExtractionOutput) => void)
      | undefined;
    const extractionResult =
      new Promise<ObjectSurfaceExtractionOutput>((resolveResult) => {
        finishExtraction = resolveResult;
      });
    const extractor: ObjectSurfaceExtractor = vi.fn(
      async (input: ObjectSurfaceExtractionInput) => {
        expect(input.objectId).toBe("equipment-01");
        expect(input.objectDescription).toBe(
          "third rectangular enclosure from the west",
        );
        expect(input.pictures).toHaveLength(2);
        expect(input.pictures.map(({ pictureId }) => pictureId)).toEqual([
          "general-01",
          "discovery-01",
        ]);
        expect(input.outputDirectory).toBe(
          join(
            cloudRoot!,
            "scenes",
            "builtin--cube",
            "object-surfaces",
            "equipment-01",
          ),
        );
        return extractionResult;
      },
    );
    hub = new SessionHub(
      "127.0.0.1",
      0,
      cloudRoot,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "object-hook-test",
      cloudRoot,
      extractor,
    );
    await hub.start();

    const document = acceptedDocument(
      "2026-07-30T12:00:00.000Z",
    );
    const engine = new CadgroundEngine();
    engine.restore(document.scene);
    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "object-hook-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const generalPicture = validationPicture(
      "general-01",
      document,
      "2026-07-30T12:00:01.000Z",
      [10, -20, 15],
      [-0.4, 0.8, -0.4],
    );
    generalPicture.visibility = {
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    };
    generalPicture.geometry.visiblePoints!.path =
      generalVisiblePointsPath;
    const picture = validationPicture(
      "discovery-01",
      document,
      "2026-07-30T12:00:02.000Z",
      [4, -6, 5],
      [-0.4, 0.8, -0.4],
    );
    picture.visibility = {
      pointCloud: true,
      cad: false,
      residualHeatmap: false,
    };
    picture.geometry.visiblePoints!.path = visiblePointsPath;
    browser.send(
      JSON.stringify({
        kind: "picture.publish",
        pageId: "object-hook-page",
        picture: generalPicture,
      }),
    );
    browser.send(
      JSON.stringify({
        kind: "picture.publish",
        pageId: "object-hook-page",
        picture,
      }),
    );
    await vi.waitFor(() => {
      expect(
        (
          hub as unknown as {
            pictures: CameraCapture[];
          }
        ).pictures,
      ).toHaveLength(2);
    });

    const object = sceneObjectFor({
      id: "equipment-01",
      name: "Equipment 01",
      class: "manufactured",
      objectDescription:
        "third rectangular enclosure from the west",
      discoveryPictureIds: ["general-01", "discovery-01"],
      surfaceExtraction: {
        status: "queued",
        pictures: [],
        pointIds: [],
      },
      planningVolume: identityVolume(
        [-0.5, -0.5, -0.5],
        [0.5, 0.5, 0.5],
      ),
      representation: "unresolved",
      surfacePolicy: "not-applicable",
      status: "planned",
      componentIds: [],
    });
    const createRequest = nextMessage(browser, "request");
    const createCall = hub.call({
      type: "object.create",
      args: { object },
    });
    const create = await createRequest;
    if (create.command.type !== "object.create") {
      throw new Error("Expected an object.create command.");
    }
    expect(create.command.args.object.planningVolume).toEqual(
      object.planningVolume,
    );
    const created = engine.execute(create.command);
    const runningRequest = nextMessage(browser, "request");
    publishAndRespond(
      browser,
      "object-hook-page",
      create.id,
      created,
      {
        ...document,
        scene: {
          ...document.scene,
          ...engine.snapshot(),
        },
      },
    );
    await expect(createCall).resolves.toMatchObject({
      id: "equipment-01",
      surfaceExtraction: { status: "queued" },
    });

    const running = await runningRequest;
    if (running.command.type !== "object.update") {
      throw new Error("Expected a running object.update command.");
    }
    expect(running.command.args.patch).toMatchObject({
      surfaceExtraction: { status: "running" },
    });
    const runningObject = engine.execute(running.command);
    const runningDocument = {
      ...document,
      scene: {
        ...document.scene,
        ...engine.snapshot(),
      },
    };
    publishAndRespond(
      browser,
      "object-hook-page",
      running.id,
      runningObject,
      runningDocument,
    );
    await vi.waitFor(() => {
      expect(extractor).toHaveBeenCalledOnce();
    });
    expect(hub.hasActiveWork).toBe(true);

    const readyRequest = nextMessage(browser, "request");
    if (!finishExtraction) {
      throw new Error("Extraction did not start.");
    }
    finishExtraction({
      pictures: [
        {
          pictureId: "general-01",
          maskImagePath:
            "/state/object-surfaces/equipment-01/01-mask.png",
          coloredImagePath:
            "/state/object-surfaces/equipment-01/01-colored.png",
          pointIds: [101],
        },
        {
          pictureId: "discovery-01",
          maskImagePath:
            "/state/object-surfaces/equipment-01/02-mask.png",
          coloredImagePath:
            "/state/object-surfaces/equipment-01/02-colored.png",
          pointIds: [205, 309],
        },
      ],
      pointIds: [101, 205, 309],
      volume: identityVolume([-1, 3, 7], [2, 6, 9]),
    });
    const ready = await readyRequest;
    if (ready.command.type !== "object.update") {
      throw new Error("Expected a ready object.update command.");
    }
    expect(ready.command.args.patch).toMatchObject({
      planningVolume: identityVolume([-1, 3, 7], [2, 6, 9]),
      surfaceExtraction: {
        status: "ready",
        pointIds: [101, 205, 309],
      },
    });
    const readyObject = engine.execute(ready.command);
    publishAndRespond(
      browser,
      "object-hook-page",
      ready.id,
      readyObject,
      {
        ...runningDocument,
        scene: {
          ...runningDocument.scene,
          ...engine.snapshot(),
        },
      },
    );
    await vi.waitFor(async () => {
      await expect(
        hub!.call({ type: "scene.get" }),
      ).resolves.toMatchObject({
        objects: expect.arrayContaining([
          expect.objectContaining({
            id: "equipment-01",
            planningVolume: identityVolume([-1, 3, 7], [2, 6, 9]),
            surfaceExtraction: {
              status: "ready",
              pictures: expect.arrayContaining([
                expect.objectContaining({ pictureId: "general-01" }),
                expect.objectContaining({ pictureId: "discovery-01" }),
              ]),
              pointIds: [101, 205, 309],
            },
          }),
        ]),
      });
    });
    await vi.waitFor(() => expect(hub!.hasActiveWork).toBe(false));
    await hub.stop();
    hub = undefined;
    const persisted = parseSceneExport(
      await readFile(
        join(
          cloudRoot,
          "scenes",
          "builtin--cube",
          "scene",
          "latest.json",
        ),
        "utf8",
      ),
    );
    expect(
      persisted.document.scene.objects.find(
        ({ id }) => id === "equipment-01",
      ),
    ).toMatchObject({
      planningVolume: identityVolume([-1, 3, 7], [2, 6, 9]),
      surfaceExtraction: {
        status: "ready",
        pictures: expect.arrayContaining([
          expect.objectContaining({ pictureId: "general-01" }),
          expect.objectContaining({ pictureId: "discovery-01" }),
        ]),
        pointIds: [101, 205, 309],
      },
    });
  });

  it("allows inventory objects to share reusable atlas pictures", async () => {
    hub = new SessionHub(
      "127.0.0.1",
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "object-picture-reuse-test",
    );
    await hub.start();
    const document = acceptedDocument(
      "2026-07-30T12:00:00.000Z",
    );
    document.scene.objects.push(
      sceneObjectFor({
        id: "first-inventory-object",
        name: "First inventory object",
        discoveryPictureIds: [
          "general-picture",
          "atlas-side-view",
        ],
        componentIds: [],
      }),
    );
    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "object-picture-reuse-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const secondObject = sceneObjectFor({
      id: "second-inventory-object",
      name: "Second inventory object",
      objectDescription: "second object beside the first",
      discoveryPictureIds: [
        "general-picture",
        "atlas-side-view",
      ],
      surfaceExtraction: undefined,
      componentIds: [],
    });

    const requestMessage = nextMessage(browser, "request");
    const createCall = hub.call({
      type: "object.create",
      args: { object: secondObject },
    });
    const request = await requestMessage;
    if (request.command.type !== "object.create") {
      throw new Error("Expected an object.create command.");
    }
    const updatedDocument = structuredClone(document);
    updatedDocument.scene.objects.push(secondObject);
    publishAndRespond(
      browser,
      "object-picture-reuse-page",
      request.id,
      secondObject,
      updatedDocument,
    );
    await expect(createCall).resolves.toMatchObject({
      id: "second-inventory-object",
      discoveryPictureIds: [
        "general-picture",
        "atlas-side-view",
      ],
    });
  });

  it("records a visible failed state when object surface extraction fails", async () => {
    const extractor: ObjectSurfaceExtractor = async () => {
      throw new Error("segmentation failed loudly");
    };
    hub = new SessionHub(
      "127.0.0.1",
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "object-hook-failure-test",
      undefined,
      extractor,
    );
    await hub.start();
    const document = documentFor("cube", "Cube · PLY");
    document.scene.objects = [sceneObjectFor({ id: "failed-object", status: "planned", componentIds: [], objectDescription: "failed test object", discoveryPictureIds: ["failed-picture"] })];
    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(JSON.stringify({ kind: "hello", pageId: "failed-extraction", protocolVersion: BROWSER_PROTOCOL_VERSION, document }));
    await bootstrap;
    const updates: Array<Record<string, unknown>> = [];
    vi.spyOn(hub, "call").mockImplementation(async (command) => {
      if (command.type !== "object.update") {
        throw new Error("Expected only object.update commands.");
      }
      updates.push(command.args.patch);
      const state = hub as unknown as { sceneSessions: Map<string, { document: BrowserSceneDocument }> };
      Object.assign(state.sceneSessions.get("builtin:cube")!.document.scene.objects[0]!, command.args.patch);
      return null;
    });
    const input: ObjectSurfaceExtractionInput = {
      signal: new AbortController().signal,
      objectId: "failed-object",
      objectDescription: "failed test object",
      pictures: [
        {
          pictureId: "failed-picture",
          png: Buffer.from("test"),
          visiblePointsPath: "/tmp/failed-picture.ply",
        },
      ],
      outputDirectory: "/tmp/failed-object",
    };

    await (
      hub as unknown as {
        runObjectSurfaceExtraction(
          extractionInput: ObjectSurfaceExtractionInput,
          sceneKey: string,
        ): Promise<void>;
      }
    ).runObjectSurfaceExtraction(input, "builtin:cube");

    expect(updates).toEqual([
      {
        surfaceExtraction: {
          status: "running",
          pictures: [],
          pointIds: [],
        },
      },
      { surfaceExtraction: { status: "failed", pictures: [], pointIds: [], error: "segmentation failed loudly" } },
    ]);
    const state = hub as unknown as { sceneSessions: Map<string, { document: BrowserSceneDocument }> };
    expect(state.sceneSessions.get("builtin:cube")!.document.scene.objects[0]!.surfaceExtraction)
      .toEqual({ status: "failed", pictures: [], pointIds: [], error: "segmentation failed loudly" });
  });

  it("discards a completed background extraction after its object was deleted", async () => {
    const extractor: ObjectSurfaceExtractor = async () => ({
      pictures: [
        {
          pictureId: "deleted-picture",
          maskImagePath: "/tmp/deleted-mask.png",
          coloredImagePath: "/tmp/deleted-colored.png",
          pointIds: [1, 2, 3, 4],
        },
      ],
      pointIds: [1, 2, 3, 4],
      volume: identityVolume([0, 0, 0], [1, 1, 1]),
    });
    hub = new SessionHub(
      "127.0.0.1",
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "deleted-object-extraction-test",
      undefined,
      extractor,
    );
    await hub.start();
    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(JSON.stringify({ kind: "hello", pageId: "deleted-extraction", protocolVersion: BROWSER_PROTOCOL_VERSION, document: documentFor("cube", "Cube · PLY") }));
    await bootstrap;
    const updates: Array<Record<string, unknown>> = [];
    vi.spyOn(hub, "call").mockImplementation(async (command) => {
      if (command.type !== "object.update") {
        throw new Error("Expected only object.update commands.");
      }
      updates.push(command.args.patch);
      return null;
    });

    await (
      hub as unknown as {
        runObjectSurfaceExtraction(
          extractionInput: ObjectSurfaceExtractionInput,
          sceneKey: string,
        ): Promise<void>;
      }
    ).runObjectSurfaceExtraction({
      signal: new AbortController().signal,
      objectId: "deleted-object",
      objectDescription: "deleted test object",
      pictures: [
        {
          pictureId: "deleted-picture",
          png: Buffer.from("test"),
          visiblePointsPath: "/tmp/deleted-picture.ply",
        },
      ],
      outputDirectory: "/tmp/deleted-object",
    }, "builtin:cube");

    expect(updates).toEqual([
      {
        surfaceExtraction: {
          status: "running",
          pictures: [],
          pointIds: [],
        },
      },
    ]);
  });

  it("round-trips object creation, updates, merging, and recursive movement", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const engine = new CadgroundEngine();
    const shape = engine.addShape("box", {
      position: [0, 0, 0],
    });
    const surface = engine.addSurface("plane", {
      frame: { origin: [2, 0, 0] },
    });
    let document = documentFor("cube", "Cube · PLY");
    document.scene = {
      ...document.scene,
      ...engine.snapshot(),
    };

    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "object-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const shapeObject = sceneObjectFor({
      id: "object-shape",
      name: "Box object",
      componentIds: [shape.id],
    });
    const createShapeRequest = nextMessage(browser, "request");
    const createShapeCall = hub.call({
      type: "object.create",
      args: { object: shapeObject },
    });
    const createShape = await createShapeRequest;
    if (createShape.command.type !== "object.create") {
      throw new Error("Expected an object.create command.");
    }
    const createdShapeObject = engine.execute(createShape.command);
    document = structuredClone(document);
    document.scene = {
      ...document.scene,
      ...engine.snapshot(),
    };
    publishAndRespond(
      browser,
      "object-page",
      createShape.id,
      createdShapeObject,
      document,
    );
    await expect(createShapeCall).resolves.toMatchObject({
      id: "object-shape",
      componentIds: [shape.id],
    });

    const updateRequest = nextMessage(browser, "request");
    const updateCall = hub.call({
      type: "object.update",
      args: {
        id: "object-shape",
        patch: { notes: "Verified first object." },
      },
    });
    const update = await updateRequest;
    if (update.command.type !== "object.update") {
      throw new Error("Expected an object.update command.");
    }
    const updatedObject = engine.execute(update.command);
    document = structuredClone(document);
    document.scene = {
      ...document.scene,
      ...engine.snapshot(),
    };
    publishAndRespond(
      browser,
      "object-page",
      update.id,
      updatedObject,
      document,
    );
    await expect(updateCall).resolves.toMatchObject({
      id: "object-shape",
      notes: "Verified first object.",
    });

    const surfaceObject = sceneObjectFor({
      id: "object-surface",
      name: "Plane object",
      class: "context",
      planningVolume: identityVolume([1, -1, -0.01], [3, 1, 0.01]),
      surfacePolicy: "open",
      componentIds: [surface.id],
      color: "#4788d8",
    });
    const createSurfaceRequest = nextMessage(browser, "request");
    const createSurfaceCall = hub.call({
      type: "object.create",
      args: { object: surfaceObject },
    });
    const createSurface = await createSurfaceRequest;
    if (createSurface.command.type !== "object.create") {
      throw new Error("Expected an object.create command.");
    }
    const createdSurfaceObject = engine.execute(createSurface.command);
    document = structuredClone(document);
    document.scene = {
      ...document.scene,
      ...engine.snapshot(),
    };
    publishAndRespond(
      browser,
      "object-page",
      createSurface.id,
      createdSurfaceObject,
      document,
    );
    await expect(createSurfaceCall).resolves.toMatchObject({
      id: "object-surface",
      componentIds: [surface.id],
    });

    const mergeRequest = nextMessage(browser, "request");
    const mergeCall = hub.call({
      type: "object.merge",
      args: {
        ids: [shapeObject.id, surfaceObject.id],
        name: "Assembly",
      },
    });
    const merge = await mergeRequest;
    if (merge.command.type !== "object.merge") {
      throw new Error("Expected an object.merge command.");
    }
    const merged = engine.execute(merge.command);
    document = structuredClone(document);
    document.scene = {
      ...document.scene,
      ...engine.snapshot(),
    };
    publishAndRespond(
      browser,
      "object-page",
      merge.id,
      merged,
      document,
    );
    await expect(mergeCall).resolves.toMatchObject({
      id: "object-group-1",
      childObjectIds: [shapeObject.id, surfaceObject.id],
    });

    const moveRequest = nextMessage(browser, "request");
    const moveCall = hub.call({
      type: "object.move",
      args: {
        id: "object-group-1",
        translation: [1, 2, 3],
      },
    });
    const move = await moveRequest;
    if (move.command.type !== "object.move") {
      throw new Error("Expected an object.move command.");
    }
    const moved = engine.execute(move.command);
    document = structuredClone(document);
    document.scene = {
      ...document.scene,
      ...engine.snapshot(),
    };
    publishAndRespond(
      browser,
      "object-page",
      move.id,
      moved,
      document,
    );
    await expect(moveCall).resolves.toMatchObject({
      translation: [1, 2, 3],
    });
    await expect(hub.call({ type: "scene.get" })).resolves.toMatchObject({
      objects: expect.arrayContaining([
        expect.objectContaining({
          id: "object-group-1",
          name: "Assembly",
          childObjectIds: [shapeObject.id, surfaceObject.id],
        }),
        expect.objectContaining({
          id: shapeObject.id,
          parentObjectId: "object-group-1",
        }),
        expect.objectContaining({
          id: surfaceObject.id,
          parentObjectId: "object-group-1",
        }),
      ]),
      shapes: [{ id: shape.id, position: [1, 2, 3] }],
      surfaces: [
        {
          id: surface.id,
          frame: { origin: [3, 2, 3] },
        },
      ],
    });
  });

  it("keeps stale browser clients synchronized without executing commands on them", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const document = documentFor("cube", "Cube · PLY");

    const stale = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(stale);
    const staleBootstrap = nextMessage(stale, "session.bootstrap");
    stale.send(
      JSON.stringify({
        kind: "hello",
        pageId: "stale-page",
        document,
      }),
    );
    await staleBootstrap;
    expect(hub.browserCount).toBe(0);

    const current = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(current);
    const currentAccepted = nextMessage(current, "protocol.accepted");
    const currentBootstrap = nextMessage(current, "session.bootstrap");
    current.send(
      JSON.stringify({
        kind: "hello",
        pageId: "current-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await expect(currentAccepted).resolves.toEqual({
      kind: "protocol.accepted",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
    });
    await currentBootstrap;
    expect(hub.browserCount).toBe(1);

    stale.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "stale-page",
        document: documentFor("demo", "Stale demo"),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(hub.call({ type: "scene.get" })).resolves.toMatchObject({
      pointCloud: { name: "Cube · PLY" },
    });

    const requestMessage = nextMessage(current, "request");
    const resetCall = hub.call({ type: "camera.reset" });
    const request = await requestMessage;
    publishAndRespond(
      current,
      "current-page",
      request.id,
      document.scene.camera,
      document,
    );

    await expect(resetCall).resolves.toEqual(document.scene.camera);
  });

  it("resets shared traces, pictures, and reconstruction history", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();
    const document = acceptedDocument("2026-07-23T12:00:00.000Z");
    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "reset-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    await hub.call({
      type: "trace.record",
      args: {
        entry: {
          id: "trace-before-reset",
          tool: "add_shape",
          phase: "completed",
          timestamp: "2026-07-23T12:00:01.000Z",
        },
      },
    });
    browser.send(
      JSON.stringify({
        kind: "picture.publish",
        pageId: "reset-page",
        picture: validationPicture(
          "picture-before-reset",
          document,
          "2026-07-23T12:00:02.000Z",
          [5, -6, 5],
          [-0.5, 0.6, -0.6],
        ),
      }),
    );
    await vi.waitFor(() => {
      expect(
        (hub as unknown as { pictures: CameraCapture[] }).pictures,
      ).toHaveLength(1);
    });
    (
      hub as unknown as {
        reconstruction?: ReconstructionRunState;
      }
    ).reconstruction = {
      id: "old-run",
      status: "completed",
      model: "gpt-5.6-sol",
      maxQaDepth: 0,
      completedQaDepth: 0,
      stages: [],
      qaReports: [],
      startedAt: "2026-07-23T12:00:00.000Z",
      updatedAt: "2026-07-23T12:00:03.000Z",
      finishedAt: "2026-07-23T12:00:03.000Z",
      message: "Reconstruction completed.",
    };

    const resetBroadcast = nextMessage(browser, "workspace.reset");
    const response = await fetch(`${hub.origin}/session/reset`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:5173",
      },
    });
    expect(response.status).toBe(200);
    await resetBroadcast;
    expect(await response.json()).toEqual({
      ok: true,
      cleared: {
        traces: 1,
        pictures: 1,
        registrationReviews: 0,
        relationshipReviews: 0,
        reconstruction: true,
      },
    });

    const late = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(late);
    const lateBootstrap = nextMessage(late, "session.bootstrap");
    late.send(
      JSON.stringify({
        kind: "hello",
        pageId: "after-reset",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    const lateState = await lateBootstrap;
    expect(lateState).toMatchObject({
      traces: [],
      pictures: [],
    });
    expect(lateState.reconstruction).toBeUndefined();
  });

  it("starts only one local Codex reconstruction and enforces its quality gate", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;
    const launches: Array<{
      command: string;
      args: string[];
      options: SpawnOptions;
    }> = [];

    cloudRoot = await mkdtemp(
      join(tmpdir(), "cadground-reconstruction-run-test-"),
    );
    const reconstructionRoot = join(cloudRoot, "reconstructions");
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(cloudRoot, "clouds"),
      (command, args, options) => {
        launches.push({ command, args, options });
        return child;
      },
      join(cloudRoot, "conversions"),
      join(cloudRoot, "poisson"),
      join(cloudRoot, "geometry"),
      reconstructionRoot,
    );
    await hub.start();

    const continuationDocument = documentFor("cube", "Cube · PLY");
    continuationDocument.scene.shapes.push({
      id: "shape-1",
      name: "Existing first-pass wall",
      kind: "box",
      position: [0, 0, 1],
      parameters: { size: [2, 0.2, 2] },
      color: "#4788d8",
      visible: true,
    });
    continuationDocument.scene.regions.push({
      id: "region-1",
      name: "Existing inspection region",
      volume: identityVolume([-1, -1, 0], [1, 1, 2]),
      sourcePointCount: 8,
      eligiblePointCount: 8,
      mode: "inspect",
    });
    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "reconstruction-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: continuationDocument,
      }),
    );
    await bootstrap;

    const startedRecord = nextMessage(browser, "reconstruction.record");
    const started = await fetch(`${hub.origin}/reconstruct`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
      },
      body: JSON.stringify({
        instructions:
          "This is a paper roll; disconnected fragments are scan noise.",
      }),
    });
    expect(started.status).toBe(202);
    const startedRun = (await startedRecord).run;
    expect(startedRun).toMatchObject({
      status: "running",
      instructions:
        "This is a paper roll; disconnected fragments are scan noise.",
      artifactDirectory: expect.stringContaining(
        "reconstructions/builtin--cube/cube--",
      ),
      sceneExportPath: expect.stringContaining("scene/latest.json"),
    });
    expect(await hub.call({ type: "scene.get" })).toMatchObject({
      shapes: [{ id: "shape-1", name: "Existing first-pass wall" }],
      regions: [{ id: "region-1", mode: "inspect" }],
    });

    const pausedRecord = nextMessage(browser, "reconstruction.record");
    const paused = await fetch(`${hub.origin}/reconstruct/pause`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:5173",
      },
    });
    expect(paused.status).toBe(200);
    expect((await pausedRecord).run.status).toBe("paused");
    expect(child.kill).toHaveBeenCalledWith("SIGSTOP");

    const duplicate = await fetch(`${hub.origin}/reconstruct`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
      },
    });
    expect(duplicate.status).toBe(409);

    const resumedRecord = nextMessage(browser, "reconstruction.record");
    const resumed = await fetch(`${hub.origin}/reconstruct/resume`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:5173",
      },
    });
    expect(resumed.status).toBe(200);
    expect((await resumedRecord).run.status).toBe("running");
    expect(child.kill).toHaveBeenCalledWith("SIGCONT");

    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      command: "codex",
      args: expect.arrayContaining([
        "exec",
        "--yolo",
        "--model",
        "gpt-6.3-astra",
        "--config",
        'model_reasoning_effort="xhigh"',
        "--json",
      ]),
      options: {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: expect.objectContaining({
          CADGROUND_RUN_ID: startedRun.id,
          CADGROUND_RUN_DIRECTORY: startedRun.artifactDirectory,
          CADGROUND_REPORT_PATH: expect.stringContaining(
            "reconstruction-report.md",
          ),
        }),
      },
    });
    const prompt = launches[0]!.args.at(-1)!.replace(/\s+/g, " ");
    expect(prompt).toContain(
      "Perform the requested reconstruction in the point cloud already selected in the live CADground scene. Choose and follow only the applicable CADground skills available under .agents/skills/. The CADground MCP server and its tools are already attached to this Codex process. Call the CADground MCP tools directly. Never search for an MCP transport, inspect MCP or hub source code, write a custom MCP client, or use the shell to operate CADground.",
    );
    expect(prompt).not.toContain("USE THE ATLAS SHORT PATH FIRST");
    expect(prompt).not.toContain("CREATE_OBJECT REGISTERS IDENTITY");
    expect(prompt).not.toContain(
      ".agents/skills/cadoperator/SKILL.md",
    );
    expect(prompt).not.toContain(
      ".agents/skills/cadground-full-scene-reconstruction/SKILL.md",
    );
    expect(prompt).toContain("Human-provided reconstruction instructions");
    expect(prompt).toContain(
      "This is a paper roll; disconnected fragments are scan noise.",
    );
    expect(prompt).toContain("Durable run folder");
    expect(prompt).toContain(startedRun.artifactDirectory!);

    const reportRecord = nextMessage(browser, "reconstruction.record");
    stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: "Reconstruction report",
        },
      })}\n`,
    );
    expect((await reportRecord).run.finalMessage).toBe(
      "Reconstruction report",
    );

    const completedRecord = nextMessage(browser, "reconstruction.record");
    child.emit("close", 0, null);
    const completed = await completedRecord;
    expect(completed).toMatchObject({
      run: {
        status: "partial",
        message:
          "Reconstruction stopped before the quality gate passed.",
        finalMessage: "Reconstruction report",
        qualityGate: {
          passed: false,
          reasons: expect.arrayContaining([
            "No fit evaluation was recorded after reconstruction.",
          ]),
        },
      },
    });
    await hub.stop();
    hub = undefined;
    expect(
      await readFile(
        join(startedRun.artifactDirectory!, "run.json"),
        "utf8",
      ),
    ).toContain('"status": "partial"');
    expect(
      parseSceneExport(
        await readFile(startedRun.sceneExportPath!, "utf8"),
      ).document.scene.shapes,
    ).toContainEqual(
      expect.objectContaining({ id: "shape-1" }),
    );
  });

  it("resumes an exact Codex session without rewriting its assignment", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;
    const launches: Array<{
      command: string;
      args: string[];
      options: SpawnOptions;
    }> = [];
    hub = new SessionHub(
      "127.0.0.1",
      0,
      undefined,
      (command, args, options) => {
        launches.push({ command, args, options });
        return child;
      },
    );
    await hub.start();

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "exact-session-resume-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: documentFor("cube", "Cube · PLY"),
      }),
    );
    await bootstrap;

    const sessionId = "019fb96f-5859-7ae0-a37a-65547bc92947";
    const response = await fetch(`${hub.origin}/reconstruct`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
      },
      body: JSON.stringify({
        instructions: "Original assignment kept only as run metadata.",
        resumeSessionId: sessionId,
      }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      run: {
        status: "running",
        instructions: "Original assignment kept only as run metadata.",
      },
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]?.args).toEqual([
      "exec",
      "resume",
      "--dangerously-bypass-approvals-and-sandbox",
      ...CODEX_MODEL_CATALOG_ARGS,
      "--model",
      "gpt-6.3-astra",
      "--config",
      'model_reasoning_effort="xhigh"',
      "--json",
      sessionId,
      "Continue.",
    ]);
    expect(launches[0]?.args).not.toContain(
      "Original assignment kept only as run metadata.",
    );

    child.emit("close", 0, null);
    await hub.stop();
    hub = undefined;
  });

  it("orchestrates bounded QA repair rounds and records stage cost", async () => {
    const children: Array<
      ChildProcess & {
        stdout: PassThrough;
        stderr: PassThrough;
      }
    > = [];
    const launches: Array<{
      command: string;
      args: string[];
      options: SpawnOptions;
    }> = [];
    const newChild = (): ChildProcess & {
      stdout: PassThrough;
      stderr: PassThrough;
    } =>
      Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess & {
        stdout: PassThrough;
        stderr: PassThrough;
      };

    cloudRoot = await mkdtemp(
      join(tmpdir(), "cadground-qa-orchestration-test-"),
    );
    const reconstructionRoot = join(cloudRoot, "reconstructions");
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(cloudRoot, "clouds"),
      (command, args, options) => {
        launches.push({ command, args, options });
        const child = newChild();
        children.push(child);
        return child;
      },
      join(cloudRoot, "conversions"),
      join(cloudRoot, "poisson"),
      join(cloudRoot, "geometry"),
      reconstructionRoot,
    );
    await hub.start();

    const document = acceptedDocument(
      new Date(Date.now() - 5_000).toISOString(),
    );
    const browser = await openSocket(
      `${hub.origin.replace("http", "ws")}/ws`,
    );
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "qa-orchestration-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const response = await fetch(`${hub.origin}/reconstruct`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
      },
      body: JSON.stringify({
        maxQaDepth: 1,
      }),
    });
    expect(response.status).toBe(202);
    const started = (await response.json()) as {
      run: ReconstructionRunState;
    };
    expect(started.run).toMatchObject({
      maxQaDepth: 1,
      completedQaDepth: 0,
      stages: [
        expect.objectContaining({
          kind: "builder",
          round: 0,
          status: "running",
        }),
      ],
    });

    children[0]!.stdout.write(
      `${JSON.stringify({
        type: "thread.started",
        thread_id: "builder-session-1",
      })}\n${JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 1_000,
          cached_input_tokens: 600,
          output_tokens: 200,
        },
      })}\n`,
    );
    children[0]!.emit("close", 0, null);

    await vi.waitFor(() => expect(launches).toHaveLength(2));
    expect(launches[1]!.args).toEqual(
      expect.arrayContaining([
        "--output-schema",
        expect.stringContaining("qa-report.schema.json"),
      ]),
    );
    const qaStagePrompt = launches[1]!.args.at(-1)!.replace(/\s+/g, " ");
    expect(qaStagePrompt).toContain(
      "skills available under .agents/skills/",
    );
    expect(qaStagePrompt).not.toContain(
      ".agents/skills/cadground-reconstruction-qa/SKILL.md",
    );
    expect(qaStagePrompt).not.toContain(
      ".agents/skills/cadoperator/SKILL.md",
    );
    expect(launches[1]!.options.env).toEqual(
      expect.objectContaining({
        CADGROUND_AGENT_ROLE: "qa",
        CADGROUND_STAGE_ROUND: "1",
      }),
    );

    const qaRun = (
      hub as unknown as { reconstruction: ReconstructionRunState }
    ).reconstruction;
    const qaStage = qaRun.stages.at(-1)!;
    const capturedAt = new Date(
      Date.parse(qaStage.startedAt) + 1_000,
    ).toISOString();
    const qaPictures = [
      validationPicture(
        "qa-picture-1",
        document,
        capturedAt,
        [5, 0, 0],
        [-1, 0, 0],
      ),
      validationPicture(
        "qa-picture-2",
        document,
        capturedAt,
        [0, 5, 0],
        [0, -1, 0],
      ),
      validationPicture(
        "qa-picture-3",
        document,
        capturedAt,
        [0, 0, 5],
        [0, 0, -1],
      ),
    ];
    for (const picture of qaPictures) {
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "qa-orchestration-page",
          picture,
        }),
      );
    }
    await vi.waitFor(() =>
      expect(
        (
          hub as unknown as {
            pictures: CameraCapture[];
          }
        ).pictures,
      ).toHaveLength(3),
    );

    const qaReport = {
      verdict: "fail",
      auditedModelRevision: document.scene.modelRevision,
      summary: "The cube is visibly shifted.",
      pictureIds: qaPictures.map(({ pictureId }) => pictureId),
      observedInventory: [
        {
          name: "Cube",
          kind: "structure",
          evidencePictureIds: ["qa-picture-1"],
        },
      ],
      findings: [
        {
          severity: "major",
          category: "position",
          // Legacy reports mixed root object and component IDs here.
          objectIds: ["cube-01", "shape-1"],
          description: "The CAD silhouette is shifted from the cloud.",
          evidencePictureIds: ["qa-picture-1"],
          requiredAction: "Refit the cube from cloud-picked anchors.",
        },
      ],
    };
    children[1]!.stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: JSON.stringify(qaReport),
        },
      })}\n${JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 400,
          cached_input_tokens: 100,
          output_tokens: 80,
        },
      })}\n`,
    );
    children[1]!.emit("close", 0, null);

    await vi.waitFor(() => expect(launches).toHaveLength(3));
    expect(
      (
        hub as unknown as {
          reconstruction: ReconstructionRunState;
        }
      ).reconstruction.qaReports[0]?.findings[0],
    ).toMatchObject({
      objectIds: ["cube-01"],
      componentIds: ["shape-1"],
    });
    expect(launches[2]!.args.slice(0, 3)).toEqual([
      "exec",
      "resume",
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(launches[2]!.args).toContain("builder-session-1");
    expect(launches[2]!.args.at(-1)).toContain(
      "Independent QA round 1 rejected",
    );
    expect(launches[2]!.options.env).toEqual(
      expect.objectContaining({
        CADGROUND_AGENT_ROLE: "builder",
        CADGROUND_STAGE_ROUND: "1",
      }),
    );

    const repairRun = (
      hub as unknown as { reconstruction: ReconstructionRunState }
    ).reconstruction;
    const repairStage = repairRun.stages.at(-1)!;
    await hub.call({
      type: "trace.record",
      args: {
        entry: {
          id: "repair-tool-1",
          tool: "pick",
          phase: "completed",
          timestamp: new Date().toISOString(),
          runId: repairRun.id,
          stageId: repairStage.id,
          agentRole: "builder",
          durationMs: 1_250,
        },
      },
    });
    children[2]!.stdout.write(
      `${JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 700,
          cached_input_tokens: 300,
          output_tokens: 120,
        },
      })}\n`,
    );
    children[2]!.emit("close", 0, null);

    await vi.waitFor(() =>
      expect(
        (
          hub as unknown as {
            reconstruction: ReconstructionRunState;
          }
        ).reconstruction.status,
      ).toBe("partial"),
    );
    const finished = (
      hub as unknown as { reconstruction: ReconstructionRunState }
    ).reconstruction;
    expect(finished).toMatchObject({
      maxQaDepth: 1,
      completedQaDepth: 1,
      stages: [
        {
          kind: "builder",
          round: 0,
          status: "completed",
          tokenUsage: {
            inputTokens: 1_000,
            cachedInputTokens: 600,
            outputTokens: 200,
            totalTokens: 1_200,
          },
        },
        {
          kind: "qa",
          round: 1,
          status: "completed",
          tokenUsage: {
            totalTokens: 480,
          },
        },
        {
          kind: "builder",
          round: 1,
          status: "completed",
          tokenUsage: {
            totalTokens: 820,
          },
          toolUsage: {
            callCount: 1,
            durationMs: 1_250,
            byTool: {
              pick: {
                callCount: 1,
                failedCallCount: 0,
                durationMs: 1_250,
              },
            },
          },
        },
      ],
      qaReports: [
        expect.objectContaining({
          round: 1,
          verdict: "fail",
        }),
      ],
      qualityGate: {
        passed: false,
        reasons: expect.arrayContaining([
          expect.stringContaining("Maximum QA depth 1 was reached"),
        ]),
      },
    });

    await hub.stop();
    hub = undefined;
    expect(
      await readFile(
        join(
          finished.artifactDirectory!,
          "qa",
          "round-01.json",
        ),
        "utf8",
      ),
    ).toContain('"verdict": "fail"');
    expect(
      await readFile(
        join(
          finished.artifactDirectory!,
          "stages",
          qaStage.id,
          "codex-events.jsonl",
        ),
        "utf8",
      ),
    ).toContain('"type":"turn.completed"');
  });

  it("stops an active Codex reconstruction on request", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;
    hub = new SessionHub(
      "127.0.0.1",
      0,
      undefined,
      () => child,
    );
    await hub.start();

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "stop-reconstruction-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: documentFor("cube", "Cube · PLY"),
      }),
    );
    await bootstrap;

    const startedRecord = nextMessage(browser, "reconstruction.record");
    await fetch(`${hub.origin}/reconstruct`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:5173",
      },
    });
    await startedRecord;

    const stoppingRecord = nextMessage(browser, "reconstruction.record");
    const stopped = await fetch(`${hub.origin}/reconstruct/stop`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:5173",
      },
    });
    expect(stopped.status).toBe(200);
    expect((await stoppingRecord).run.status).toBe("stopping");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");

    const stoppedRecord = nextMessage(browser, "reconstruction.record");
    child.emit("close", null, "SIGTERM");
    expect(await stoppedRecord).toMatchObject({
      run: {
        status: "stopped",
        message: "Reconstruction stopped by the user.",
      },
    });
  });

  it("keeps diverse view evidence when the current fit is unaccepted", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;
    hub = new SessionHub(
      "127.0.0.1",
      0,
      undefined,
      () => child,
    );
    await hub.start();

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "partial-fit-view-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: documentFor("cube", "Cube · PLY"),
      }),
    );
    await bootstrap;

    const startedRecord = nextMessage(browser, "reconstruction.record");
    const response = await fetch(`${hub.origin}/reconstruct`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:5173",
      },
    });
    const started = (await response.json()) as {
      run: { startedAt: string };
    };
    await startedRecord;

    const document = acceptedDocument(started.run.startedAt);
    document.scene.fitEvaluation!.accepted = false;
    document.scene.fitEvaluation!.reasons = [
      "Cloud-to-CAD coverage remains below target.",
    ];
    browser.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "partial-fit-view-page",
        document,
      }),
    );
    await vi.waitFor(async () => {
      const scene = await hub!.call({ type: "scene.get" });
      expect(scene).toMatchObject({
        fitEvaluation: { accepted: false },
      });
    });

    const capturedAt = new Date(
      Date.parse(started.run.startedAt) + 2_000,
    ).toISOString();
    const pictures = [
      validationPicture(
        "partial-picture-a",
        document,
        capturedAt,
        [5, -6, 5],
        [-0.5, 0.6, -0.6],
      ),
      validationPicture(
        "partial-picture-b",
        document,
        capturedAt,
        [-5, -6, 5],
        [0.5, 0.6, -0.6],
      ),
      validationPicture(
        "partial-picture-c",
        document,
        capturedAt,
        [0, 6, 8],
        [0, -0.6, -0.8],
      ),
    ];
    for (const picture of pictures) {
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "partial-fit-view-page",
          picture,
        }),
      );
    }
    await vi.waitFor(() => {
      const recordedPictures = (
        hub as unknown as { pictures: CameraCapture[] }
      ).pictures;
      expect(recordedPictures).toHaveLength(3);
    });

    const quality = (
      hub as unknown as {
        evaluateReconstructionQuality: () => {
          passed: boolean;
          reasons: string[];
          qualifyingPictureIds: string[];
        };
      }
    ).evaluateReconstructionQuality();
    expect(quality).toMatchObject({
      passed: false,
      qualifyingPictureIds: [],
      reasons: expect.arrayContaining([
        "Object cube-01: Evidence: the object has no bound scene-atlas pictures.",
      ]),
    });
    expect(quality.reasons).not.toContain(
      "Fit: Cloud-to-CAD coverage remains below target.",
    );
  });

  it("does not require direct registration reviews for inferred-only geometry", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();

    const document = acceptedDocument(new Date().toISOString());
    document.scene.shapes.push({
      id: "shape-2",
      name: "Occluded wall continuation",
      kind: "box",
      position: [2, 0, 0],
      parameters: { size: [2, 2, 2] },
      color: "#4788d8",
      visible: true,
    });
    document.scene.objects[0]!.componentIds = [
      "shape-1",
      "shape-2",
    ];
    document.scene.objects[0]!.inferredComponentIds = [
      "shape-2",
    ];
    document.scene.objects[0]!.inferenceReason =
      "The observed wall planes continue behind the fixed cabinet.";

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "inferred-registration-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const validation = await hub.call({ type: "reconstructionGate.get" });
    expect(validation).toMatchObject({
      registrationTargets: [
        {
          id: "cube-01",
          componentIds: ["shape-1"],
        },
      ],
    });
  });

  it("does not require a second placement-proxy review for manufactured items", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();

    const document = acceptedDocument(new Date().toISOString());
    const object = document.scene.objects[0]!;
    object.class = "manufactured";

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "placement-calibration-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const gate = await hub.call({ type: "reconstructionGate.get" });
    expect(gate).toMatchObject({
      objects: [
        {
          id: "cube-01",
          passed: false,
          reasons: expect.arrayContaining([
            "Evidence: the object has no bound scene-atlas pictures.",
          ]),
        },
      ],
    });
    expect(
      (gate as { objects: Array<{ reasons: string[] }> }).objects[0]!
        .reasons,
    ).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining("placement proxy"),
      ]),
    );
  });

  it("blocks unresolved intersections until they are reviewed from two views", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();

    const document = acceptedDocument(new Date().toISOString());
    document.scene.shapes.push({
      id: "shape-2",
      name: "Box 2",
      kind: "box",
      position: [1.5, 0, 0],
      parameters: { size: [2, 2, 2] },
      color: "#4788d8",
      visible: true,
    });

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "relationship-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;

    const capturedAt = new Date().toISOString();
    const pictures = [
      validationPicture(
        "relationship-a",
        document,
        capturedAt,
        [5, -6, 5],
        [-0.5, 0.6, -0.6],
      ),
      validationPicture(
        "relationship-b",
        document,
        capturedAt,
        [-5, -6, 5],
        [0.5, 0.6, -0.6],
      ),
    ];
    for (const picture of pictures) {
      picture.visibleObjects.push({
        id: "shape-2",
        label: "A3",
        kind: "shape.box",
        screenBounds: { min: [650, 190], max: [990, 610] },
        screenCenter: [820, 400],
        distance: 8,
        visibility: "full",
      });
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "relationship-page",
          picture,
        }),
      );
    }
    await vi.waitFor(() => {
      const recordedPictures = (
        hub as unknown as { pictures: CameraCapture[] }
      ).pictures;
      expect(recordedPictures).toHaveLength(2);
    });

    const before = await hub.call({ type: "reconstructionGate.get" });
    expect(before).toMatchObject({
      unownedComponentIds: ["shape-2"],
      unresolvedRelationships: [
        {
          pairId: "shape-1::shape-2",
          kind: "intersection",
          approximate: false,
        },
      ],
    });

    const reviewed = await hub.call({
      type: "relationship.review",
      args: {
        leftId: "shape-1",
        rightId: "shape-2",
        relationship: "intentional-penetration",
        pictureIds: ["relationship-a", "relationship-b"],
        notes:
          "The boxes intentionally penetrate as a joined structural assembly.",
      },
    });
    expect(reviewed).toMatchObject({
      resolved: true,
      relationship: {
        pairId: "shape-1::shape-2",
        kind: "intersection",
      },
    });

    const after = await hub.call({ type: "reconstructionGate.get" });
    expect(after).toMatchObject({
      unresolvedRelationships: [],
    });
  });

  it("requires point-backed side-on evidence before accepting an attached boundary crossing", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();

    const capturedAt = new Date().toISOString();
    const document = acceptedDocument(capturedAt);
    document.scene.regions.push({
      id: "region-1",
      name: "Cube exact region",
      volume: identityVolume([-1, -1, -1], [1, 1, 1]),
      sourcePointCount: 8,
      eligiblePointCount: 8,
      mode: "inspect",
    });
    document.scene.objects.push(
      sceneObjectFor({
        id: "support-01",
        name: "Support",
        class: "structure",
        representation: "unresolved",
        status: "planned",
        componentIds: [],
        assignedDroneId: undefined,
      }),
    );
    const evidence = reconstructionEvidencePictures(
      "boundary-resolution",
      document,
      capturedAt,
      "cube-01",
      "region-1",
    );
    for (const picture of evidence.pictures) {
      const crossing =
        picture.regionBoundsImage?.regionBounds[0]?.boundaryCrossing.find(
          ({ face }) => face === "+x",
        );
      if (!crossing) {
        continue;
      }
      crossing.crossingMatchCount = 12;
      crossing.crossingCellCount = 4;
      crossing.likelyClipped = true;
      crossing.crossingClusters = [
        {
          id: "cluster-1",
          crossingMatchCount: 12,
          crossingCellCount: 4,
          outsidePointIds: [100, 101, 102, 103],
          tangentialBounds: {
            min: [-0.2, -0.2],
            max: [0.2, 0.2],
          },
        },
      ];
    }
    evidence.evidence.measurement.boundaryReviews = [
      {
        face: "+x",
        clusterId: "cluster-1",
        classification: "target-continuation",
        evidencePictureIds: [
          evidence.evidence.measurement.regionBoundsPictureIds.positiveY,
          evidence.evidence.measurement.regionBoundsPictureIds.positiveZ,
        ],
        crossingPointIds: [100, 101, 102],
        notes: "The target continues across the positive X boundary.",
      },
    ];
    document.scene.objects[0]!.regionId = "region-1";
    document.scene.objects[0]!.reconstructionEvidence =
      evidence.evidence;

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "boundary-resolution-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;
    for (const picture of evidence.pictures) {
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "boundary-resolution-page",
          picture,
        }),
      );
    }
    await vi.waitFor(() =>
      expect(
        (hub as unknown as { pictures: CameraCapture[] }).pictures,
      ).toHaveLength(18),
    );

    const clipped = (await hub.call({
      type: "reconstructionGate.get",
    })) as { objects: Array<{ id: string; measurementEvidencePassed: boolean; reasons: string[] }> };
    expect(
      clipped.objects.find(({ id }) => id === "cube-01"),
    ).toMatchObject({
      measurementEvidencePassed: false,
      reasons: expect.arrayContaining([
        expect.stringContaining("is target continuation"),
      ]),
    });

    document.scene.objects[0]!.reconstructionEvidence!.measurement!.boundaryReviews![0] = {
      face: "+x",
      clusterId: "cluster-1",
      classification: "attachment-interface",
      evidencePictureIds: [
        evidence.evidence.measurement.regionBoundsPictureIds.positiveY,
        evidence.evidence.measurement.regionBoundsPictureIds.positiveZ,
      ],
      crossingPointIds: [100, 101, 102],
      relatedObjectId: "support-01",
      notes:
        "The crossing is the localized interface with the inventoried support.",
    };
    browser.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "boundary-resolution-page",
        document,
      }),
    );
    await vi.waitFor(async () => {
      const accepted = (await hub!.call({
        type: "reconstructionGate.get",
      })) as { objects: Array<{ id: string; measurementEvidencePassed: boolean }> };
      expect(
        accepted.objects.find(({ id }) => id === "cube-01"),
      ).toMatchObject({ measurementEvidencePassed: true });
    });
  });

  it("accepts ready atlas evidence and shared final overlays without a point region", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();

    const document = acceptedDocument("2026-08-04T12:00:00.000Z");
    const object = document.scene.objects[0]!;
    object.status = "modeled";
    object.discoveryPictureIds = ["atlas-a", "atlas-b"];
    object.planningVolume = identityVolume([-1, -1, -1], [1, 1, 1]);
    object.surfaceExtraction = {
      status: "ready",
      pictures: [
        {
          pictureId: "atlas-a",
          maskImagePath: "/tmp/atlas-a-mask.png",
          coloredImagePath: "/tmp/atlas-a-colored.png",
          pointIds: [1, 2, 3, 4],
        },
        {
          pictureId: "atlas-b",
          maskImagePath: "/tmp/atlas-b-mask.png",
          coloredImagePath: "/tmp/atlas-b-colored.png",
          pointIds: [3, 4, 5, 6],
        },
      ],
      pointIds: [1, 2, 3, 4, 5, 6],
    };

    const atlasPictures = [
      validationPicture(
        "atlas-a",
        document,
        "2026-08-04T12:00:01.000Z",
        [5, 0, 2],
        [-1, 0, 0],
      ),
      validationPicture(
        "atlas-b",
        document,
        "2026-08-04T12:00:02.000Z",
        [-5, 0, 2],
        [1, 0, 0],
      ),
    ];
    for (const picture of atlasPictures) {
      picture.visibility = {
        pointCloud: true,
        cad: false,
        residualHeatmap: false,
      };
      picture.visibleObjects = picture.visibleObjects.filter(
        ({ kind }) => kind === "point-cloud",
      );
    }

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "atlas-short-path-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;
    (
      hub as unknown as {
        sceneAtlas: {
          version: 1;
          key: string;
          scenePointAssetId: string;
          scenePointCount: number;
          pictureIds: string[];
          patches: [];
          updatedAt: string;
        };
      }
    ).sceneAtlas = {
      version: 1,
      key: "builtin:demo:scene-points",
      scenePointAssetId: "scene-points",
      scenePointCount: document.scene.pointCloud.pointCount,
      pictureIds: ["atlas-a", "atlas-b"],
      patches: [],
      updatedAt: "2026-08-04T12:00:02.000Z",
    };
    for (const picture of atlasPictures) {
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "atlas-short-path-page",
          picture,
        }),
      );
    }
    await vi.waitFor(() =>
      expect(
        (hub as unknown as { pictures: CameraCapture[] }).pictures,
      ).toHaveLength(2),
    );

    const measured = (await hub.call({
      type: "reconstructionGate.get",
    })) as {
      objects: Array<{
        id: string;
        measurementEvidencePassed: boolean;
        finalEvidencePassed: boolean;
      }>;
    };
    expect(measured.objects.find(({ id }) => id === "cube-01")).toMatchObject({
      measurementEvidencePassed: true,
      finalEvidencePassed: false,
    });

    const overlayPictures = [
      validationPicture(
        "shared-overlay-a",
        document,
        "2026-08-04T12:00:03.000Z",
        [5, 0, 2],
        [-1, 0, 0],
      ),
      validationPicture(
        "shared-overlay-b",
        document,
        "2026-08-04T12:00:04.000Z",
        [0, 5, 2],
        [0, -1, 0],
      ),
    ];
    for (const picture of overlayPictures) {
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "atlas-short-path-page",
          picture,
        }),
      );
    }
    await vi.waitFor(() =>
      expect(
        (hub as unknown as { pictures: CameraCapture[] }).pictures,
      ).toHaveLength(4),
    );
    object.reconstructionEvidence = {
      final: {
        modelRevision: document.scene.modelRevision,
        sharedOverlayPictureIds: [
          "shared-overlay-a",
          "shared-overlay-b",
        ],
      },
    };
    browser.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "atlas-short-path-page",
        document,
      }),
    );
    await vi.waitFor(async () => {
      const state = (await hub!.call({
        type: "reconstructionGate.get",
      })) as {
        objects: Array<{ id: string; finalEvidencePassed: boolean }>;
      };
      expect(
        state.objects.find(({ id }) => id === "cube-01"),
      ).toMatchObject({ finalEvidencePassed: true });
    });

    const validated = (await hub.call({
      type: "reconstructionGate.get",
    })) as {
      objects: Array<{
        id: string;
        measurementEvidencePassed: boolean;
        finalEvidencePassed: boolean;
      }>;
    };
    expect(validated.objects.find(({ id }) => id === "cube-01")).toMatchObject({
      measurementEvidencePassed: true,
      finalEvidencePassed: true,
    });
  });

  it("keeps target evidence valid when another object's geometry changes", async () => {
    hub = new SessionHub("127.0.0.1", 0);
    await hub.start();

    const document = acceptedDocument("2026-08-02T12:00:00.000Z");
    const regionVolume = identityVolume([-1, -1, -1], [1, 1, 1]);
    document.scene.regions.push({
      id: "region-1",
      name: "Cube exact region",
      volume: regionVolume,
      sourcePointCount: 8,
      eligiblePointCount: 8,
      mode: "inspect",
    });
    document.scene.objects[0]!.regionId = "region-1";
    const evidence = reconstructionEvidencePictures(
      "target-revision",
      document,
      "2026-08-02T12:00:02.000Z",
      "cube-01",
      "region-1",
    );
    document.scene.objects[0]!.reconstructionEvidence = evidence.evidence;

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "target-revision-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document,
      }),
    );
    await bootstrap;
    for (const picture of evidence.pictures) {
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "target-revision-page",
          picture,
        }),
      );
    }
    await vi.waitFor(async () => {
      const validation = (await hub!.call({
        type: "reconstructionGate.get",
      })) as {
        objects: Array<{
          id: string;
          finalEvidencePassed: boolean;
          reasons: string[];
        }>;
      };
      expect(
        validation.objects.find(({ id }) => id === "cube-01"),
      ).toMatchObject({ finalEvidencePassed: true, reasons: [] });
    });

    const firstSaved = nextMessage(browser, "scene.saved");
    document.scene.modelRevision = 2;
    delete document.scene.fitEvaluation;
    document.scene.shapes.push({
      id: "shape-2",
      name: "Unrelated box",
      kind: "box",
      position: [5, 5, 5],
      parameters: { size: [1, 1, 1] },
      color: "#ff8c32",
      visible: true,
    });
    document.scene.objects.push(
      sceneObjectFor({
        id: "other-01",
        name: "Other object",
        planningVolume: identityVolume(
          [4.5, 4.5, 4.5],
          [5.5, 5.5, 5.5],
        ),
        status: "in-progress",
        componentIds: ["shape-2"],
      }),
    );
    browser.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "target-revision-page",
        document,
      }),
    );
    await vi.waitFor(async () => {
      const validation = (await hub!.call({
        type: "reconstructionGate.get",
      })) as {
        objects: Array<{ id: string; finalEvidencePassed: boolean }>;
      };
      expect(
        validation.objects.find(({ id }) => id === "cube-01"),
      ).toMatchObject({ finalEvidencePassed: true });
    });

    await firstSaved;
    document.scene.modelRevision = 3;
    document.scene.shapes[0]!.parameters = { size: [1, 1, 1] };
    browser.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "target-revision-page",
        document,
      }),
    );
    await vi.waitFor(async () => {
      const validation = (await hub!.call({
        type: "reconstructionGate.get",
      })) as {
        objects: Array<{
          id: string;
          finalEvidencePassed: boolean;
          reasons: string[];
        }>;
      };
      expect(
        validation.objects.find(({ id }) => id === "cube-01"),
      ).toMatchObject({
        finalEvidencePassed: false,
        reasons: expect.arrayContaining([
          expect.stringContaining("current target geometry"),
        ]),
      });
    });
  });

  it("marks a run complete only with bound orthogonal evidence and a current automated comparison", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;
    hub = new SessionHub(
      "127.0.0.1",
      0,
      undefined,
      () => child,
    );
    await hub.start();
    vi.spyOn(
      hub as unknown as {
        measureRegistrationImages: () => Promise<unknown>;
      },
      "measureRegistrationImages",
    ).mockResolvedValue({
      differenceThreshold: 14,
      dilationRadius: 6,
      cloudPixelCount: 10_000,
      cadPixelCount: 10_000,
      cadSupport: 1,
      cloudCoverage: 1,
      silhouetteIou: 1,
      centroidOffset: 0,
      areaRatio: 1,
      passed: true,
      reasons: [],
    });

    const browser = await openSocket(`${hub.origin.replace("http", "ws")}/ws`);
    sockets.push(browser);
    const bootstrap = nextMessage(browser, "session.bootstrap");
    browser.send(
      JSON.stringify({
        kind: "hello",
        pageId: "accepted-reconstruction-page",
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        document: documentFor("cube", "Cube · PLY"),
      }),
    );
    await bootstrap;

    const startedRecord = nextMessage(browser, "reconstruction.record");
    const response = await fetch(`${hub.origin}/reconstruct`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
      },
    });
    const started = (await response.json()) as {
      run: { startedAt: string };
    };
    await startedRecord;

    const focusedDocument = acceptedDocument(started.run.startedAt);
    focusedDocument.scene.fitEvaluation!.focus = {
      droneId: "drone-1",
      volume: identityVolume([-1, -1, -1], [1, 1, 1]),
    };
    browser.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "accepted-reconstruction-page",
        document: focusedDocument,
      }),
    );
    await vi.waitFor(async () => {
      const scene = await hub!.call({ type: "scene.get" });
      expect(scene).toMatchObject({
        fitEvaluation: {
          accepted: true,
          focus: { droneId: "drone-1" },
        },
      });
    });
    expect(
      (
        hub as unknown as {
          evaluateReconstructionQuality: () => {
            passed: boolean;
            reasons: string[];
          };
        }
      ).evaluateReconstructionQuality(),
    ).toMatchObject({
      passed: false,
      reasons: expect.arrayContaining([
        "Object cube-01: Evidence: the object has no bound scene-atlas pictures.",
      ]),
    });

    const document = acceptedDocument(started.run.startedAt);
    const regionVolume = identityVolume([-1, -1, -1], [1, 1, 1]);
    document.scene.regions.push({
      id: "region-1",
      name: "Cube exact region",
      volume: regionVolume,
      sourcePointCount: 8,
      eligiblePointCount: 8,
      mode: "inspect",
    });
    document.scene.objects[0]!.regionId = "region-1";
    const capturedAt = new Date(
      Date.parse(started.run.startedAt) + 2_000,
    ).toISOString();
    const reconstructionEvidence = reconstructionEvidencePictures(
      "reconstruction",
      document,
      capturedAt,
      "cube-01",
      "region-1",
    );
    document.scene.objects[0]!.reconstructionEvidence =
      reconstructionEvidence.evidence;
    browser.send(
      JSON.stringify({
        kind: "scene.publish",
        pageId: "accepted-reconstruction-page",
        document,
      }),
    );
    await vi.waitFor(async () => {
      const scene = await hub!.call({ type: "scene.get" });
      expect(scene).toMatchObject({
        modelRevision: 1,
        fitEvaluation: { accepted: true },
      });
    });

    const registrationPictures = [
      ...registrationQuartet(
        "registration-a",
        document,
        capturedAt,
        [5, -6, 5],
        [-0.5, 0.6, -0.6],
      ),
      ...registrationQuartet(
        "registration-b",
        document,
        capturedAt,
        [-5, -6, 5],
        [0.5, 0.6, -0.6],
      ),
      ...registrationQuartet(
        "registration-c",
        document,
        capturedAt,
        [0, 6, 8],
        [0, -0.7, -0.7],
      ),
    ];
    for (const picture of [
      ...reconstructionEvidence.pictures,
      ...registrationPictures,
    ]) {
      browser.send(
        JSON.stringify({
          kind: "picture.publish",
          pageId: "accepted-reconstruction-page",
          picture,
        }),
      );
    }
    await vi.waitFor(() => {
      const recordedPictures = (
        hub as unknown as { pictures: CameraCapture[] }
      ).pictures;
      expect(recordedPictures).toHaveLength(30);
    });
    const firstRegistration = await hub.call({
      type: "registration.review",
      args: {
        targetId: "cube-01",
        emptyPictureId: "registration-a-empty",
        cloudOnlyPictureId: "registration-a-cloud",
        cadOnlyPictureId: "registration-a-cad",
        overlayPictureId: "registration-a-overlay",
        agreement: {
          silhouette: true,
          boundaries: true,
          orientation: true,
          position: true,
        },
        notes: "All four registration dimensions agree in the first view.",
      },
    });
    expect(firstRegistration).toMatchObject({
      review: { passed: true },
      target: { passed: false },
    });
    const secondRegistration = await hub.call({
      type: "registration.review",
      args: {
        targetId: "cube-01",
        emptyPictureId: "registration-b-empty",
        cloudOnlyPictureId: "registration-b-cloud",
        cadOnlyPictureId: "registration-b-cad",
        overlayPictureId: "registration-b-overlay",
        agreement: {
          silhouette: true,
          boundaries: true,
          orientation: true,
          position: true,
        },
        notes: "All four registration dimensions agree in the opposing view.",
      },
    });
    expect(secondRegistration).toMatchObject({
      review: { passed: true },
      target: { passed: false },
    });
    const thirdRegistration = await hub.call({
      type: "registration.review",
      args: {
        targetId: "cube-01",
        emptyPictureId: "registration-c-empty",
        cloudOnlyPictureId: "registration-c-cloud",
        cadOnlyPictureId: "registration-c-cad",
        overlayPictureId: "registration-c-overlay",
        agreement: {
          silhouette: true,
          boundaries: true,
          orientation: true,
          position: true,
        },
        notes: "All four registration dimensions agree in the high view.",
      },
    });
    expect(thirdRegistration).toMatchObject({
      review: { passed: true },
      target: { passed: true },
    });

    const completedRecord = nextMessage(browser, "reconstruction.record");
    child.emit("close", 0, null);
    const completed = await completedRecord;
    expect(completed).toMatchObject({
      run: {
        status: "completed",
        message: "Reconstruction completed.",
        qualityGate: {
          passed: true,
          qualifyingPictureIds: [
            "reconstruction-overlay-positive-x",
            "reconstruction-overlay-negative-x",
            "reconstruction-overlay-positive-y",
            "reconstruction-overlay-negative-y",
            "reconstruction-overlay-positive-z",
            "reconstruction-overlay-negative-z",
          ],
          qualifyingRegistrationReviewIds: expect.arrayContaining([
            expect.stringMatching(/^registration-/),
          ]),
          unresolvedRelationshipPairIds: [],
          unresolvedObjectIds: [],
        },
      },
    });
  });
});
