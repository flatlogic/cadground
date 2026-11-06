import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BufferGeometry,
  Float32BufferAttribute,
} from "three";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";
import { describe, expect, it } from "vitest";
import type { ObbVolume, Vec3 } from "../core/types";
import { extractIndexedMesh } from "./extractIndexedMesh";

const identityObb = (min: Vec3, max: Vec3): ObbVolume => ({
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
    Math.max((max[0] - min[0]) / 2, 1e-6),
    Math.max((max[1] - min[1]) / 2, 1e-6),
    Math.max((max[2] - min[2]) / 2, 1e-6),
  ],
});

describe("extractIndexedMesh", () => {
  it("preserves indexed source topology without simplification", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(
        [
          0, 0, 0,
          1, 0, 0,
          1, 1, 0,
          0, 1, 0,
        ],
        3,
      ),
    );
    geometry.setIndex([0, 1, 2, 0, 2, 3]);

    const result = extractIndexedMesh(geometry, {
      volume: identityObb([0, 0, 0], [1, 1, 0]),
    });

    expect(result).toMatchObject({
      method: "source-topology",
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [1, 1, 0],
        [0, 1, 0],
      ],
      faces: [
        [0, 1, 2],
        [0, 2, 3],
      ],
      statistics: {
        sourceVertexCount: 4,
        sourceFaceCount: 2,
        vertexCount: 4,
        faceCount: 2,
        boundaryEdgeCount: 4,
        nonManifoldEdgeCount: 0,
      },
    });
    expect(result?.warnings[0]).toContain("without");
  });

  it("returns undefined when the loaded point cloud has no source faces", () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(
        [
          0, 0, 0,
          1, 0, 0,
          0, 1, 0,
        ],
        3,
      ),
    );

    expect(
      extractIndexedMesh(geometry, {
        volume: identityObb([0, 0, 0], [1, 1, 0]),
      }),
    ).toBeUndefined();
  });

  const bunnyPath = resolve(
    process.cwd(),
    "scenes/04_bunny/BunnyMesh.ply",
  );

  it.skipIf(!existsSync(bunnyPath))(
    "keeps the Stanford Bunny source faces as a golden regression",
    () => {
      const bytes = readFileSync(bunnyPath);
      const data = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      );
      const geometry = new PLYLoader().parse(data);
      geometry.rotateX(Math.PI / 2);
      geometry.computeBoundingBox();
      const bounds = geometry.boundingBox!;
      geometry.translate(
        -(bounds.min.x + bounds.max.x) / 2,
        -(bounds.min.y + bounds.max.y) / 2,
        -bounds.min.z,
      );
      geometry.computeBoundingBox();

      const result = extractIndexedMesh(geometry, {
        volume: identityObb(
          geometry.boundingBox!.min.toArray(),
          geometry.boundingBox!.max.toArray(),
        ),
      });

      expect(result?.statistics).toMatchObject({
        sourceVertexCount: 35_947,
        sourceFaceCount: 69_451,
        vertexCount: 34_834,
        faceCount: 69_451,
        droppedFaceCount: 0,
        droppedDegenerateFaceCount: 0,
        boundaryEdgeCount: 223,
        nonManifoldEdgeCount: 0,
      });
      expect(result?.vertices[0]).toEqual([
        -0.07547400146722794,
        -0.019759150221943855,
        0.0993766039609909,
      ]);
    },
  );
});
