import { describe, expect, it } from "vitest";
import {
  MCP_MESH_FACE_LIMIT,
  MCP_MESH_VERTEX_LIMIT,
  meshFacesSchema,
  meshVerticesSchema,
} from "./meshPayload";

describe("MCP mesh payload limits", () => {
  it("accepts 50,000 vertices and faces", () => {
    const vertices = Array.from(
      { length: MCP_MESH_VERTEX_LIMIT },
      (_, index) => [index, 0, 0],
    );
    const faces = Array.from(
      { length: MCP_MESH_FACE_LIMIT },
      () => [0, 1, 2],
    );

    expect(meshVerticesSchema.safeParse(vertices).success).toBe(true);
    expect(meshFacesSchema.safeParse(faces).success).toBe(true);
  });

  it("rejects payloads above 50,000", () => {
    const vertices = Array.from(
      { length: MCP_MESH_VERTEX_LIMIT + 1 },
      (_, index) => [index, 0, 0],
    );
    const faces = Array.from(
      { length: MCP_MESH_FACE_LIMIT + 1 },
      () => [0, 1, 2],
    );

    expect(meshVerticesSchema.safeParse(vertices).success).toBe(false);
    expect(meshFacesSchema.safeParse(faces).success).toBe(false);
  });
});
