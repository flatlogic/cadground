import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type { CadgroundCommand, SceneObjectState, Vec3 } from "../core/types";
import type { BrowserCommand } from "../bridge/protocol";
import { readFile } from "node:fs/promises";
import { CADGROUND_SKILL_RULE, CADGROUND_SKILL_TOOL, CADGROUND_SKILL_URI } from "./cadgroundSkill";

// Exercise the actual MCP registration, schema validation, handlers, and engine.
// Only the browser connection and stdio are replaced for this contract test.
const harness = vi.hoisted(() => ({
  serverTransport: undefined as InMemoryTransport | undefined,
  call: vi.fn(),
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {
    constructor() {
      return harness.serverTransport!;
    }
  },
}));

vi.mock("./BrowserBridge", () => ({
  BrowserBridge: class {
    workspaceId = "mcp-api-tests";
    origin = "in-memory-test";
    browserConnected = false;
    call = harness.call;
    async stop() {}
  },
}));

let client: Client;
let engine: CadgroundEngine;

const objectInput = (id: string): SceneObjectState => ({
  id,
  name: `Object ${id}`,
  objectDescription: "Wall visible in the source scan.",
  discoveryPictureIds: ["picture-1"],
  class: "structure",
  visibility: "partial",
  evidence: "observed",
  confidence: 1,
  representation: "analytic",
  surfacePolicy: "open",
  validationRule: "Match the measured source geometry.",
  relationships: [],
  status: "planned",
  componentIds: [],
  color: "#1689a2",
  visible: true,
  surfaceExtraction: {
    status: "ready",
    pictures: [
      {
        pictureId: "picture-1",
        maskImagePath: "/test/mask.png",
        coloredImagePath: "/test/colored.png",
        pointIds: Array.from({ length: 50_000 }, (_, index) => index),
      },
    ],
    pointIds: Array.from({ length: 50_000 }, (_, index) => index),
  },
});

