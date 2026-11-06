import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BufferGeometry,
  Float32BufferAttribute,
  Matrix4,
  PerspectiveCamera,
} from "three";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeScenePointPly,
  encodeVisiblePointPly,
} from "./pointSnapshots";
import {
  createSceneAtlas,
  observeSceneAtlas,
  sceneAtlasSummary,
  sceneAtlasViewDirectionCount,
  type SceneAtlasPatch,
} from "./sceneAtlasCoverage";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("scene atlas coverage", () => {
  it("uses stable visible point IDs and does not count one stray point as dense-patch coverage", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cadground-atlas-"));
    directories.push(directory);
    const positions = [
      ...Array.from({ length: 30 }, () => [0, 0, 0]),
      ...Array.from({ length: 30 }, () => [10, 0, 0]),
    ].flat();
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(positions, 3),
    );
    const source = {
      positions: geometry.getAttribute("position"),
      matrixWorld: new Matrix4(),
    };
    const scenePath = join(directory, "scene.ply");
    await writeFile(scenePath, encodeScenePointPly(source));
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.set(5, 0, 10);
    camera.lookAt(5, 0, 0);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    const firstPath = join(directory, "first.ply");
    await writeFile(
      firstPath,
      encodeVisiblePointPly(source, [0, 1, 2, 3, 4, 30], camera, 512, 512)
        .bytes,
    );
    const secondPath = join(directory, "second.ply");
    await writeFile(
      secondPath,
      encodeVisiblePointPly(source, [31, 32, 33, 34], camera, 512, 512)
        .bytes,
    );

    const initial = await createSceneAtlas("scene-key", "asset", scenePath);
    expect(initial.patches).toHaveLength(2);
    const first = await observeSceneAtlas(
      initial,
      "picture-1",
      firstPath,
      [0, 0, -1],
    );
    expect(sceneAtlasSummary(first)).toMatchObject({
      status: "in-progress",
      coveredPatchCount: 1,
      significantPatchCount: 2,
    });
    const duplicate = await observeSceneAtlas(
      first,
      "picture-1",
      firstPath,
      [1, 0, 0],
    );
    expect(duplicate).toEqual(first);

    const complete = await observeSceneAtlas(
      first,
      "picture-2",
      secondPath,
      [1, 0, 0],
    );
    expect(sceneAtlasSummary(complete)).toMatchObject({
      status: "complete",
      coveredPatchCount: 2,
      significantPatchCount: 2,
      coverageFraction: 1,
    });
  });

  it("counts only materially different viewing directions", () => {
    const patch: SceneAtlasPatch = {
      id: "patch",
      pointIds: [1],
      observations: [
        { pictureId: "a", visiblePointIds: [1], viewDirection: [1, 0, 0] },
        { pictureId: "b", visiblePointIds: [1], viewDirection: [0.99, 0.01, 0] },
        { pictureId: "c", visiblePointIds: [1], viewDirection: [0, 1, 0] },
      ],
    };
    expect(sceneAtlasViewDirectionCount(patch)).toBe(2);
  });

  it("completes when at least 95 percent of significant patches are covered", () => {
    const patches = Array.from({ length: 20 }, (_, index): SceneAtlasPatch => ({
      id: `patch-${index}`,
      pointIds: [index],
      observations:
        index < 19
          ? [
              {
                pictureId: "picture-1",
                visiblePointIds: [index],
                viewDirection: [0, 0, -1],
              },
            ]
          : [],
    }));
    expect(
      sceneAtlasSummary({
        version: 1,
        key: "scene-key",
        scenePointAssetId: "asset",
        scenePointCount: 20,
        pictureIds: ["picture-1"],
        patches,
        updatedAt: new Date(0).toISOString(),
      }),
    ).toMatchObject({
      status: "complete",
      coveredPatchCount: 19,
      significantPatchCount: 20,
      coverageFraction: 0.95,
    });
  });
});
