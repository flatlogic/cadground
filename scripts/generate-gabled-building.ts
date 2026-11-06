import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Vec3 } from "../src/core/types";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const outputRoot = resolve(projectRoot, "scenes", "10_gabled_building");

const vertices: Vec3[] = [
  [-3, -2, 0],
  [3, -2, 0],
  [3, -2, 3],
  [-3, -2, 3],
  [-3, 2, 0],
  [3, 2, 0],
  [3, 2, 3],
  [-3, 2, 3],
  [-3, 0, 4.5],
  [3, 0, 4.5],
];

const faces = [
  [0, 1, 2, 3],
  [4, 7, 6, 5],
  [0, 3, 8, 7, 4],
  [1, 5, 6, 9, 2],
  [3, 2, 9, 8],
  [8, 9, 6, 7],
];

interface Triangle {
  a: Vec3;
  b: Vec3;
  c: Vec3;
  area: number;
  color: [number, number, number];
}

const cross = (left: Vec3, right: Vec3): Vec3 => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];

const subtract = (left: Vec3, right: Vec3): Vec3 => [
  left[0] - right[0],
  left[1] - right[1],
  left[2] - right[2],
];

const length = (value: Vec3): number => Math.hypot(...value);

const triangles: Triangle[] = faces.flatMap((face, faceIndex) => {
  const result: Triangle[] = [];
  const a = vertices[face[0]!]!;
  for (let index = 1; index < face.length - 1; index += 1) {
    const b = vertices[face[index]!]!;
    const c = vertices[face[index + 1]!]!;
    result.push({
      a,
      b,
      c,
      area: length(cross(subtract(b, a), subtract(c, a))) / 2,
      color:
        faceIndex >= 4
          ? [91, 104, 112]
          : faceIndex <= 1
            ? [166, 72, 50]
            : [181, 82, 57],
    });
  }
  return result;
});

let randomState = 0x4cad_2026;
const random = (): number => {
  randomState = (1_664_525 * randomState + 1_013_904_223) >>> 0;
  return randomState / 0x1_0000_0000;
};

const totalArea = triangles.reduce(
  (sum, triangle) => sum + triangle.area,
  0,
);
const targetPoints = 18_000;
const points: Array<{
  position: Vec3;
  color: [number, number, number];
}> = [];

for (const triangle of triangles) {
  const count = Math.max(
    1,
    Math.round((triangle.area / totalArea) * targetPoints),
  );
  const edgeA = subtract(triangle.b, triangle.a);
  const edgeB = subtract(triangle.c, triangle.a);
  const rawNormal = cross(edgeA, edgeB);
  const normalLength = length(rawNormal);
  const normal = rawNormal.map(
    (coordinate) => coordinate / normalLength,
  ) as Vec3;

  for (let index = 0; index < count; index += 1) {
    let u = random();
    let v = random();
    if (u + v > 1) {
      u = 1 - u;
      v = 1 - v;
    }
    const noise = (random() - 0.5) * 0.012;
    points.push({
      position: [
        triangle.a[0] + edgeA[0] * u + edgeB[0] * v + normal[0] * noise,
        triangle.a[1] + edgeA[1] * u + edgeB[1] * v + normal[1] * noise,
        triangle.a[2] + edgeA[2] * u + edgeB[2] * v + normal[2] * noise,
      ],
      color: triangle.color.map((channel) =>
        Math.max(
          0,
          Math.min(255, Math.round(channel + (random() - 0.5) * 12)),
        ),
      ) as [number, number, number],
    });
  }
}

const ply = [
  "ply",
  "format ascii 1.0",
  "comment CADground deterministic gabled building benchmark",
  `element vertex ${points.length}`,
  "property float x",
  "property float y",
  "property float z",
  "property uchar red",
  "property uchar green",
  "property uchar blue",
  "end_header",
  ...points.map(
    ({ position, color }) =>
      `${position.map((value) => value.toFixed(6)).join(" ")} ${color.join(" ")}`,
  ),
  "",
].join("\n");

const groundTruth = {
  name: "Gabled brick building ground truth",
  units: "meters",
  coordinateConvention: "right-handed, Z-up",
  recommendedTolerance: 0.12,
  vertices,
  faces,
};

await mkdir(outputRoot, { recursive: true });
await Promise.all([
  writeFile(resolve(outputRoot, "gabled-building.ply"), ply, "utf8"),
  writeFile(
    resolve(outputRoot, "ground-truth.json"),
    `${JSON.stringify(groundTruth, null, 2)}\n`,
    "utf8",
  ),
]);

console.log(
  `Wrote ${points.length} points and ground truth to ${outputRoot}`,
);