const call = async (
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> =>
  (await client.callTool({ name, arguments: args })) as CallToolResult;

const data = (result: CallToolResult): Record<string, unknown> => {
  expect(result.isError).not.toBe(true);
  const text = result.content.find((item) => item.type === "text");
  expect(text?.type).toBe("text");
  const parsed = JSON.parse((text as { text: string }).text);
  expect(parsed).toEqual(result.structuredContent);
  return parsed;
};

beforeAll(async () => {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  harness.serverTransport = serverTransport;
  await import("./server");
  client = new Client({ name: "mcp-api-contract-test", version: "1.0.0" });
  await client.connect(clientTransport);
});

beforeEach(() => {
  engine = new CadgroundEngine();
  engine.createObject(objectInput("wall"));
  harness.call.mockReset();
  harness.call.mockImplementation(
    async (command: CadgroundCommand | { type: "scene.get" }) => {
      if (command.type === "scene.get") {
        return engine.snapshot();
      }
      return engine.execute(command as CadgroundCommand);
    },
  );
});

afterAll(async () => {
  await client.close();
});

describe("exact selection MCP contract", () => {
  it("creates an object directly from existing components without image extraction", async () => {
    const shape = engine.addShape("box");
    const result = data(await call("create_object", { id: "box-owner", name: "Box", class: "manufactured", component_ids: [shape.id] }));
    expect(result).toMatchObject({ id: "box-owner", componentCount: 1 });
    expect(engine.snapshot().objects.find(object => object.id === "box-owner")?.surfaceExtraction).toBeUndefined();
  });

  it("routes exact source selection files, returns compact identity, and preserves metadata-only updates", async () => {
    const shape = engine.addShape("box");
    const volume = { kind: "obb" as const, center: [0,0,0] as Vec3, axes: [[1,0,0],[0,1,0],[0,0,1]] as [Vec3,Vec3,Vec3], halfExtents: [1,1,1] as Vec3 };
    const region = engine.addRegion(volume, 0, 0, "inspect", undefined, "CAD selection", { kind: "selection", items: [{ kind: "components", ids: [shape.id] }] });
    harness.call.mockResolvedValue(region);
    const result = data(await call("add_point_region", { name: "CAD selection", selection: { project_file_path: "outputs/selection.json" } }));
    expect(result.counts).toEqual({ points: 0, faces: 0, components: 1 });
    expect(harness.call).toHaveBeenCalledWith(expect.objectContaining({ type: "region.add", args: expect.objectContaining({ selection: { project_file_path: "outputs/selection.json" } }) }), expect.any(Number));
    await call("update_point_region", { id: region.id, mode: "exclude", reason: "Furniture" });
    expect(harness.call).toHaveBeenLastCalledWith(expect.objectContaining({ type: "region.update", args: expect.objectContaining({ id: region.id, mode: "exclude", reason: "Furniture" }) }), expect.any(Number));
    const resultWithBoth = await call("add_point_region", { volume: { center: [0,0,0], axes: [[1,0,0],[0,1,0],[0,0,1]], half_extents: [1,1,1] }, selection: { kind: "unassigned" } });
    expect(resultWithBoth.isError).toBe(true);
  });

  it("exports visible geometry by default through the existing bridge", async () => {
    harness.call.mockResolvedValue({ projectFilePath: "outputs/selection.glb", format: "glb", scope: "visible", sceneRevision: 7, counts: { sourceFaces: 12 } });
    const result = data(await call("export_scene", { format: "glb", project_file_path: "outputs/selection.glb" }));
    expect(result).toMatchObject({ scope: "visible", sceneRevision: 7 });
    expect(harness.call).toHaveBeenCalledWith({ type: "scene.export", args: { format: "glb", scope: "visible", projectFilePath: "outputs/selection.glb" } }, expect.any(Number));
  });
});

describe("mandatory MCP skill", () => {
  it("delivers the full repository skill before tool use and serves identical tool and resource copies without the browser", async () => {
    const skill = await readFile(new URL("../../.agents/skills/cadground/SKILL.md", import.meta.url), "utf8");
    expect(client.getInstructions()?.startsWith(CADGROUND_SKILL_RULE)).toBe(true);
    expect(client.getInstructions()).toContain(skill);
    expect(client.getInstructions()?.slice(0, 512)).toContain(CADGROUND_SKILL_TOOL);
    const catalog = await client.listTools();
    expect(catalog.tools.find(tool => tool.name === CADGROUND_SKILL_TOOL)?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const result = await client.callTool({ name: CADGROUND_SKILL_TOOL, arguments: {} });
    expect(result.content).toEqual([{ type: "text", text: skill }]);
    expect((await client.listResources()).resources).toEqual(expect.arrayContaining([expect.objectContaining({ uri: CADGROUND_SKILL_URI })]));
    expect((await client.readResource({ uri: CADGROUND_SKILL_URI })).contents).toEqual([{ uri: CADGROUND_SKILL_URI, mimeType: "text/markdown", text: skill }]);
    expect(harness.call).not.toHaveBeenCalled();
  });
});

describe("MCP user viewpoint", () => {
  it("returns the real user viewport camera without a picture by default", async () => {
    const viewpoint = {
      viewportMode: "overview",
      camera: {
        position: [7, 8, 9],
        orientation: [0, 0, 0, 1],
        forward: [0, 1, 0],
        right: [1, 0, 0],
        up: [0, 0, 1],
      },
      projection: {
        kind: "perspective",
        verticalFieldOfViewDegrees: 48,
        aspectRatio: 1.5,
      },
      visibility: engine.snapshot().visibility,
      modelRevision: 0,
    };
    harness.call.mockResolvedValueOnce(viewpoint);

    const result = await call("get_user_viewpoint", {});
    expect(data(result)).toEqual({
      workspaceId: "mcp-api-tests",
      renderer: "user",
      source: "live",
      coordinates: {
        units: "meters",
        handedness: "right",
        upAxis: "Z",
      },
      ...viewpoint,
    });
    expect(harness.call).toHaveBeenCalledWith(
      {
        type: "viewport.getUserViewpoint",
        args: {
          includePicture: false,
          width: undefined,
          height: undefined,
          waitForViewDetail: true,
        },
      },
      15_000,
    );
    expect(JSON.stringify(result).length).toBeLessThan(2_000);
  });
});

describe("MCP model-only pictures", () => {
  const picture = {
    pictureId: "cad-viewport", width: 1, height: 1, modelRevision: 1,
    dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7xkAAAAASUVORK5CYII=",
    fieldOfViewDegrees: 45, visibility: { cad: true, pointCloud: false },
    coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
    scene: { source: { kind: "model" }, pointCloud: { pointCount: 0 } },
    visibleObjects: [{ kind: "mesh", id: "imported-wall" }],
    geometry: { sample: [] },
  };

  it("returns the CAD PNG and visible objects without point-file links", async () => {
    harness.call.mockResolvedValueOnce(picture);
    const result = await call("take_picture", { include_image: true });
    expect(data(result)).toMatchObject({
      visibleObjects: picture.visibleObjects,
      geometry: { sampleCount: 0 },
    });
    expect(result.content.filter(item => item.type === "resource_link")).toHaveLength(1);
    expect(result.content).toContainEqual(expect.objectContaining({ type: "image", mimeType: "image/png" }));
  });

  it("still rejects scan pictures with missing point evidence", async () => {
    harness.call.mockResolvedValueOnce({
      ...picture, scene: { source: { kind: "shared-file" }, pointCloud: { pointCount: 10 } },
    });
    const result = await call("take_picture", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("incomplete point-cloud evidence") });
  });
});

describe("MCP model import", () => {
  it("sends explicit scale and placement to the browser importer", async () => {
    const imported = engine.addImportedModel({
      name: "Agent cabinet",
      parts: [
        {
          name: "Cabinet body",
          vertices: [
            [4, 5, 6],
            [5, 5, 6],
            [4, 6, 6],
          ],
          faces: [[0, 1, 2]],
        },
      ],
      source: {
        format: "glb",
        originalName: "cabinet.glb",
        projectFilePath: "files/cabinet.glb",
        unit: "centimeters",
        scaleMultiplier: 2,
        scaleToMeters: 0.02,
        sourceUpAxis: "Y",
        anchor: "bottom-center",
        position: [4, 5, 6],
      },
    });
    harness.call.mockImplementation(async (command: BrowserCommand) => {
      if (command.type === "model.import") {
        return {
          object: imported.object,
          components: [
            {
              id: "mesh-1",
              name: "Cabinet body",
              color: "#aeb8c4",
              vertexCount: 3,
              faceCount: 1,
            },
          ],
          bounds: { min: [4, 5, 6], max: [5, 6, 6], size: [1, 1, 0] },
        };
      }
      if (command.type === "scene.get") {
        return engine.snapshot();
      }
      if (command.type === "trace.record") {
        return null;
      }
      return engine.execute(command as CadgroundCommand);
    });

    const result = data(
      await call("import_model", {
        project_file_path: "files/cabinet.glb",
        name: "Agent cabinet",
        unit: "centimeters",
        scale_multiplier: 2,
        source_up_axis: "Y",
        anchor: "bottom-center",
        position: [4, 5, 6],
      }),
    );

    expect(result).toMatchObject({
      modelRevision: 1,
      object: {
        id: "imported-model-1",
        name: "Agent cabinet",
        componentCount: 1,
      },
      components: [{ id: "mesh-1", vertexCount: 3, faceCount: 1 }],
    });
    expect(
      harness.call.mock.calls.find(([command]) => command.type === "model.import")?.[0],
    ).toEqual({
      type: "model.import",
      args: {
        projectFilePath: "files/cabinet.glb",
        name: "Agent cabinet",
        unit: "centimeters",
        scaleMultiplier: 2,
        sourceUpAxis: "Y",
        anchor: "bottom-center",
        position: [4, 5, 6],
      },
    });
  });
});

describe("MCP mutation responses", () => {
  it("returns only changed fields for a large object's update, keeping evidence available on read", async () => {
    const result = await call("update_object", {
      id: "wall",
      visible: false,
      name: "  Surveyed wall  ",
      surface_policy: "continuous",
    });
    expect(data(result)).toEqual({
      id: "wall",
      visible: false,
      name: "Surveyed wall",
      surfacePolicy: "continuous",
    });
    expect(JSON.stringify(result).length).toBeLessThan(1_000);
    expect(harness.call).toHaveBeenCalledTimes(1);

    const detail = data(await call("get_object", { id: "wall" }));
    expect(detail.visible).toBe(false);
    const extraction = detail.surfaceExtraction as { pointIds: number[] };
    expect(extraction.pointIds).toHaveLength(50_000);
  });

  it("keeps object creation compact and reports its extraction state", async () => {
    const result = data(
      await call("create_object", {
        id: "new-wall",
        name: "New wall",
        class: "structure",
        object_description: "Wall visible in the source scan.",
        discovery_picture_ids: ["picture-1"],
      }),
    );
    expect(result).toMatchObject({
      id: "new-wall",
      surfaceExtractionStatus: "queued",
      componentCount: 0,
    });
    expect(result).not.toHaveProperty("surfaceExtraction");
    const created = engine.snapshot().objects.find(({ id }) => id === "new-wall");
    expect(created?.discoveryPictureIds).toEqual(["picture-1"]);
  });

  it("does not echo extraction data when deleting an object", async () => {
    const result = await call("delete_object", { id: "wall" });
    expect(data(result)).toEqual({ deleted: "wall" });
    expect(JSON.stringify(result).length).toBeLessThan(500);
    expect(engine.snapshot().objects).toEqual([]);
  });

  it("does not echo mesh topology for an appearance update", async () => {
    const vertices = Array.from(
      { length: 10_000 },
      (_, index): Vec3 => [index % 100, Math.floor(index / 100), 0],
    );
    const mesh = engine.addMesh(vertices, [[0, 1, 101, 100]], "Large mesh");
    engine.updateObject("wall", { componentIds: [mesh.id] });
    const result = await call("update_component", {
      id: mesh.id,
      name: "Renamed mesh",
      color: "#abcdef",
      visible: false,
    });
    expect(data(result)).toEqual({
      id: mesh.id,
      name: "Renamed mesh",
      color: "#abcdef",
      visible: false,
    });
    expect(JSON.stringify(result).length).toBeLessThan(600);
    expect(engine.snapshot().meshes[0]?.vertices).toEqual(vertices);
  });

  it("returns useful merge and unmerge IDs without object evidence", async () => {
    engine.createObject(objectInput("other-wall"));
    const merged = data(
      await call("merge_objects", { ids: ["wall", "other-wall"], name: "Walls" }),
    );
    expect(merged.childObjectIds).toEqual(["wall", "other-wall"]);
    expect(merged).not.toHaveProperty("surfaceExtraction");
    const unmerged = data(await call("unmerge_object", { id: merged.id }));
    expect(unmerged).toEqual({
      deleted: merged.id,
      childObjectIds: ["wall", "other-wall"],
    });
    expect(engine.snapshot().objects).toHaveLength(2);
  });

  it("returns moved bounds and a revision without extraction data or component geometry", async () => {
    const surface = engine.addSurface("plane");
    engine.updateObject("wall", { componentIds: [surface.id] });
    const result = data(
      await call("move_object", { id: "wall", translation: [1, 2, 3] }),
    );
    expect(result.modelRevision).toBe(engine.snapshot().modelRevision);
    expect(result.translation).toEqual([1, 2, 3]);
    expect(result.object).toHaveProperty("geometryVolume");
    expect(result.object).not.toHaveProperty("surfaceExtraction");
    expect(result.components).toEqual([
      { id: surface.id, name: surface.name, color: surface.color, visible: true },
    ]);
    expect(engine.snapshot().surfaces[0]?.frame.origin).toEqual([1, 2, 3]);
  });

  it("returns explicit errors for invalid mutations", async () => {
    for (const [name, args, message] of [
      ["update_object", { id: "missing", visible: false }, "Unknown scene object"],
      ["update_object", { id: "wall" }, "Provide at least one object field"],
      [
        "update_component",
        { id: "missing", visible: false },
        "Unknown CAD component",
      ],
      ["delete_object", { id: "missing" }, "Unknown scene object"],
    ] as const) {
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(message);
    }
    expect(engine.snapshot().objects).toHaveLength(1);
  });
});

describe("MCP named surfaces", () => {
  it("persists the requested name and hole geometry without an appearance update", async () => {
    const result = data(
      await call("add_surface", {
        object_id: "wall",
        name: "  Wall with doorway  ",
        kind: "plane",
        outer_loop: [[0, 0], [4, 0], [4, 3], [0, 3]],
        hole_loops: [[[1, 0.1], [2, 0.1], [2, 2.1], [1, 2.1]]],
      }),
    );
    expect(result).toMatchObject({ name: "Wall with doorway", objectId: "wall" });
    const commands = harness.call.mock.calls.map(([command]) => command.type);
    expect(commands).not.toContain("component.update");
    const restored = new CadgroundEngine();
    restored.restore(engine.snapshot());
    expect(restored.snapshot().surfaces[0]).toMatchObject({
      name: "Wall with doorway",
      boundary: { holes: expect.any(Array) },
    });
    const detail = data(await call("get_object", { id: "wall" }));
    expect(detail.components).toEqual(engine.snapshot().surfaces);
  });

  it("retains generated names when name is omitted", async () => {
    const result = data(
      await call("add_surface", { object_id: "wall", kind: "plane" }),
    );
    expect(result.name).toBe("Plane patch 1");
  });

  it("rejects blank or overlong names through the actual MCP schema", async () => {
    for (const name of ["  ", "x".repeat(121)]) {
      const result = await call("add_surface", {
        object_id: "wall",
        kind: "plane",
        name,
      });
      expect(result.isError).toBe(true);
    }
    expect(engine.snapshot().surfaces).toEqual([]);
    expect(harness.call).not.toHaveBeenCalled();
  });
});
