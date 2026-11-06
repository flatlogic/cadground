import { z } from "zod";

export const MCP_MESH_VERTEX_LIMIT = 50_000;
export const MCP_MESH_FACE_LIMIT = 50_000;

const finiteNumber = z.number().finite();
const vertexSchema = z
  .array(finiteNumber)
  .length(3)
  .describe("[x, y, z] in scene meters");

export const meshVerticesSchema = z
  .array(vertexSchema)
  .min(3)
  .max(MCP_MESH_VERTEX_LIMIT)
  .describe("Mesh vertices as absolute [x,y,z] scene-meter coordinates");

export const meshFacesSchema = z
  .array(
    z
      .array(z.number().int().nonnegative())
      .min(3)
      .describe("Zero-based vertex indices for one polygon face"),
  )
  .min(1)
  .max(MCP_MESH_FACE_LIMIT);
