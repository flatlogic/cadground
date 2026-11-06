// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexStreamEvent, CodexThread, CodexThreadItem, CodexTurn } from "../codex/types";
import { CodexChat } from "./CodexChat";

type ChatAccess = {
  activeThreadId?: string;
  renderThread(thread: CodexThread): void;
  handleEvent(event: CodexStreamEvent): void;
};

const turn = (id: string, items: CodexThreadItem[]): CodexTurn => ({
  id, items, status: "completed", error: null,
  startedAt: 1_700_000_000, completedAt: 1_700_000_010, durationMs: 10_000,
});
const thread = (turns: CodexTurn[], id = "thread-1"): CodexThread => ({
  id, turns, name: "Test scene", preview: "", cwd: "/fixture", source: null,
  threadSource: null, createdAt: 1_700_000_000, updatedAt: 1_700_000_010,
  status: { type: "idle" },
});
const event = (method: string, params: Record<string, unknown>): CodexStreamEvent => ({
  kind: "notification", method, params: { threadId: "thread-1", turnId: "turn-1", ...params },
});
const query = <T extends Element = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const messages = () => query("#codex-chat-messages");
const group = () => query<HTMLDetailsElement>(".codex-chat-details");

let chat: CodexChat;
let access: ChatAccess;
beforeEach(() => {
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
  chat = new CodexChat({
    workspaceId: "fixture", launcherHost: query("#launcher"), panelHost: query("#panel"),
    onOpen: vi.fn(), uploadPointCloud: vi.fn(),
  });
  access = chat as unknown as ChatAccess;
  access.activeThreadId = "thread-1";
});
afterEach(() => { chat.dispose(); vi.unstubAllGlobals(); });

