import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { query, type AccountInfo, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { CodexConversationService } from "./CodexConversationService";
import { claudeOptions } from "./claudeLocal";
import { localEnvironment } from "./localMode";
import type { CodexStreamEvent } from "./types";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

let directory: string;
let service: CodexConversationService;
let events: CodexStreamEvent[];
let received: unknown[];
let mode: "complete" | "pending" | "approval" | "question" | "broken-mcp";
let account: AccountInfo;
let closed = vi.fn<() => void>();
const create = (scene = "demo") => new CodexConversationService({
  provider: "claude", cwd: directory, mcpRoot: process.cwd(), workspaceId: "test", sceneId: scene,
  sceneKey: `builtin:${scene}`, projectRoot: directory, model: "unused-codex-model", reasoningEffort: "medium",
  taskStatePath: join(directory, "claude", scene, "browser-tasks.json"), launch: spawn,
});
const completed = async () => {
  await vi.waitFor(() => expect(events.some((event) => event.kind === "notification" && event.method === "turn/completed")).toBe(true));
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "cadground-claude-"));
  vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
  vi.stubEnv("CADGROUND_BROWSER_MODE", "user");
  mode = "complete";
  account = { apiProvider: "firstParty", apiKeySource: "none", tokenSource: "claude.ai", subscriptionType: "max" };
  events = [];
  received = [];
  closed = vi.fn();
  vi.mocked(query).mockImplementation((args) => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const controller = new AbortController();
    const stream = (async function* () {
      for await (const prompt of args.prompt as AsyncIterable<unknown>) received.push(prompt);
      yield { type: "system", subtype: "init", session_id: "claude-session", mcp_servers: [{ name: "cadground", status: mode === "broken-mcp" ? "failed" : "connected" }] } as SDKMessage;
      if (mode === "pending") { await blocked; return; }
      if (mode === "approval" || mode === "question") {
        const decision = await args.options!.canUseTool!(mode === "question" ? "AskUserQuestion" : "Bash",
          mode === "question" ? { questions: [{ question: "Which part?" }] } : { command: "echo test" },
          { signal: controller.signal, toolUseID: "tool-1", requestId: "request-1" });
        received.push(decision);
      }
      for (const event of [
        { type: "message_start" },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Scene inspected." } },
        { type: "content_block_stop", index: 0 },
      ]) yield { type: "stream_event", event, parent_tool_use_id: null } as SDKMessage;
      yield { type: "assistant", uuid: "answer", parent_tool_use_id: null, message: { content: [
        { type: "text", text: "Scene inspected." }, { type: "tool_use", id: "tool-1", name: "mcp__cadground__get_scene_state", input: {} },
      ] } } as unknown as SDKMessage;
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "17500 points" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Scene inspected." } as SDKMessage;
    })();
    return Object.assign(stream, {
      accountInfo: async () => account,
      supportedModels: async () => [
        { value: "default", displayName: "Default", supportedEffortLevels: ["low", "medium", "high"] },
        { value: "claude-custom", displayName: "Custom", supportedEffortLevels: ["low", "medium", "high"] },
        { value: "claude-other", displayName: "Other", supportedEffortLevels: ["low", "medium", "high"] },
      ],
      reconnectMcpServer: async () => {},
      mcpServerStatus: async () => [{ name: "cadground", status: mode === "broken-mcp" ? "failed" : "connected" }],
      close: () => { closed(); release(); controller.abort(); },
    }) as unknown as ReturnType<typeof query>;
  });
  service = create();
  service.subscribe((event) => events.push(structuredClone(event)));
});

