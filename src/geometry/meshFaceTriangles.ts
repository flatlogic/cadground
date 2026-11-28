import { ShapeUtils, Vector2, Vector3 } from "three";
import type { Vec3 } from "../core/types";

/** Triangulate a planar polygon without selecting the empty part of its bounding box. */
export const meshFaceTriangles = (
  vertices: readonly Vec3[],
  face: readonly number[],
): number[][] => {
  if (face.length === 3) return [[...face]];
  const normal = new Vector3();
  for (let i = 0; i < face.length; i += 1) {
    const a = vertices[face[i]!]!,
      b = vertices[face[(i + 1) % face.length]!]!;
    normal.x += (a[1] - b[1]) * (a[2] + b[2]);
    normal.y += (a[2] - b[2]) * (a[0] + b[0]);
    normal.z += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const components = [
    Math.abs(normal.x),
    Math.abs(normal.y),
    Math.abs(normal.z),
  ];
  const drop = components.indexOf(Math.max(...components));
  const axes = [0, 1, 2].filter((axis) => axis !== drop);
  const contour = face.map(
    (id) => new Vector2(vertices[id]![axes[0]!]!, vertices[id]![axes[1]!]!),
  );
  return ShapeUtils.triangulateShape(contour, []).map((triangle) => {
    const ids = triangle.map((index) => face[index]!);
    const a = new Vector3(...vertices[ids[0]!]!),
      b = new Vector3(...vertices[ids[1]!]!),
      c = new Vector3(...vertices[ids[2]!]!);
    if (b.sub(a).cross(c.sub(a)).dot(normal) < 0)
      [ids[1], ids[2]] = [ids[2]!, ids[1]!];
    return ids;
  });
};