describe("CADground AI conversation details", () => {
  it("shows the running tool beside closed Details and clears the live label on completion", () => {
    Object.assign(chat, { connectionUnavailable: false, streamConnected: true });
    const running = { ...turn("turn-1", []), status: "inProgress" as const };
    access.renderThread(thread([running]));
    const tool = { type: "mcpToolCall", id: "measure", tool: "measure_distance", status: "inProgress", arguments: { internal: "not in progress label" } };
    access.handleEvent(event("item/started", { item: tool }));
    expect(group().open).toBe(false);
    expect(group().querySelector("summary")!.textContent).toBe("Details · Running: Measure distance");
    expect(query("#codex-chat-progress-label").textContent).toBe("Running: Measure distance");
    expect(group().querySelector("summary")!.textContent).not.toContain("internal");
    access.handleEvent(event("item/completed", { item: { ...tool, status: "completed" } }));
    expect(group().querySelector("summary")!.textContent).toBe("Details · Last tool: Measure distance");
    access.handleEvent(event("turn/completed", { turn: turn("turn-1", []) }));
    expect(group().querySelector("summary")!.textContent).toBe("Details");
    expect(query<HTMLElement>("#codex-chat-progress").hidden).toBe(true);
  });

  it("keeps a running tool visible while another tool finishes in parallel, including after refresh", () => {
    Object.assign(chat, { connectionUnavailable: false, streamConnected: true });
    const tools = [
      { type: "mcpToolCall", id: "measure", tool: "measure_distance", status: "inProgress" },
      { type: "mcpToolCall", id: "picture", tool: "take_picture", status: "completed" },
    ];
    const running = { ...turn("turn-1", tools), status: "inProgress" as const };
    access.renderThread(thread([running]));
    group().open = true;
    access.renderThread(thread([running]));
    expect(group().open).toBe(true);
    expect(query("#codex-chat-progress-label").textContent).toBe("Running: Measure distance");
    access.handleEvent(event("item/completed", { item: { ...tools[0], status: "completed" } }));
    expect(query("#codex-chat-progress-label").textContent).toBe("Last tool: Take picture");
  });

  it("labels thinking without copying working notes into the live preview, and reports a connection loss", () => {
    Object.assign(chat, { connectionUnavailable: false, streamConnected: true });
    access.renderThread(thread([{ ...turn("turn-1", []), status: "inProgress" }]));
    access.handleEvent(event("item/reasoning/summaryTextDelta", { itemId: "notes", delta: "Internal working note" }));
    expect(group().querySelector("summary")!.textContent).toBe("Details · Thinking…");
    expect(query("#codex-chat-progress-label").textContent).toBe("Thinking…");
    window.dispatchEvent(new Event("offline"));
    expect(query("#codex-chat-progress-label").textContent).toBe("Reconnecting to check your request…");
    expect(query("#codex-chat-progress").classList.contains("is-unavailable")).toBe(true);
    expect(group().classList.contains("is-running")).toBe(false);
  });

  it("uses the product name and groups all technical activity once per turn", () => {
    access.renderThread(thread([
      turn("turn-1", [
        { type: "userMessage", id: "user-1", content: [{ type: "text", text: "Inspect the roof" }] },
        { type: "agentMessage", id: "intro", text: "I will inspect the scene." },
        { type: "plan", id: "plan", text: "Inspect source" },
        { type: "reasoning", id: "notes", summary: ["Existing working note"] },
        { type: "commandExecution", id: "command", command: "inspect", aggregatedOutput: "Technical output" },
        { type: "fileChange", id: "files", changes: [{ path: "outputs/roof.step" }] },
        { type: "mcpToolCall", id: "tool", tool: "get_scene_state", arguments: {}, result: { points: 200_000 } },
        { type: "webSearch", id: "search", query: "roof" },
        { type: "agentMessage", id: "answer", text: "The roof has two slopes." },
      ]),
      turn("turn-2", [{ type: "commandExecution", id: "other", command: "second" }]),
    ]));
    expect(query("#toggle-agent-dock").getAttribute("aria-label")).toBe("Chat");
    expect(query(".codex-chat-header strong").textContent).toBe("CADground AI");
    expect(query(".codex-chat-message.is-assistant .codex-chat-message-label").textContent).toBe("CADground AI");
    expect(messages().querySelectorAll(".codex-chat-details")).toHaveLength(2);
    expect(group().open).toBe(false);
    expect(group().querySelector("summary")!.textContent).toBe("Details");
    expect(group().querySelectorAll(".codex-chat-activity")).toHaveLength(6);
    expect(group().querySelector(".codex-chat-message")).toBeNull();
    expect(query('[data-codex-item-id="answer"]').closest(".codex-chat-details")).toBeNull();
  });

  it.each([
    ["item/plan/delta", "content"],
    ["item/reasoning/summaryTextDelta", "content"],
    ["item/commandExecution/outputDelta", "output"],
    ["item/fileChange/outputDelta", "output"],
  ])("keeps an out-of-order %s inside closed Details", (method, part) => {
    access.renderThread(thread([]));
    access.handleEvent(event(method, { itemId: "early", delta: "Technical delta" }));
    expect(group().open).toBe(false);
    expect(group().querySelector(`[data-codex-item-part="${part}"]`)!.textContent).toBe("Technical delta");
    expect(messages().querySelector(".codex-chat-message.is-assistant")).toBeNull();
  });

  it("streams assistant text outside Details", () => {
    access.renderThread(thread([]));
    access.handleEvent(event("item/agentMessage/delta", { itemId: "answer", delta: "Hello **there**" }));
    expect(query('[data-codex-item-id="answer"] strong').textContent).toBe("there");
    expect(messages().querySelector(".codex-chat-details")).toBeNull();
  });

  it("retains disclosure state across item updates and thread refresh, without editing saved items", () => {
    const item = { type: "commandExecution", id: "command", command: "inspect" };
    const saved = thread([turn("turn-1", [item])]);
    const before = JSON.stringify(saved);
    access.renderThread(saved);
    group().open = true;
    query<HTMLDetailsElement>('[data-codex-item-id="command"]').open = true;
    access.handleEvent(event("item/completed", { item: { ...item, aggregatedOutput: "done" } }));
    expect(group().open).toBe(true);
    expect(query<HTMLDetailsElement>('[data-codex-item-id="command"]').open).toBe(true);
    access.renderThread(saved);
    expect(group().open).toBe(true);
    expect(query<HTMLDetailsElement>('[data-codex-item-id="command"]').open).toBe(true);
    group().open = false;
    access.renderThread(saved);
    expect(group().open).toBe(false);
    expect(JSON.stringify(saved)).toBe(before);
  });

  it("preserves unpersisted live items in their own turn without duplicate Details", () => {
    const saved = thread([turn("turn-1", [{ type: "plan", id: "plan", text: "Inspect" }])]);
    access.renderThread(saved);
    access.handleEvent(event("item/commandExecution/outputDelta", { itemId: "live", delta: "Live output" }));
    access.renderThread(saved);
    access.renderThread(saved);
    expect(messages().querySelectorAll(".codex-chat-details")).toHaveLength(1);
    expect(group().querySelectorAll('[data-codex-item-id="live"]')).toHaveLength(1);
    expect(group().textContent).toContain("Live output");
    access.activeThreadId = "thread-2";
    access.renderThread(thread([turn("turn-1", [{ type: "plan", id: "other", text: "Other" }])], "thread-2"));
    expect(group().textContent).not.toContain("Live output");
    expect(group().open).toBe(false);
  });

  it("keeps late events attached to the correct turn", () => {
    access.renderThread(thread([turn("turn-1", []), turn("turn-2", [{ type: "plan", id: "p2" }])]));
    access.handleEvent(event("item/started", { item: { type: "commandExecution", id: "late", command: "late" } }));
    expect(query('[data-codex-item-id="late"]').closest("section")!.dataset.codexTurnId).toBe("turn-1");
    expect(messages().querySelector("section")!.dataset.codexTurnId).toBe("turn-1");
  });

  it("moves an orphan item into its real turn when its start arrives", () => {
    access.renderThread(thread([]));
    access.handleEvent(event("item/commandExecution/outputDelta", { turnId: undefined, itemId: "orphan", delta: "Early" }));
    group().open = true;
    access.handleEvent(event("item/completed", { turnId: undefined, item: { type: "commandExecution", id: "orphan", status: "failed" } }));
    access.handleEvent(event("item/started", { item: { type: "commandExecution", id: "orphan", command: "inspect" } }));
    expect(query('[data-codex-item-id="orphan"]').closest("section")!.dataset.codexTurnId).toBe("turn-1");
    expect(messages().querySelectorAll(".codex-chat-details")).toHaveLength(1);
    expect(messages().querySelector('section[data-codex-turn-id="pending"]')).toBeNull();
    expect(group().open).toBe(true);
    expect(messages().querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps intermediate command failures inside closed Details without task alerts", () => {
    access.renderThread(thread([]));
    const item = { type: "commandExecution", id: "failed", command: "inspect", exitCode: 1 };
    access.handleEvent(event("item/completed", { item }));
    expect(messages().querySelector('[role="alert"]')).toBeNull();
    expect(query('[data-codex-item-id="failed"] summary').textContent).toContain("failed");
    expect(group().textContent).toContain("Exit code: 1");
    expect(group().open).toBe(false);
    access.handleEvent(event("item/completed", { item }));
    expect(messages().querySelectorAll('[role="alert"]')).toHaveLength(0);
    access.handleEvent(event("item/completed", { item: { ...item, exitCode: 0 } }));
    expect(messages().querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps recovered step diagnostics in Details throughout a successful task", () => {
    access.renderThread(thread([]));
    access.handleEvent(event("turn/started", { turn: { ...turn("turn-1", []), status: "inProgress" } }));
    const probe = { type: "commandExecution", id: "probe", command: "command -v optional-tool",
      aggregatedOutput: "Optional tool was not found", exitCode: 1 };
    access.handleEvent(event("item/completed", { item: probe }));
    expect(messages().querySelector('[role="alert"]')).toBeNull();
    access.handleEvent(event("item/completed", { item: { type: "agentMessage", id: "answer", text: "PDF saved." } }));
    access.handleEvent(event("turn/completed", { turn: turn("turn-1", [probe]) }));
    expect(messages().querySelector('[role="alert"]')).toBeNull();
    expect(query('[data-codex-item-id="answer"]').textContent).toContain("PDF saved.");
    expect(group().textContent).toContain("Optional tool was not found");
    expect(group().textContent).toContain("Exit code: 1");
    expect(query('[data-codex-item-id="probe"] summary').textContent).toContain("failed");
  });

  it("keeps recovered failures in Details after reopening a completed task or receiving a late event", () => {
    const probe = { type: "commandExecution", id: "probe", command: "inspect", exitCode: 1,
      aggregatedOutput: "Probe failed; the next approach succeeded" };
    access.renderThread(thread([turn("turn-1", [probe,
      { type: "agentMessage", id: "answer", text: "PDF saved." }])]));
    expect(messages().querySelector('[role="alert"]')).toBeNull();
    access.handleEvent(event("item/completed", { item: probe }));
    expect(messages().querySelector('[role="alert"]')).toBeNull();
    expect(group().textContent).toContain("Probe failed; the next approach succeeded");
    expect(group().textContent).toContain("Exit code: 1");
    expect(group().open).toBe(false);
  });

  it("keeps multiple failed command, file and MCP attempts in Details during streaming and history reload", () => {
    const failures: CodexThreadItem[] = [
      { type: "commandExecution", id: "command-1", command: "inspect", exitCode: 1, aggregatedOutput: "Missing optional tool" },
      { type: "fileChange", id: "file-1", status: "failed", changes: [{ path: "outputs/spec.pdf" }] },
      { type: "mcpToolCall", id: "mcp-1", tool: "take_picture", error: { message: "Capture failed" } },
    ];
    const running = { ...turn("turn-1", failures), status: "inProgress" as const };
    access.renderThread(thread([]));
    access.handleEvent(event("turn/started", { turn: { ...running, items: [] } }));
    for (const item of failures) {
      access.handleEvent(event("item/completed", { item }));
    }
    expect(messages().querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(group().querySelectorAll('[data-codex-activity-failed="true"]')).toHaveLength(3);
    expect(group().textContent).toContain("Missing optional tool");
    expect(group().textContent).toContain("Capture failed");
    access.renderThread(thread([running]));
    expect(messages().querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(group().querySelectorAll('[data-codex-activity-failed="true"]')).toHaveLength(3);
    access.handleEvent(event("turn/completed", { turn: { ...running, status: "failed", error: { message: "No PDF could be created" } } }));
    expect(messages().querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(query('[role="alert"]').textContent).toContain("could not complete this task");
    expect(group().textContent).toContain("No PDF could be created");
  });

  it("keeps approval context and actions visible while collapsing the technical payload", () => {
    access.handleEvent({ kind: "request", requestId: "approval-1", method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", command: "inspect --verbose", reason: "Inspect the uploaded roof" } });
    const card = query(".codex-chat-request");
    expect(card.querySelector("p")!.textContent).toBe("Inspect the uploaded roof");
    expect(card.querySelector<HTMLDetailsElement>("details")!.open).toBe(false);
    expect(card.querySelector("details")!.textContent).toContain("inspect --verbose");
    expect(card.querySelectorAll(".codex-chat-request-actions > button")).toHaveLength(3);
    expect(card.querySelector("details button")).toBeNull();
    card.querySelector<HTMLDetailsElement>("details")!.open = true;
    access.handleEvent({ kind: "request", requestId: "approval-2", method: "item/fileChange/requestApproval",
      params: { threadId: "thread-1", reason: "Save the result" } });
    expect(query<HTMLDetailsElement>('[data-codex-request-id="approval-1"] details').open).toBe(true);
  });

  it.each([null, { message: "Synthetic provider failure" }])("shows one failed-task alert with error %j in history and on completion", (error) => {
    const failed = { ...turn("turn-1", []), status: "failed" as const, error };
    access.renderThread(thread([failed]));
    expect(query('[role="alert"]').closest(".codex-chat-details")).toBeNull();
    if (error) {
      expect(group().textContent).toContain(error.message);
    }
    access.handleEvent(event("turn/completed", { turn: failed }));
    expect(messages().querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(group().open).toBe(false);
  });

  it("leaves user questions outside technical Details", () => {
    access.handleEvent({ kind: "request", requestId: "question", method: "item/tool/requestUserInput",
      params: { threadId: "thread-1", questions: [{ id: "format", question: "Which export format?", options: null }] } });
    expect(query(".codex-chat-question-form").closest("details")).toBeNull();
    expect(query(".codex-chat-question-form").textContent).toContain("Which export format?");
  });

  it("does not scroll away from older messages during streaming or refresh", () => {
    const saved = thread([turn("turn-1", [{ type: "agentMessage", id: "answer", text: "Hello" }])]);
    access.renderThread(saved);
    Object.defineProperties(messages(), { scrollHeight: { value: 1_000 }, clientHeight: { value: 200 } });
    messages().scrollTop = 120;
    access.handleEvent(event("item/agentMessage/delta", { itemId: "answer", delta: " world" }));
    expect(messages().scrollTop).toBe(120);
    access.handleEvent(event("item/started", { item: { type: "commandExecution", id: "command", command: "inspect" } }));
    expect(messages().scrollTop).toBe(120);
    access.renderThread(saved);
    expect(messages().scrollTop).toBe(120);
    messages().scrollTop = 800;
    access.handleEvent(event("item/agentMessage/delta", { itemId: "answer", delta: "!" }));
    expect(messages().scrollTop).toBe(1_000);
  });
});
