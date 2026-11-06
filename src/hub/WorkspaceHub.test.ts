import {
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserSceneDocument } from "../bridge/protocol";
import { BROWSER_PROTOCOL_VERSION } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { BrowserBridge } from "../mcp/BrowserBridge";
import { SessionHub } from "./SessionHub";
import { WorkspaceHub } from "./WorkspaceHub";

const documentFor = (
  sceneId: string,
  name: string,
): BrowserSceneDocument => ({
  source: { kind: "builtin", id: sceneId },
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

const openWorkspace = async (
  hub: WorkspaceHub,
  workspaceId: string,
  pageId: string,
  document: BrowserSceneDocument,
): Promise<WebSocket> => {
  const socket = await new Promise<WebSocket>((resolve, reject) => {
    const connection = new WebSocket(
      `${hub.origin.replace("http", "ws")}/ws?workspace=${workspaceId}`,
    );
    connection.once("open", () => resolve(connection));
    connection.once("error", reject);
  });
  const bootstrap = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for bootstrap.")),
      2_000,
    );
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as {
        kind?: string;
      };
      if (message.kind === "session.bootstrap") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  socket.send(
    JSON.stringify({
      kind: "hello",
      pageId,
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      document,
    }),
  );
  await bootstrap;
  return socket;
};

describe("WorkspaceHub", () => {
  let hub: WorkspaceHub | undefined;
  let root: string | undefined;

  afterEach(async () => {
    await hub?.stop();
    hub = undefined;
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("shuts down with a browser chat event stream still connected", async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-chat-shutdown-"));
    hub = new WorkspaceHub("127.0.0.1", 0, undefined, root);
    await hub.start();
    await openWorkspace(hub, "default", "chat-browser", documentFor("cube", "Cube"));
    const abort = new AbortController();
    try {
      const stream = await fetch(`${hub.origin}/codex/events?workspace=default`, { signal: abort.signal });
      expect(stream.headers.get("content-type")).toContain("text/event-stream");
      await Promise.race([
        hub.stop(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Chat stream prevented shutdown")), 1000)),
      ]);
      hub = undefined;
    } finally {
      abort.abort();
    }
  });

  it("allows a streamed upload past its header deadline and retains a body deadline", async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-workspace-upload-"));
    hub = new WorkspaceHub("127.0.0.1", 0, (workspaceId) => new SessionHub(
      "127.0.0.1", 0, join(root!, workspaceId, "clouds"), undefined,
      join(root!, workspaceId, "conversions"),
    ));
    const server = Reflect.get(hub, "server") as Server;
    expect(server.requestTimeout).toBe(20 * 60_000);
    expect(server.headersTimeout).toBe(60_000);
    // Exercise Node's actual parser with shorter deadlines, not fake timers.
    server.requestTimeout = 1000;
    server.headersTimeout = 100;
    Reflect.set(server, "connectionsCheckingInterval", 25);
    await hub.start();
    const origin = hub.origin;
    let uploadNumber = 0;
    const upload = async (): Promise<number> => {
      let interval: ReturnType<typeof setInterval> | undefined;
      try {
        return await new Promise((resolveUpload, rejectUpload) => {
          const outgoing = request(`${origin}/project-files`, {
            method: "POST", headers: { "X-CADground-Filename": `slow-${uploadNumber++}.txt` },
          }, (response) => {
            response.resume();
            response.on("end", () => resolveUpload(response.statusCode!));
            response.on("error", rejectUpload);
          });
          outgoing.on("error", rejectUpload);
          outgoing.write("chunk-0");
          let index = 1;
          interval = setInterval(() => {
            if (index < 8) outgoing.write(`chunk-${index++}`);
            else { clearInterval(interval); outgoing.end(); }
          }, 60);
        });
      } finally {
        clearInterval(interval);
      }
    };
    expect(await upload()).toBe(201);
    server.requestTimeout = 250;
    expect(await upload()).toBe(408);
  });

  it("keeps scenes isolated while synchronizing pages in one workspace", async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-workspaces-"));
    const sessionFactory = (workspaceId: string) =>
      new SessionHub(
        "127.0.0.1",
        0,
        join(root!, workspaceId, "clouds"),
        undefined,
        join(root!, workspaceId, "conversions"),
        join(root!, workspaceId, "poisson"),
        join(root!, workspaceId, "geometry"),
        join(root!, workspaceId, "reconstructions"),
        workspaceId,
      );
    hub = new WorkspaceHub("127.0.0.1", 0, sessionFactory);
    await hub.start();

    const preflight = await fetch(
      `${hub.origin}/experimental/poisson?workspace=tower-a`,
      { method: "OPTIONS" },
    );
    expect(
      preflight.headers.get("access-control-allow-headers"),
    ).toContain("X-CADground-Spatial-Volume");

    await Promise.all([
      openWorkspace(
        hub,
        "tower-a",
        "page-a",
        documentFor("cube", "Cube A"),
      ),
      openWorkspace(
        hub,
        "tower-b",
        "page-b",
        documentFor("telecom-tower", "Tower B"),
      ),
    ]);

    const sceneA = await fetch(
      `${hub.origin}/command?workspace=tower-a`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CADground-Protocol-Version": String(
            BROWSER_PROTOCOL_VERSION,
          ),
        },
        body: JSON.stringify({ type: "scene.get" }),
      },
    );
    const sceneB = await fetch(
      `${hub.origin}/command?workspace=tower-b`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CADground-Protocol-Version": String(
            BROWSER_PROTOCOL_VERSION,
          ),
        },
        body: JSON.stringify({ type: "scene.get" }),
      },
    );
    expect((await sceneA.json()).result.pointCloud.name).toBe("Cube A");
    expect((await sceneB.json()).result.pointCloud.name).toBe("Tower B");

    const staleCommand = await fetch(
      `${hub.origin}/command?workspace=tower-a`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CADground-Protocol-Version": String(
            BROWSER_PROTOCOL_VERSION - 1,
          ),
        },
        body: JSON.stringify({ type: "scene.get" }),
      },
    );
    expect(staleCommand.status).toBe(409);
    await expect(staleCommand.json()).resolves.toMatchObject({
      ok: false,
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      error: expect.stringContaining(
        "Restart the Codex task or MCP server",
      ),
    });

    const hubUrl = new URL(hub.origin);
    const bridge = new BrowserBridge(
      hubUrl.hostname,
      Number(hubUrl.port),
      "tower-b",
    );
    await bridge.start();
    expect(
      (await bridge.call({ type: "scene.get" }) as {
        pointCloud: { name: string };
      }).pointCloud.name,
    ).toBe("Tower B");
    expect(
      (await bridge.listWorkspaces()).map(({ id }) => id),
    ).toEqual(
      expect.arrayContaining(["default", "tower-a", "tower-b"]),
    );
    expect((await bridge.getCurrentWorkspace()).id).toBe(
      "tower-b",
    );
    expect((await bridge.selectWorkspace("tower-a")).id).toBe(
      "tower-a",
    );
    expect(
      (await bridge.call({ type: "scene.get" }) as {
        pointCloud: { name: string };
      }).pointCloud.name,
    ).toBe("Cube A");
    await expect(
      bridge.selectWorkspace("missing-workspace"),
    ).rejects.toThrow("Unknown CADground workspace");
    expect(bridge.workspaceId).toBe("tower-a");
    await bridge.stop();

    const directory = await fetch(`${hub.origin}/workspaces`);
    const listed = (await directory.json()) as {
      workspaces: Array<{ id: string }>;
    };
    expect(listed.workspaces.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["default", "tower-a", "tower-b"]),
    );
  });

  it("restores the workspace directory and authoritative scenes after restart", async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-persistence-"));
    const stateRoot = join(root, "state");
    const sessionFactory = (workspaceId: string) =>
      new SessionHub(
        "127.0.0.1",
        0,
        join(root!, workspaceId, "clouds"),
        undefined,
        join(root!, workspaceId, "conversions"),
        join(root!, workspaceId, "poisson"),
        join(root!, workspaceId, "geometry"),
        join(root!, workspaceId, "reconstructions"),
        workspaceId,
        join(stateRoot, workspaceId),
      );
    hub = new WorkspaceHub(
      "127.0.0.1",
      0,
      sessionFactory,
      stateRoot,
    );
    await hub.start();

    const document = documentFor(
      "telecom-tower",
      "Persistent tower",
    );
    document.scene.modelRevision = 17;
    await openWorkspace(
      hub,
      "persistent-tower",
      "page-before-restart",
      document,
    );
    await hub.stop();
    hub = undefined;

    hub = new WorkspaceHub(
      "127.0.0.1",
      0,
      sessionFactory,
      stateRoot,
    );
    await hub.start();

    const directory = await fetch(`${hub.origin}/workspaces`);
    const listed = (await directory.json()) as {
      workspaces: Array<{ id: string; modelRevision?: number }>;
    };
    expect(listed.workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "persistent-tower",
          modelRevision: 17,
        }),
      ]),
    );

    await openWorkspace(
      hub,
      "persistent-tower",
      "page-after-restart",
      documentFor("cube", "Stale browser scene"),
    );
    const sceneResponse = await fetch(
      `${hub.origin}/command?workspace=persistent-tower`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CADground-Protocol-Version": String(
            BROWSER_PROTOCOL_VERSION,
          ),
        },
        body: JSON.stringify({ type: "scene.get" }),
      },
    );
    expect(sceneResponse.status).toBe(200);
    await expect(sceneResponse.json()).resolves.toMatchObject({
      ok: true,
      result: {
        modelRevision: 17,
        pointCloud: {
          name: "Persistent tower",
        },
      },
    });
  });

  it("allows one active reconstruction process per workspace", async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-parallel-runs-"));
    const launches: Array<{
      options: SpawnOptions;
      child: ChildProcess;
    }> = [];
    const launcher = (
      _command: string,
      _args: string[],
      options: SpawnOptions,
    ): ChildProcess => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;
      launches.push({ options, child });
      return child;
    };
    const sessionFactory = (workspaceId: string) =>
      new SessionHub(
        "127.0.0.1",
        0,
        join(root!, workspaceId, "clouds"),
        launcher,
        join(root!, workspaceId, "conversions"),
        join(root!, workspaceId, "poisson"),
        join(root!, workspaceId, "geometry"),
        join(root!, workspaceId, "reconstructions"),
        workspaceId,
      );
    hub = new WorkspaceHub("127.0.0.1", 0, sessionFactory);
    await hub.start();

    await Promise.all([
      openWorkspace(
        hub,
        "experiment-a",
        "page-a",
        documentFor("cube", "Cube A"),
      ),
      openWorkspace(
        hub,
        "experiment-b",
        "page-b",
        documentFor("cube", "Cube B"),
      ),
    ]);

    const [runA, runB] = await Promise.all([
      fetch(`${hub.origin}/reconstruct?workspace=experiment-a`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instructions: "Experiment A" }),
      }),
      fetch(`${hub.origin}/reconstruct?workspace=experiment-b`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instructions: "Experiment B" }),
      }),
    ]);

    expect(runA.status).toBe(202);
    expect(runB.status).toBe(202);
    expect(launches).toHaveLength(2);
    expect(
      launches.map(({ options }) => options.env?.CADGROUND_WORKSPACE_ID),
    ).toEqual(expect.arrayContaining(["experiment-a", "experiment-b"]));
  });
});
