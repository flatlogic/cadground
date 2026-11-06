import { Quaternion, Vector3 } from "three";
import { z } from "zod";
import type { TaskViewpoint, Vec3 } from "../core/types";

const coordinate = z.number().finite().min(-1e9).max(1e9);
const vector = z.tuple([coordinate, coordinate, coordinate]);
const unitVector = vector.refine((value) => Math.abs(Math.hypot(...value) - 1) < 1e-4);
const orientation = z.tuple([coordinate, coordinate, coordinate, coordinate])
  .refine((value) => Math.abs(Math.hypot(...value) - 1) < 1e-4);
const focus = z.object({
  volume: z.object({
    kind: z.literal("obb"),
    center: vector,
    axes: z.tuple([unitVector, unitVector, unitVector]).refine(([x, y, z]) => {
      const right = new Vector3(...x);
      const up = new Vector3(...y);
      const forward = new Vector3(...z);
      return Math.abs(right.dot(up)) < 1e-4 && right.clone().cross(up).distanceTo(forward) < 1e-4;
    }),
    halfExtents: z.tuple([
      coordinate.nonnegative(), coordinate.nonnegative(), coordinate.nonnegative(),
    ]),
  }),
  regionId: z.string().min(1).max(256).optional(),
  objectIds: z.array(z.string().min(1).max(256)).max(10_000).optional(),
});
const schema = z.object({
  sceneKey: z.string().min(1).max(512),
  viewpoint: z.object({
    viewportMode: z.enum(["overview", "drone"]),
    camera: z.object({
      position: vector,
      orientation,
      forward: unitVector,
      right: unitVector,
      up: unitVector,
    }),
    projection: z.object({
      kind: z.literal("perspective"),
      verticalFieldOfViewDegrees: z.number().finite().gt(0).lt(180),
      aspectRatio: z.number().finite().min(0.01).max(100),
    }),
    visibility: z.object({
      sourceMesh: z.boolean().optional(),
      pointCloud: z.boolean(),
      cad: z.boolean(),
      residualHeatmap: z.boolean(),
    }),
    modelRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    focus: focus.optional(),
  }),
});

/** Treat the chat body as untrusted; retain only bounded camera/visibility data. */
export function normalizeTaskViewpoint(input: unknown, expectedSceneKey: string): TaskViewpoint {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new Error("The task viewpoint must contain a valid camera, projection and visibility snapshot.");
  }
  if (parsed.data.sceneKey !== expectedSceneKey) {
    throw new Error("The task viewpoint belongs to a different scene. Reload the scene before sending a task.");
  }
  const snapshot = parsed.data;
  const quaternion = new Quaternion(...snapshot.viewpoint.camera.orientation).normalize();
  // Derive the camera basis so supplied vectors cannot contradict its rotation.
  const axis = (x: number, y: number, z: number): Vec3 =>
    new Vector3(x, y, z).applyQuaternion(quaternion).toArray() as Vec3;
  snapshot.viewpoint.camera.orientation = quaternion.toArray();
  snapshot.viewpoint.camera.forward = axis(0, 0, -1);
  snapshot.viewpoint.camera.right = axis(1, 0, 0);
  snapshot.viewpoint.camera.up = axis(0, 1, 0);
  return {
    sceneKey: snapshot.sceneKey,
    viewpoint: {
      ...snapshot.viewpoint,
      focus: snapshot.viewpoint.viewportMode === "drone" ? snapshot.viewpoint.focus : undefined,
      source: "task-start",
      capturedAt: new Date().toISOString(),
    },
  };
}
