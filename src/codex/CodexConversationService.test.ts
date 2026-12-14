import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexConversationService } from "./CodexConversationService";
import type { CodexStreamEvent } from "./types";

const FAKE_APP_SERVER = String.raw`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { userAgent: "fake", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "linux" } });
    return;
  }
  if (message.method === "thread/list") {
    send({
      id: message.id,
      result: {
        data: [{
          id: "thread-1",
          preview: JSON.stringify({
            codexHome: process.env.CODEX_HOME,
            sceneId: process.env.CADGROUND_SCENE_ID,
            hasStateDbOnly: Object.hasOwn(message.params, "useStateDbOnly"),
          }),
        }],
        nextCursor: null,
      },
    });
    return;
  }
  if (message.method === "thread/start") {
    send({ id: message.id, result: { thread: { id: "thread-new", source: message.params, turns: [] } } });
    return;
  }
  if (message.method === "thread/backgroundTerminals/list") {
    send({ id: message.id, result: { data: [], nextCursor: null } });
    return;
  }
  if (message.method === "thread/archive") {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "thread/resume") {
    if (message.params.threadId === "thread-owned-elsewhere") {
      send({ id: message.id, error: { code: -32000, message: "thread thread-owned-elsewhere already has an active writer" } });
      return;
    }
    send({ id: message.id, result: { thread: { id: message.params.threadId, source: message.params } } });
    return;
  }
  if (message.method === "thread/read") {
    send({ method: "test/thread-read", params: message.params });
    send({ id: message.id, result: { thread: {
      id: message.params.threadId,
      source: { method: message.method, includeTurns: message.params.includeTurns },
      status: { type: "active" },
      turns: [{ id: "background-turn", status: "inProgress", items: [] }],
    } } });
    return;
  }
  if (message.method === "thread/inject_items") {
    send({ method: "test/items-injected", params: message.params });
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "turn/start") {
    send({
      id: message.id,
      result: {
        turn: {
          id: "turn-new",
          items: [{
            type: "userMessage",
            id: "message-new",
            content: message.params.input,
            arguments: message.params,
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
  if (message.method === "turn/interrupt") {
    send({ method: "turn/completed", params: { threadId: message.params.threadId, turn: {
      id: message.params.turnId, status: "interrupted", items: [], error: null,
      startedAt: null, completedAt: null, durationMs: null,
    } } });
    send({ method: "test/turn-interrupted", params: message.params });
    send({ id: message.id, result: {} });
  }
});
`;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("CodexConversationService", () => {
  it("creates new conversations with history compatible with full thread reads", async () => {
    const server = `let historyMode = "paginated";\n` + FAKE_APP_SERVER.replace(
      'send({ id: message.id, result: { thread: { id: "thread-new", source: message.params, turns: [] } } });',
      `historyMode = message.params.historyMode ?? "paginated";
      send({ id: message.id, result: { thread: { id: "thread-new", source: message.params, turns: [] } } });`,
    ).replace(
      'if (message.method === "thread/read") {',
      `if (message.method === "thread/read") {
        if (historyMode === "paginated" && message.params.includeTurns) {
          send({ id: message.id, error: { code: -32000, message: "list_turns is not supported yet" } });
          return;
        }
        if (message.params.threadId === "thread-new" && message.params.includeTurns && !firstMessageStarted) {
          send({ id: message.id, error: { code: -32000, message: "includeTurns is unavailable before first user message" } });
          return;
        }`,
    ).replace(
      'if (message.method === "turn/start") {',
      'if (message.method === "turn/start") { firstMessageStarted = true;',
    );
    const service = new CodexConversationService({
      cwd: process.cwd(), mcpRoot: process.cwd(), workspaceId: "new-free-chat",
      sceneId: "demo", sceneKey: "builtin:demo", projectRoot: process.cwd(),
      model: "gpt-6-astra", reasoningEffort: "xhigh",
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", `let firstMessageStarted = false;\n${server}`], options),
    });
    try {
      const thread = await service.startThread();
      await expect(service.readThread(thread.id)).resolves.toMatchObject({ id: thread.id });
      await expect(service.startTurn(thread.id, "Inspect the source model.")).resolves.toMatchObject({ id: "turn-new" });
      await expect(service.readThread(thread.id)).resolves.toMatchObject({
        id: thread.id, source: { method: "thread/read", includeTurns: true },
      });
    } finally {
      await service.stop();
    }
  });

  it("keeps chat subscribers while rotating authorized processes and clears old thread ownership", async () => {
    vi.stubEnv("CADGROUND_BROWSER_MODE", "managed");
    const capabilities: Array<string | undefined> = [];
    const service = new CodexConversationService({ cwd: process.cwd(), mcpRoot: process.cwd(),
      workspaceId: "pro-task", sceneId: "demo", sceneKey: "builtin:demo", projectRoot: process.cwd(),
      model: "gpt-6-astra", reasoningEffort: "xhigh",
      launch: (_command, _args, options) => {
        capabilities.push(options.env?.CADGROUND_TASK_COMMAND_TOKEN);
        return spawn(process.execPath, ["-e", FAKE_APP_SERVER], options);
      } });
    const events: CodexStreamEvent[] = [];
    service.subscribe((event) => events.push(event));
    try {
      await service.beginAuthorizedTask("a".repeat(64));
      const thread = await service.startThread();
      const finishing = service.finishAuthorizedTask();
      const blankThread = service.startThread();
      await finishing;
      await expect(blankThread).resolves.toMatchObject({id:"thread-new"});
      expect(service.hasActiveTurns).toBe(false);
      await expect(service.readThread(thread.id)).resolves.toMatchObject({ id: thread.id });
      await expect(service.listThreads()).resolves.toMatchObject({ data: expect.any(Array) });
      await expect(service.archiveThread(thread.id)).resolves.toBeUndefined();
      await expect(service.startThread()).resolves.toMatchObject({id:"thread-new"});
      await expect(service.startTurn(thread.id, "An old task cannot resume.")).rejects.toThrow("revoked");
      await service.beginAuthorizedTask("b".repeat(64));
      await service.startTurn(thread.id, "Continue from the new task.");
      expect(service.hasActiveTurns).toBe(true);
      expect(capabilities).toEqual(["a".repeat(64), "a".repeat(64), "b".repeat(64)]);
      expect(events.filter((event) => event.kind === "status" && event.status === "ready")).toHaveLength(3);
      expect(events.filter((event) => event.kind === "notification" && event.method === "test/items-injected")).toHaveLength(1);
      await service.stopForAccessLoss("Project membership revoked.");
      expect(service.hasActiveTurns).toBe(false);
      expect(events.at(-1)).toEqual({kind:"status",status:"error",message:"Project membership revoked."});
      await expect(service.startTurn(thread.id, "Stale task.")).rejects.toThrow("revoked");
    } finally { await service.finishAuthorizedTask(); }
  });

  it("clears busy turns when the real app-server exits unexpectedly", async () => {
    vi.stubEnv("CADGROUND_BROWSER_MODE", "managed");
    let leader!: ReturnType<typeof spawn>;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const service = new CodexConversationService({ cwd: process.cwd(), mcpRoot: process.cwd(),
      workspaceId: "pro-crash", sceneId: "demo", sceneKey: "builtin:demo", projectRoot: process.cwd(),
      model: "gpt-6-astra", reasoningEffort: "xhigh", launch: (_command, _args, options) => {
        leader = spawn(process.execPath, ["-e", FAKE_APP_SERVER], options); return leader;
      } });
    try {
      await service.beginAuthorizedTask("a".repeat(64));
      const thread = await service.startThread();
      await service.startTurn(thread.id, "Start the fixture turn.");
      expect(service.hasActiveTurns).toBe(true);
      leader.kill("SIGKILL");
      await vi.waitFor(() => expect(service.hasActiveTurns).toBe(false));
    } finally {
      await service.finishAuthorizedTask();
      errors.mockRestore();
    }
  });

  it("can reopen a conversation while another app server holds its writer", async () => {
    const service = new CodexConversationService({
      cwd: process.cwd(),
      mcpRoot: process.cwd(),
      workspaceId: "returning-workspace",
      sceneId: "demo",
      sceneKey: "builtin:demo",
      projectRoot: process.cwd(),
      model: "gpt-6-astra",
      reasoningEffort: "xhigh",
      launch: (_command, _args, options) =>
        spawn(process.execPath, ["-e", FAKE_APP_SERVER], options),
    });
    const events: CodexStreamEvent[] = [];
    service.subscribe((event) => events.push(event));
    try {
      const [first, second] = await Promise.all([
        service.readThread("thread-owned-elsewhere"),
        service.readThread("thread-owned-elsewhere"),
      ]);
      expect(first.source).toEqual({ method: "thread/read", includeTurns: true });
      expect(second.turns[0]?.status).toBe("inProgress");
      expect(events.filter((event) => event.kind === "notification" &&
        event.method === "test/items-injected")).toEqual([]);
    } finally {
      await service.stop();
    }
  });

  it("uses the local Codex store and lets thread listing repair its index", async () => {
    vi.stubEnv("CODEX_HOME", "/mnt/c/Users/test-user/.codex");
    const service = new CodexConversationService({
      cwd: process.cwd(),
      mcpRoot: process.cwd(),
      workspaceId: "workspace-1",
      sceneId: "e1",
      sceneKey: "builtin:e1",
      projectRoot: process.cwd(),
      model: "gpt-6-astra",
      reasoningEffort: "xhigh",
      launch: (_command, _args, options) =>
        spawn(process.execPath, ["-e", FAKE_APP_SERVER], options),
    });

    try {
      const threads = await service.listThreads();
      expect(threads.data).toHaveLength(1);
      expect(JSON.parse(threads.data[0]!.preview)).toEqual({
        codexHome: join(homedir(), ".codex"),
        sceneId: "e1",
        hasStateDbOnly: false,
      });
    } finally {
      await service.stop();
    }
  });

  it("sends project screenshots as durable local-image inputs", async () => {
    const service = new CodexConversationService({
      cwd: process.cwd(),
      mcpRoot: process.cwd(),
      workspaceId: "workspace-images",
      sceneId: "upload:scan-1",
      sceneKey: "shared-file:scan-1",
      projectRoot: process.cwd(),
      model: "gpt-6.3-astra",
      reasoningEffort: "xhigh",
      launch: (_command, _args, options) =>
        spawn(process.execPath, ["-e", FAKE_APP_SERVER], options),
    });
    const events: CodexStreamEvent[] = [];
    service.subscribe((event) => events.push(event));
    let stopped = false;

    try {
      const thread = await service.startThread();
      expect(thread.source).toMatchObject({
        model: "gpt-6.3-astra",
        effort: "xhigh",
        threadSource:
          "cadground:workspace-images:upload:scan-1",
      });
      expect(thread.source).toMatchObject({
        developerInstructions: expect.stringMatching(
          /call get_user_viewpoint before moving any\s+camera/,
        ),
      });
      expect(thread.source).toMatchObject({
        developerInstructions: expect.stringContaining("You are CADground AI"),
      });
      const screenshotPath = join(process.cwd(), "files", "screenshot.png");
      const turn = await service.startTurn(
        thread.id,
        "Inspect this gap.",
        [screenshotPath],
      );
      expect(turn.items[0]?.content).toEqual([
        {
          type: "text",
          text: "Inspect this gap.",
          text_elements: [],
        },
        {
          type: "localImage",
          path: screenshotPath,
        },
      ]);
      expect(turn.items[0]?.arguments).toMatchObject({
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });
      await service.stop();
      stopped = true;
      expect(events).toContainEqual(
        expect.objectContaining({
          method: "test/turn-interrupted",
          params: {
            threadId: "thread-new",
            turnId: "turn-new",
          },
        }),
      );
    } finally {
      if (!stopped) {
        await service.stop();
      }
    }
  });

  it("rebinds an existing conversation only when sending its next message", async () => {
    const service = new CodexConversationService({
      cwd: process.cwd(),
      mcpRoot: process.cwd(),
      workspaceId: "hotel-alba-tampa",
      sceneId: "hotel-alba-tampa",
      sceneKey: "builtin:hotel-alba-tampa",
      projectRoot: process.cwd(),
      model: "gpt-6-astra",
      reasoningEffort: "xhigh",
      launch: (_command, _args, options) =>
        spawn(process.execPath, ["-e", FAKE_APP_SERVER], options),
    });
    const events: CodexStreamEvent[] = [];
    service.subscribe((event) => events.push(event));

    try {
      await service.readThread("thread-existing");
      expect(events.filter((event) => event.kind === "notification" &&
        event.method === "test/items-injected")).toEqual([]);
      await service.startTurn("thread-existing", "Inspect the current scene.");
      expect(events).toContainEqual(
        expect.objectContaining({
          method: "test/items-injected",
          params: expect.objectContaining({
            threadId: "thread-existing",
            items: [
              expect.objectContaining({
                role: "developer",
                content: [
                  expect.objectContaining({
                    text: expect.stringMatching(
                      /supersedes any older[\s\S]*builtin:hotel-alba-tampa/,
                    ),
                  }),
                ],
              }),
            ],
          }),
        }),
      );
      await service.interruptTurn("thread-existing", "turn-new");
      await service.startTurn("thread-existing", "Inspect another part.");
      expect(events.filter((event) => event.kind === "notification" &&
        event.method === "test/items-injected")).toHaveLength(1);
    } finally {
      await service.stop();
    }
  });
});

describe("headless hosted approval policy", () => {
  it.each([undefined, "never"] as const)("preserves legacy defaults and honors the opt-in policy %s across turns", async (approvalPolicy) => {
    const service = new CodexConversationService({
      cwd: process.cwd(), mcpRoot: process.cwd(), workspaceId: "hosted-policy-test",
      sceneId: "demo", sceneKey: "builtin:demo", projectRoot: process.cwd(),
      model: "gpt-6-astra", approvalPolicy,
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", FAKE_APP_SERVER], options),
    });
    try {
      const thread = await service.startThread();
      expect(thread.source).toMatchObject({ approvalPolicy: approvalPolicy ?? "on-request" });
      const turn = await service.startTurn(thread.id, "Measure this scan.");
      expect(turn.items[0]?.arguments).toMatchObject({ approvalPolicy: approvalPolicy ?? "on-request" });
    } finally {
      await service.stop();
    }
  });
});
