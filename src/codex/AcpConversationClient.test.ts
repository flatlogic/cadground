import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpConversationClient } from "./AcpConversationClient";
import type { AcpProvider } from "./chatProviders";
import type { LocalChatLaunch } from "./localChatConfig";
import type { CodexStreamEvent, CodexThread, CodexThreadItem, CodexTurn } from "./types";

let directory: string;
let client: AcpConversationClient;
let events: CodexStreamEvent[];
const create = (provider: AcpProvider = "kimi", scene = "scene-a", configuration: LocalChatLaunch = {
  command: process.execPath, args: [resolve("tests/acp-agent.fixture.mjs")],
}) => new AcpConversationClient({
  provider, cwd: directory, historyPath: join(directory, provider, scene, "conversations.json"),
  env: { ...process.env, CADGROUND_LOCAL_MODE: "1", CADGROUND_MCP_ROOT: process.cwd(),
    CADGROUND_WORKSPACE_ROOT: directory, CADGROUND_HUB_PORT: "12345", CADGROUND_WORKSPACE_ID: "test-project", CADGROUND_SCENE_ID: scene },
  configuration,
  launch: spawn, onEvent: event => events.push(structuredClone(event)),
});
const start = async () => (await client.request<{ thread: CodexThread }>("thread/start", { developerInstructions: "Bound to scene-a" })).thread;
const send = async (threadId: string, text = "Inspect", model = "local-qwen") => (await client.request<{ turn: CodexTurn }>("turn/start", {
  threadId, input: [{ type: "text", text, text_elements: [] }], model,
})).turn;
const completed = async () => {
  for (let i = 0; i < 100; i++) {
    if (events.some(event => event.kind === "notification" && event.method === "turn/completed")) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("ACP fixture turn did not complete");
};
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "cadground-acp-"));
  await mkdir(join(directory, "outputs"));
  events = [];
  client = create();
});
afterEach(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }); });

