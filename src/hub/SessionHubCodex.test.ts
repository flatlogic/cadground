import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BROWSER_PROTOCOL_VERSION } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { SessionHub, type ProcessLauncher } from "./SessionHub";

const FAKE_APP_SERVER = String.raw`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { userAgent: "fake" } });
    return;
  }
  if (message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread-1" } } });
    return;
  }
  if (message.method === "thread/read") {
    send({ id: message.id, result: { thread: { id: "thread-1", turns: [] } } });
    return;
  }
  if (message.method === "turn/start") {
    send({
      id: message.id,
      result: {
        turn: {
          id: "turn-1",
          items: [{
            type: "userMessage",
            id: "message-1",
            content: message.params.input,
          }],
          status: "inProgress",
          error: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
      },
    });
    return;
  }
  if (message.method === "turn/interrupt" || message.method === "thread/inject_items") {
    send({ id: message.id, result: {} });
  }
  if (message.method === "turn/steer") send({ id: message.id, result: { turnId: message.params.expectedTurnId } });
});
`;

describe("SessionHub Codex screenshots", () => {
  let hub: SessionHub | undefined;
  let root: string | undefined;
  let browser: WebSocket | undefined;

  afterEach(async () => {
    browser?.close();
    await hub?.stop();
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "cadground-codex-image-")));
    const workspaceRoot = join(root, "workspace");
    const launch: ProcessLauncher = (_command, _args, options) =>
      spawn(process.execPath, ["-e", FAKE_APP_SERVER], options);
    hub = new SessionHub(
      "127.0.0.1",
      0,
      join(root, "clouds"),
      launch,
      join(root, "conversions"),
      join(root, "poisson"),
      join(root, "geometry"),
      undefined,
      "screenshot-test",
      workspaceRoot,
    );
    await hub.start();
    browser = new WebSocket(`${hub.origin.replace("http", "ws")}/ws`);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      browser!.once("open", resolveOpen);
      browser!.once("error", rejectOpen);
    });
    const bootstrapped = new Promise<void>((resolveBootstrap) => {
      browser!.on("message", (data) => {
        const message = JSON.parse(data.toString()) as { kind?: string };
        if (message.kind === "session.bootstrap") {
          resolveBootstrap();
        }
      });
    });
    browser.send(JSON.stringify({
      kind: "hello",
      pageId: "codex-screenshot-page",
      protocolVersion: BROWSER_PROTOCOL_VERSION,
      sceneId: "demo",
      document: {
        source: { kind: "builtin", id: "demo" },
        scene: {
          ...new CadgroundEngine().snapshot(),
          coordinates: {
            units: "meters",
            handedness: "right",
            upAxis: "Z",
          },
          pointCloud: {
            name: "Demo",
            pointCount: 1,
            centroid: [0, 0, 0],
            volume: {
              kind: "aabb",
              min: [-1, -1, -1],
              max: [1, 1, 1],
            },
          },
        },
      },
    }));
    await bootstrapped;
  });

  it.each(["kimi", "opencode", "hermes"])("rejects the %s harness outside local mode", async provider => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "");
    const response = await fetch(`${hub!.origin}/codex/models?scene=demo&provider=${provider}`);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("local mode") });
  });

  it("creates a non-blocking question through the MCP command route, answers it once, and restores it in history", async () => {
    const started = await fetch(`${hub!.origin}/codex/threads?scene=demo`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "Inspect" }) });
    expect(started.status).toBe(201);
    const ask = () => fetch(`${hub!.origin}/command?scene=demo`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-CADground-Protocol-Version": String(BROWSER_PROTOCOL_VERSION) },
      body: JSON.stringify({ type: "chat.askQuestion", args: { conversationId: "codex:thread-1", question: "Which units?", options: ["Metric", "Imperial"] } }) });
    const asked = await (await ask()).json();
    expect(asked).toMatchObject({ ok: true, result: { status: "pending" } });
    expect(await (await ask()).json()).toMatchObject({ result: { questionId: asked.result.questionId } });
    const respond = () => fetch(`${hub!.origin}/codex/requests/${asked.result.questionId}/respond?scene=demo`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result: { answer: "Metric" } }),
    });
    for (const response of await Promise.all([respond(), respond()])) {
      expect(await response.json()).toMatchObject({ ok: true, needsTurn: false, question: { answer: "Metric", delivery: "delivered" } });
    }
    const restored = await (await fetch(`${hub!.origin}/codex/threads/thread-1?scene=demo`)).json();
    expect(restored.thread.questions).toMatchObject([{ id: asked.result.questionId, answer: "Metric", delivery: "delivered" }]);
    const wrongThread = await fetch(`${hub!.origin}/codex/threads/other-thread/turns?scene=demo`, { method: "POST",
      body: JSON.stringify({ questionId: asked.result.questionId }) });
    expect(wrongThread.status).toBe(400);
  });

  it("rejects unsupported hosted models and custom thinking effort", async () => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "");
    for (const settings of [{ model: "custom-model" }, { effort: "low" }]) {
      const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
        method: "POST", body: JSON.stringify({ message: "Inspect", ...settings }),
      });
      expect(await response.json()).toMatchObject({ ok: false,
        error: expect.stringContaining("model" in settings ? "not included in your plan" : "local mode") });
    }
  });

  it("restricts Free to Sol and rejects Astra before starting a paid turn", async () => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "");
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "test-free-organization");
    const options = await (await fetch(`${hub!.origin}/codex/models?scene=demo`)).json();
    expect(options.defaultModel).toBe("gpt-6.2-sol");
    const astra = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra"];
    expect(options.models.filter((model: { disabledReason?: string }) => model.disabledReason)
      .map((model: { value: string }) => model.value)).toEqual(astra);
    for (const model of [...astra, "gpt-unknown"]) {
      const rejected = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
        method: "POST", body: JSON.stringify({ message: "Inspect", model }),
      });
      expect(await rejected.json()).toMatchObject({ ok: false, error: expect.stringContaining("not included in your plan") });
    }
    const allowed = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
      method: "POST", body: JSON.stringify({ message: "Inspect", model: "gpt-6.2-sol" }),
    });
    expect(allowed.status).toBe(201);
  });

  it.each(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"])("defaults to Astra 6.3 on Pro and accepts %s", async model => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "");
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "");
    const options = await (await fetch(`${hub!.origin}/codex/models?scene=demo`)).json();
    expect(options.defaultModel).toBe("gpt-6.3-astra");
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
      method: "POST", body: JSON.stringify({ message: "Inspect", model }),
    });
    expect(response.status).toBe(201);
  });

  it("resolves an uploaded screenshot inside the project for the agent", async () => {
    const workspaceRoot = join(root!, "workspace");
    const name = "chat-screenshot.png";
    const uploaded = await fetch(`${hub!.origin}/project-files`, {
      method: "POST",
      headers: {
        "X-CADground-Filename": encodeURIComponent(name),
      },
      body: Buffer.from("screenshot pixels"),
    });
    expect(uploaded.status).toBe(201);

    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "",
        imagePaths: [`files/${name}`],
      }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      turn: { items: Array<{ content: unknown }> };
    };
    expect(body.turn.items[0]?.content).toEqual([
      {
        type: "localImage",
        path: join(workspaceRoot, "project", "files", name),
      },
    ]);
  });
  it("saves PDF and PLY attachments durably in the current project and passes portable references to AI", async () => {
    const files = [{ name: "spec [draft].pdf", text: "%PDF-1.4\nProject spec" }, { name: "survey.ply", text: "ply\nformat ascii 1.0\nend_header\n" }];
    for (const file of files) {
      const response = await fetch(`${hub!.origin}/project-files`, {
        method: "POST", headers: { "X-CADground-Filename": encodeURIComponent(file.name) }, body: file.text,
      });
      expect(response.status).toBe(201);
      const result = await response.json() as { file: { path: string } };
      expect(result.file.path).toBe(`files/${file.name}`);
      expect(await readFile(join(root!, "workspace/project", result.file.path), "utf8")).toBe(file.text);
      const download = await fetch(`${hub!.origin}/project-files/content?path=${encodeURIComponent(result.file.path)}`);
      expect(download.status).toBe(200);
      expect(await download.text()).toBe(file.text);
      expect(download.headers.get("content-security-policy")).toBe("sandbox");
    }
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Read these files", filePaths: files.map(file => `files/${file.name}`) }),
    });
    expect(response.status).toBe(201);
    const result = await response.json() as { turn: { items: Array<{ content: Array<{ type: string; text: string }> }> } };
    const input = result.turn.items[0]!.content;
    expect(input).toHaveLength(1);
    expect(input[0]!.type).toBe("text");
    expect(input[0]!.text).toContain("Read these files");
    for (const file of files) {
      expect(input[0]!.text).toContain(JSON.stringify(`files/${file.name}`));
      expect(input[0]!.text).not.toContain(root!);
    }
  });

  it("passes an attachment-only follow-up turn as a project file reference", async () => {
    const uploaded = await fetch(`${hub!.origin}/project-files`, {
      method: "POST", headers: { "X-CADground-Filename": "notes.txt" }, body: "Survey notes",
    });
    expect(uploaded.status).toBe(201);
    const thread = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(thread.status).toBe(201);
    const followUp = await fetch(`${hub!.origin}/codex/threads/thread-1/turns?scene=demo`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filePaths: ["files/notes.txt"] }),
    });
    expect(followUp.status).toBe(202);
    const result = await followUp.json() as { turn: { items: Array<{ content: Array<{ text: string }> }> } };
    expect(result.turn.items[0]!.content[0]!.text).toContain(JSON.stringify("files/notes.txt"));
    expect(result.turn.items[0]!.content[0]!.text).not.toContain(root!);
  });

  it.each(["../other-project/private.pdf", "/etc/passwd", "files/outside.pdf"])("rejects references outside the current project: %s", async (filePath) => {
    const privateRoot = join(root!, "workspace/other-project");
    await mkdir(privateRoot, { recursive: true });
    await writeFile(join(privateRoot, "private.pdf"), "private");
    await symlink(join(privateRoot, "private.pdf"), join(root!, "workspace/project/files/outside.pdf"));
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "Read", filePaths: [filePath] }),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    const body = await response.json() as { ok: boolean };
    expect(body.ok).toBe(false);
  });

  it("passes filenames with trailing spaces to the agent without changing their identity", async () => {
    const name = " survey notes – Łódź.txt ";
    await fetch(`${hub!.origin}/project-files`, { method: "POST", headers: { "X-CADground-Filename": encodeURIComponent(name) }, body: "original notes" });
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, { method: "POST",
      body: JSON.stringify({ filePaths: [`files/${name}`] }) });
    expect(response.status).toBe(201);
    const result = await response.json() as { turn: { items: Array<{ content: Array<{ text: string }> }> } };
    expect(result.turn.items[0]!.content[0]!.text).toContain(JSON.stringify(`files/${name}`));
  });

  it.each([10, 11])("enforces %i combined file attachments at the agent boundary", async count => {
    const filePaths: string[] = [];
    for (let index = 0; index < count; index++) {
      const name = `note-${index}.txt`;
      await writeFile(join(root!, "workspace/project/files", name), `Note ${index}`);
      filePaths.push(`files/${name}`);
    }
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, { method: "POST", body: JSON.stringify({ filePaths }) });
    expect(response.status).toBe(count === 10 ? 201 : 400);
    if (count === 10) {
      const result = await response.json() as { turn: { items: Array<{ content: Array<{ text: string }> }> } };
      for (const path of filePaths) {
        expect(result.turn.items[0]!.content[0]!.text).toContain(JSON.stringify(path));
      }
    } else {
      expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("10") });
    }
  });

  it("rejects eleven attachments split between images and ordinary files", async () => {
    const filePaths: string[] = [], imagePaths: string[] = [];
    for (let index = 0; index < 11; index++) {
      const name = index < 6 ? `note-${index}.txt` : `view-${index}.png`;
      await writeFile(join(root!, "workspace/project/files", name), "boundary fixture");
      (index < 6 ? filePaths : imagePaths).push(`files/${name}`);
    }
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, { method: "POST", body: JSON.stringify({ filePaths, imagePaths }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("10") });
  });

  it.each([20 * 1024 ** 2 - 1, 20 * 1024 ** 2, 20 * 1024 ** 2 + 1])("checks a %i-byte image before provider dispatch", async size => {
    // A sparse file checks the actual production size boundary without allocating image pixels.
    const path = join(root!, "workspace/project/files/limit.png");
    await writeFile(path, "");
    await truncate(path, size);
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, { method: "POST", body: JSON.stringify({ imagePaths: ["files/limit.png"] }) });
    expect(response.status).toBe(size > 20 * 1024 ** 2 ? 400 : 201);
    if (size > 20 * 1024 ** 2) {
      expect(await response.json()).toMatchObject({ ok: false, error: expect.stringContaining("20 MiB") });
    }
  });

  it("reports a missing attachment as 404 and a folder as 400 without treating either as an AI outage", async () => {
    const request = (filePaths: string[]) => fetch(`${hub!.origin}/codex/threads?scene=demo`, { method: "POST", body: JSON.stringify({ filePaths }) });
    expect((await request(["files/missing.pdf"])).status).toBe(404);
    expect((await request(["files"])).status).toBe(400);
  });

});
