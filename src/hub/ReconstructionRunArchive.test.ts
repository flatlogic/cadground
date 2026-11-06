import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BrowserSceneDocument,
  ReconstructionRunState,
} from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { CameraCapture } from "../core/types";
import { parseSceneExport } from "../persistence/sceneExchange";
import { ReconstructionRunArchive } from "./ReconstructionRunArchive";

const documentForTest = (): BrowserSceneDocument => ({
  source: { kind: "builtin", id: "cube" },
  scene: {
    ...new CadgroundEngine().snapshot(),
    coordinates: {
      units: "meters",
      handedness: "right",
      upAxis: "Z",
    },
    pointCloud: {
      name: "Cube",
      pointCount: 8,
      volume: {
        kind: "obb",
        center: [0, 0, 0],
        axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        halfExtents: [1, 1, 1],
      },
      centroid: [0, 0, 0],
    },
  },
});

describe("ReconstructionRunArchive", () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("preserves the evolving scene, trace, pictures, geometry, and source", async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-run-archive-"));
    await Promise.all([
      mkdir(join(root, "poisson-a")),
      mkdir(join(root, "poisson-b")),
    ]);
    await Promise.all([
      writeFile(join(root, "scene-points.ply"), "scene points"),
      writeFile(join(root, "visible-points.ply"), "visible points"),
      writeFile(join(root, "source.ply"), "source cloud"),
      writeFile(join(root, "poisson-a", "mesh.json"), "mesh a"),
      writeFile(join(root, "poisson-b", "mesh.json"), "mesh b"),
    ]);

    const document = documentForTest();
    for (const [index, assetId] of ["asset-a", "asset-b"].entries()) {
      document.scene.meshes.push({
        id: `mesh-${index + 1}`,
        name: `Mesh ${index + 1}`,
        vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
        faces: [[0, 1, 2]],
        color: "#4488aa",
        visible: true,
        reconstruction: {
          method: "screened-poisson",
          scope: "local",
          asset: {
            id: assetId,
            url: `/mesh-assets/${assetId}`,
            path: join(
              root,
              index === 0 ? "poisson-a" : "poisson-b",
              "mesh.json",
            ),
            vertexCount: 3,
            faceCount: 1,
          },
        },
      });
    }
    const run: ReconstructionRunState = {
      id: "run-1",
      status: "running",
      model: "gpt-test",
      maxQaDepth: 0,
      completedQaDepth: 0,
      stages: [],
      qaReports: [],
      startedAt: "2026-07-26T08:00:00.000Z",
      updatedAt: "2026-07-26T08:00:00.000Z",
      message: "Working",
    };
    const archive = new ReconstructionRunArchive(
      join(root, "runs"),
      run.id,
      document,
    );
    archive.initialize(run, document, 1);
    archive.archiveSourceFile(join(root, "source.ply"));
    archive.appendTrace({
      id: "trace-1",
      tool: "take_picture",
      phase: "completed",
      timestamp: "2026-07-26T08:01:00.000Z",
    });

    const geometryAsset = (
      id: string,
      kind: "scene-points" | "visible-points",
      path: string,
    ) => ({
      id,
      kind,
      path,
      uri: `file://${path}`,
      mimeType: "application/octet-stream" as const,
      format: "binary-little-endian-ply" as const,
      bytes: 12,
      pointCount: 8,
      coordinateSpace: "scene" as const,
      scope:
        kind === "scene-points"
          ? ("complete-active-scene" as const)
          : ("picture-visible-subset" as const),
    });
    const picture: CameraCapture = {
      pictureId: "picture-1",
      dataUrl: "data:image/png;base64,AA==",
      filename: "picture-1.png",
      capturedAt: "2026-07-26T08:01:00.000Z",
      width: 1,
      height: 1,
      fieldOfViewDegrees: 50,
      camera: new CadgroundEngine().snapshot().camera,
      modelRevision: document.scene.modelRevision,
      visibility: {
        pointCloud: true,
        cad: true,
        residualHeatmap: false,
      },
      visibleObjects: [],
      coordinates: document.scene.coordinates,
      scene: {
        source: document.source,
        pointCloud: {
          name: document.scene.pointCloud.name,
          pointCount: document.scene.pointCloud.pointCount,
        },
      },
      geometry: {
        pointSize: 0.01,
        sample: [],
        scenePoints: geometryAsset(
          "scene-points",
          "scene-points",
          join(root, "scene-points.ply"),
        ),
        visiblePoints: geometryAsset(
          "visible-points",
          "visible-points",
          join(root, "visible-points.ply"),
        ),
      },
    };
    archive.savePicture(picture);

    document.scene.shapes.push({
      id: "shape-1",
      name: "Wall",
      kind: "box",
      position: [0, 0, 1],
      parameters: { size: [2, 0.2, 2] },
      color: "#4488aa",
      visible: true,
    });
    archive.saveScene(document, 2);
    archive.updateRun({
      ...run,
      status: "completed",
      updatedAt: "2026-07-26T08:02:00.000Z",
      finishedAt: "2026-07-26T08:02:00.000Z",
      message: "Done",
    });
    await archive.flush();

    const scene = parseSceneExport(
      await readFile(archive.scenePath, "utf8"),
    );
    expect(scene.reconstructionId).toBe("run-1");
    expect(scene.sessionRevision).toBe(2);
    expect(scene.document.scene.shapes).toHaveLength(1);
    expect(
      scene.document.scene.meshes.map(
        (mesh) => mesh.reconstruction?.asset?.path,
      ),
    ).toEqual([
      join(archive.directory, "meshes", "asset-a", "mesh.json"),
      join(archive.directory, "meshes", "asset-b", "mesh.json"),
    ]);
    expect(
      await readFile(join(archive.directory, "run.json"), "utf8"),
    ).toContain('"status": "completed"');
    expect(
      await readFile(
        join(archive.directory, "trace", "tool-calls.jsonl"),
        "utf8",
      ),
    ).toContain('"tool":"take_picture"');
    expect(
      await readFile(
        join(archive.directory, "source", "source.ply"),
        "utf8",
      ),
    ).toBe("source cloud");
    expect(
      await readFile(
        join(archive.directory, "captures", "picture-1.png"),
      ),
    ).toEqual(Buffer.from([0]));
    expect(
      await readFile(
        join(
          archive.directory,
          "geometry",
          "pictures",
          "visible-points.ply",
        ),
        "utf8",
      ),
    ).toBe("visible points");
    expect(
      await readFile(
        join(archive.directory, "meshes", "asset-a", "mesh.json"),
        "utf8",
      ),
    ).toBe("mesh a");
    expect(
      await readFile(
        join(archive.directory, "meshes", "asset-b", "mesh.json"),
        "utf8",
      ),
    ).toBe("mesh b");
  });
});