afterEach(async () => {
  await service.stop();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe("Claude native chat", () => {
  it("streams answers and tools, persists history, resumes the same session, and isolates scenes", async () => {
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Inspect the scene");
    await completed();
    const saved = await service.readThread(thread.id);
    expect(saved.turns[0]!.status).toBe("completed");
    expect(saved.turns[0]!.items.filter((item) => item.type === "agentMessage")).toHaveLength(1);
    expect(saved.turns[0]!.items).toContainEqual(expect.objectContaining({ tool: "mcp__cadground__get_scene_state", status: "completed", result: "17500 points" }));
    expect(events).toContainEqual(expect.objectContaining({ method: "item/agentMessage/delta", params: expect.objectContaining({ delta: "Scene inspected." }) }));
    await service.stop();
    service = create();
    service.subscribe((event) => events.push(structuredClone(event)));
    expect((await service.listThreads()).data[0]!.id).toBe(thread.id);
    expect((await create("other").listThreads()).data).toEqual([]);
    events = [];
    await service.startTurn(thread.id, "Continue");
    await completed();
    expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({ resume: "claude-session", settingSources: ["user", "project", "local"], strictMcpConfig: true, mcpServers: { cadground: { env: { CADGROUND_WORKSPACE_ID: "test", CADGROUND_SCENE_ID: "demo" } } } });
    expect((await service.readThread(thread.id)).turns).toHaveLength(2);
    await service.archiveThread(thread.id);
    expect((await service.listThreads()).data).toEqual([]);
  });

  it("allows the native provider configuration and passes model/effort on a continued turn", async () => {
    account = { apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY", subscriptionType: "max", tokenSource: "claude.ai" };
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Inspect with this model", [], undefined, { model: "claude-custom", effort: "low" });
    await completed();
    expect(received).toHaveLength(1);
    expect((await service.readThread(thread.id)).turns[0]).toMatchObject({ status: "completed" });
    expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({ model: "claude-custom", effort: "low" });
    events = [];
    await service.startTurn(thread.id, "Continue", [], undefined, { model: "claude-other", effort: "high" });
    await completed();
    expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({ resume: "claude-session", model: "claude-other", effort: "high" });
    expect(closed).toHaveBeenCalled();
  });

  it("fails visibly when the CADground MCP server did not connect", async () => {
    mode = "broken-mcp";
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Inspect");
    await completed();
    expect(received).toEqual([]);
    expect((await service.readThread(thread.id)).turns[0]).toMatchObject({ status: "failed", error: { message: expect.stringContaining("scene tools failed") } });
  });

  it("returns to the harness default after a manually selected model", async () => {
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Manual", [], undefined, { model: "claude-other", effort: "high" });
    await completed();
    events = [];
    await service.startTurn(thread.id, "Automatic", [], undefined, { modelMode: "auto" });
    await completed();
    expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({ model: "default" });
    expect(vi.mocked(query).mock.calls.at(-1)![0].options?.effort).toBeUndefined();
  });

  it("stops before a pending query can send its prompt", async () => {
    const thread = await service.startThread();
    const turn = await service.startTurn(thread.id, "Work");
    await service.interruptTurn(thread.id, turn.id);
    expect((await service.readThread(thread.id)).turns[0]!.status).toBe("interrupted");
    expect(service.hasActiveTurns).toBe(false);
  });

  it("returns user answers to Claude without running an unanswered question", async () => {
    mode = "question";
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Work");
    await vi.waitFor(() => expect(events.some((event) => event.kind === "request")).toBe(true));
    const request = events.find((event) => event.kind === "request")!;
    if (request.kind !== "request") throw new Error("Missing question");
    expect(request.method).toBe("item/tool/requestUserInput");
    await service.respondToRequest(request.requestId, { answers: { "0": { answers: ["The pedestal"] } } });
    await completed();
    expect(received).toContainEqual({ behavior: "allow", updatedInput: { questions: [{ question: "Which part?" }], answers: { "Which part?": "The pedestal" } } });
  });

  it("stops an active query and persists the browser disconnect explanation", async () => {
    mode = "pending";
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Work");
    await vi.waitFor(() => expect(received).toHaveLength(1));
    await service.stopForBrowserDisconnect();
    expect(service.hasActiveTurns).toBe(false);
    expect(closed).toHaveBeenCalled();
    expect((await service.readThread(thread.id)).turns[0]).toMatchObject({ status: "interrupted", interruptionReason: expect.stringContaining("disconnected") });
    expect((await create().readThread(thread.id)).turns[0]!.status).toBe("interrupted");
  });

  it("handles tool approval through the existing chat controls", async () => {
    mode = "approval";
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Work");
    await vi.waitFor(() => expect(events.some((event) => event.kind === "request")).toBe(true));
    const approval = events.find((event) => event.kind === "request")!;
    if (approval.kind !== "request") throw new Error("Missing approval");
    await service.respondToRequest(approval.requestId, { decision: "decline" });
    await completed();
    expect(received).toContainEqual({ behavior: "deny", message: "The user declined this action." });
  });

  it("includes images and preserves native provider settings without saving credentials in chat history", async () => {
    const path = join(directory, "image.png");
    await writeFile(path, "fixture image");
    const thread = await service.startThread();
    await service.startTurn(thread.id, "Look", [path]);
    await completed();
    expect(received[0]).toMatchObject({ message: { content: [ { type: "text", text: "Look" }, { type: "image", source: { type: "base64", media_type: "image/png" } } ] } });
    const env = localEnvironment({ ...process.env, ANTHROPIC_API_KEY: "secret", ANTHROPIC_AUTH_TOKEN: "secret", CLAUDE_CODE_OAUTH_TOKEN: "secret", ANTHROPIC_BASE_URL: "https://wrong.invalid", CLAUDE_CODE_USE_BEDROCK: "1" });
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: "secret", ANTHROPIC_AUTH_TOKEN: "secret", CLAUDE_CODE_OAUTH_TOKEN: "secret", ANTHROPIC_BASE_URL: "https://wrong.invalid", CLAUDE_CODE_USE_BEDROCK: "1" });
    expect(claudeOptions(env, directory)).toMatchObject({ env, settingSources: ["user", "project", "local"], strictMcpConfig: true });
    expect(claudeOptions(env, directory)).not.toHaveProperty("settings.forceLoginMethod");
    expect(await readFile(join(directory, "claude", "demo", "conversations.json"), "utf8")).not.toContain("secret");
  });
});