describe("native ACP chat", () => {
  it("launches the default external Claude connector from PATH, including Windows npm-style shims", async () => {
    await client.stop();
    const bin = join(directory, "external agent bin");
    await mkdir(bin);
    const fixture = resolve("tests/acp-agent.fixture.mjs");
    const executable = join(bin, process.platform === "win32" ? "claude-agent-acp.cmd" : "claude-agent-acp");
    await writeFile(executable, process.platform === "win32"
      ? `@"${process.execPath}" "${fixture}" %*\r\n`
      : `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(fixture).href)};\n`, { mode: 0o755 });
    const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === "path") ?? "PATH";
    client = create("claude", "scene-a", { env: { [pathKey]: `${bin}${delimiter}${process.env[pathKey] ?? ""}` } });
    const thread = await start();
    await send(thread.id);
    await completed();
    const saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(saved.thread.turns[0]!.status).toBe("completed");
  });

  it.each(["claude", "kimi", "opencode", "hermes"] as const)("connects %s with exact project/scene binding and native options", async provider => {
    await client.stop();
    client = create(provider);
    expect(await client.modelOptions()).toMatchObject({ model: "local-qwen", models: [{ value: "local-qwen" }], efforts: [] });
    const thread = await start();
    await send(thread.id);
    await completed();
    const native = JSON.parse(await readFile(join(directory, "native-session.json"), "utf8"));
    expect(native.cwd).toBe(directory);
    expect(native.mcpServers[0]).toMatchObject({ name: "cadground", command: process.execPath,
      env: expect.arrayContaining([{ name: "CADGROUND_WORKSPACE_ID", value: "test-project" }, { name: "CADGROUND_SCENE_ID", value: "scene-a" }, { name: "CADGROUND_HUB_PORT", value: "12345" }]) });
    const saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(saved.thread.turns[0]).toMatchObject({ status: "completed" });
    expect(saved.thread.turns[0]!.items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "Scene inspected." }));
    expect(saved.thread.turns[0]!.items).toContainEqual(expect.objectContaining({ tool: "get_scene_state", status: "completed", result: { pointCount: 18000 } }));
    const messages = saved.thread.turns[0]!.items.filter(item => item.type === "userMessage" || item.type === "agentMessage");
    for (const item of messages) {
      expect(item.startedAtMs).toEqual(expect.any(Number));
      expect(item.startedAtMs).toBeGreaterThanOrEqual(saved.thread.turns[0]!.startedAt! * 1000);
      expect(item.startedAtMs).toBeLessThanOrEqual(saved.thread.turns[0]!.completedAt! * 1000);
    }
    const chunks = events.flatMap(event => event.kind === "notification" && event.method === "item/completed"
      ? [event.params.item as CodexThreadItem] : []).filter(item => item.type === "agentMessage");
    expect(chunks).toHaveLength(2);
    expect(chunks.map(item => item.startedAtMs)).toEqual([messages[1]!.startedAtMs, messages[1]!.startedAtMs]);
    await client.stop();
    client = create(provider);
    const restored = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(restored.thread.turns[0]!.items.filter(item => item.type === "userMessage" || item.type === "agentMessage")).toEqual(messages);
  });

  it("reports a rejected model, preserves input, and retries the same native session", async () => {
    const thread = await start();
    await send(thread.id, "Inspect", "gpt-6-astra");
    await completed();
    let saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(saved.thread.turns[0]).toMatchObject({ status: "failed", error: { message: expect.stringContaining("Unknown model: gpt-6-astra") } });
    expect(saved.thread.turns[0]!.items[0]).toMatchObject({ type: "userMessage", content: [{ type: "text", text: "Inspect" }] });
    events = [];
    await client.request("turn/start", { threadId: thread.id, modelMode: "auto",
      input: [{ type: "text", text: "Inspect", text_elements: [] }] });
    await completed();
    saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(saved.thread.turns.map(turn => turn.status)).toEqual(["failed", "completed"]);
    expect(saved.thread.settings).toMatchObject({ model: "local-qwen", modelMode: "auto" });
  });

  it.each(["claude", "kimi"] as const)("relays %s permission and cancels while approval is pending", async provider => {
    await client.stop();
    client = create(provider);
    const thread = await start();
    const turn = await send(thread.id, "permission");
    for (let i = 0; i < 100 && !events.some(event => event.kind === "request"); i++) await new Promise(resolve => setTimeout(resolve, 20));
    const request = events.find(event => event.kind === "request")!;
    expect(request).toMatchObject({ kind: "request", method: "item/tool/requestApproval",
      params: { input: [{ type: "content", content: { type: "text", text: "Write outputs/report.pdf" } }] } });
    await client.request("turn/interrupt", { threadId: thread.id, turnId: turn.id });
    const saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(saved.thread.turns[0]!.status).toBe("interrupted");
    if (request.kind === "request") await expect(client.respond(request.requestId, { decision: "accept" })).rejects.toThrow("no longer pending");
    events = [];
    await send(thread.id, "permission");
    for (let i = 0; i < 100 && !events.some(event => event.kind === "request"); i++) await new Promise(resolve => setTimeout(resolve, 20));
    const next = events.find(event => event.kind === "request")!;
    if (next.kind !== "request") throw new Error("Missing permission request");
    await client.respond(next.requestId, { decision: "accept" });
    await completed();
    const native = JSON.parse(await readFile(join(directory, "native-session.json"), "utf8"));
    expect(native.permission.outcome).toEqual({ outcome: "selected", optionId: "allow" });
  });

  it.each(["claude", "kimi"] as const)("loads the %s native session after restart without duplicating replayed history and isolates scenes", async provider => {
    await client.stop();
    client = create(provider);
    const thread = await start();
    await send(thread.id);
    await completed();
    await client.stop();
    client = create(provider);
    await client.request("thread/resume", { threadId: thread.id, developerInstructions: "Still scene-a" });
    events = [];
    await Promise.all([client.modelOptions(thread.id), send(thread.id, "Continue")]);
    await completed();
    const saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(saved.thread.turns).toHaveLength(2);
    expect(JSON.stringify(saved)).not.toContain("Native history replay");
    const native = JSON.parse(await readFile(join(directory, "native-session.json"), "utf8"));
    expect(native.loads).toBe(1);
    const otherScene = create(provider, "scene-b");
    await expect(otherScene.request("thread/read", { threadId: thread.id })).rejects.toThrow("not found in this project and scene");
    await otherScene.stop();
  });

  it("surfaces an empty native completion instead of silently accepting a missing reply", async () => {
    const thread = await start();
    await send(thread.id, "empty");
    await completed();
    const saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: thread.id });
    expect(saved.thread.turns[0]).toMatchObject({ status: "failed", error: { message: expect.stringContaining("ended without a response") } });
  });

  it("keeps Claude image attachments and scene instructions in the built-in conversation", async () => {
    await client.stop();
    client = create("claude");
    const path = join(directory, "scan.png");
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
    await writeFile(path, image);
    const thread = await start();
    await client.request("turn/start", { threadId: thread.id, input: [
      { type: "text", text: "Measure this opening", text_elements: [] }, { type: "localImage", path },
    ] });
    await completed();
    const native = JSON.parse(await readFile(join(directory, "native-session.json"), "utf8"));
    expect(native.prompt).toEqual([
      { type: "text", text: "Bound to scene-a" }, { type: "text", text: "Measure this opening" },
      { type: "image", mimeType: "image/png", data: image.toString("base64") },
    ]);
  });

  it("preserves pre-ACP Claude history and resumes its existing native session", async () => {
    await client.stop();
    const historyPath = join(directory, "claude", "scene-a", "conversations.json");
    await mkdir(join(directory, "claude", "scene-a"), { recursive: true });
    const oldThread = { id: "existing-chat", preview: "Measure roof", name: null, cwd: directory,
      source: "claude", threadSource: "cadground:claude", createdAt: 1, updatedAt: 2, status: { type: "idle" },
      turns: [{ id: "old-turn", status: "completed", error: null, items: [{ id: "reply", type: "agentMessage", text: "Roof measured." }] }] };
    await writeFile(historyPath, JSON.stringify({ version: 1, threads: [{ thread: oldThread, sessionId: "native-claude-session" }] }));
    await writeFile(join(directory, "native-session.json"), JSON.stringify({ sessionId: "native-claude-session", cwd: directory }));
    client = create("claude");
    await client.request("thread/resume", { threadId: oldThread.id, developerInstructions: "Bound to scene-a" });
    await send(oldThread.id, "Continue the report");
    await completed();
    const saved = await client.request<{ thread: CodexThread }>("thread/read", { threadId: oldThread.id });
    expect(saved.thread.turns).toHaveLength(2);
    expect(saved.thread.turns[0]).toEqual(oldThread.turns[0]);
    expect(saved.thread.turns[1]!.status).toBe("completed");
    const native = JSON.parse(await readFile(join(directory, "native-session.json"), "utf8"));
    expect(native.sessionId).toBe("native-claude-session");
    expect(native.loads).toBe(1);
  });

  it("explains how to install Claude when the external connector is missing", async () => {
    await client.stop();
    client = create("claude", "scene-a", { command: join(directory, "missing-claude-agent-acp") });
    await expect(client.modelOptions()).rejects.toThrow("npm install --global @agentclientprotocol/claude-agent-acp@0.110.1");
    await expect(client.request("thread/list")).resolves.toEqual({ data: [], nextCursor: null });
  });
});
