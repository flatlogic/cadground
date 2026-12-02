// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";
import type { CodexThread, CodexTurn } from "../codex/types";

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 0;
  listeners = new Map<string, (event: { data?: string }) => void>();
  close = vi.fn();
  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
  addEventListener(type: string, listener: (event: { data?: string }) => void) {
    this.listeners.set(type, listener);
  }
  emit(type: string, data?: unknown) { this.listeners.get(type)?.({ data: JSON.stringify(data) }); }
  notify(method: string, params: Record<string, unknown>) {
    this.emit("message", { kind: "notification", method,
      params: { threadId: "thread-1", turnId: "turn-1", ...params } });
  }
}
const turn = (status: CodexTurn["status"], text = "Saved answer"): CodexTurn => ({
  id: "turn-1", status, error: null, startedAt: null, completedAt: null, durationMs: null,
  items: [{ type: "agentMessage", id: "answer", text }],
});
const thread = (turns: CodexTurn[]): CodexThread => ({
  id: "thread-1", turns, name: "My model", preview: "", cwd: "/fixture", source: null,
  threadSource: null, createdAt: 1_700_000_000, updatedAt: 1_700_000_010,
  status: { type: turns.some(t => t.status === "inProgress") ? "active" : "idle" },
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
let chat: CodexChat;
let access: {
  activeThreadId?: string; activeTurnId?: string;
  renderThread(thread: CodexThread): void;
  renderNewThread(): void;
  sendMessage(): Promise<void>;
  stopTurn(): Promise<void>;
  selectThread(id: string, showLoading?: boolean): Promise<void>;
  fetchJson(path: string): Promise<unknown>;
};
let snapshot: ReturnType<typeof deferred<{ thread: CodexThread }>>;
let fetchJson: ReturnType<typeof vi.fn<(path: string) => Promise<unknown>>>;
const query = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
  chat = new CodexChat({ workspaceId: "default", launcherHost: query("#launcher"),
    panelHost: query("#panel"), onOpen: vi.fn(), uploadPointCloud: vi.fn() });
  access = chat as unknown as typeof access;
  // These history/race fixtures start from an already connected session.
  Object.assign(chat, { connectionUnavailable: false, streamConnected: true });
  access.activeThreadId = "thread-1";
  access.renderThread(thread([turn("inProgress", "") ]));
  snapshot = deferred();
  fetchJson = vi.fn((path: string) => path === "/codex/threads/thread-1"
    ? snapshot.promise : Promise.resolve({ data: [thread([turn("completed")])] }));
  access.fetchJson = fetchJson;
});
afterEach(() => { chat.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("chat connection recovery", () => {
  it.each([false, true])("shows progress immediately while a send request is pending (new conversation: %s)", async (newConversation) => {
    if (newConversation) access.renderNewThread();
    else access.renderThread(thread([turn("completed")]));
    query<HTMLTextAreaElement>("#codex-chat-input").value = "How many rooms?";
    const response = deferred<unknown>();
    fetchJson.mockImplementationOnce(() => response.promise);
    const sending = access.sendMessage();
    expect(query("#codex-chat-progress").hidden).toBe(false);
    expect(query("#codex-chat-progress-label").textContent).toBe("Starting CADground AI…");
    expect(query("#codex-chat-connection").textContent).toBe("Starting CADground AI…");
    FakeEventSource.instances[0]!.emit("message", { kind: "status", status: "ready" });
    expect(query("#codex-chat-connection").textContent).toBe("Starting CADground AI…");
    const running = turn("inProgress", "");
    response.resolve(newConversation ? { thread: thread([running]), turn: running } : { turn: running });
    await sending;
    expect(query("#codex-chat-progress").hidden).toBe(false);
    expect(query("#codex-chat-connection").textContent).toBe("CADground AI is working…");
    FakeEventSource.instances[0]!.notify("turn/completed", { turn: turn("completed") });
    expect(query("#codex-chat-progress").hidden).toBe(true);
    expect(query("#codex-chat-connection").textContent).toBe("CADground AI ready");
  });

  it("clears startup progress and restores the message when sending fails", async () => {
    access.renderNewThread();
    query<HTMLTextAreaElement>("#codex-chat-input").value = "How many rooms?";
    const response = deferred<unknown>();
    fetchJson.mockImplementationOnce(() => response.promise.then(() => { throw new Error("AI could not start"); }));
    const sending = access.sendMessage();
    expect(query("#codex-chat-progress").hidden).toBe(false);
    response.resolve(null);
    await sending;
    expect(query("#codex-chat-progress").hidden).toBe(true);
    expect(query<HTMLTextAreaElement>("#codex-chat-input").value).toBe("How many rooms?");
    expect(query("#codex-chat-messages").textContent).toContain("AI could not start");
  });

  it("keeps Send locked until Stop finishes command cleanup, even after turn completion", async () => {
    const cleanup = deferred<{ ok: boolean }>();
    fetchJson.mockImplementation(path => {
      if (path.endsWith("/interrupt")) return cleanup.promise;
      if (path === "/codex/threads/thread-1") return Promise.resolve({ thread: thread([turn("interrupted")]) });
      return Promise.resolve({ data: [thread([turn("interrupted")])] });
    });
    const stopping = access.stopTurn();
    FakeEventSource.instances[0]!.notify("turn/completed", { turn: turn("interrupted") });
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-send").disabled).toBe(true);
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(false);
    expect(query<HTMLButtonElement>("#codex-chat-stop").disabled).toBe(true);
    query<HTMLTextAreaElement>("#codex-chat-input").value = "Wait for cleanup";
    await access.sendMessage();
    expect(fetchJson.mock.calls.some(([path]) => path.endsWith("/turns"))).toBe(false);
    cleanup.resolve({ ok: true });
    await stopping;
    expect(query<HTMLButtonElement>("#codex-chat-send").disabled).toBe(false);
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query<HTMLTextAreaElement>("#codex-chat-input").value).toBe("Wait for cleanup");
  });

  it("shows a cleanup failure even when turn completion arrived first", async () => {
    const cleanup = deferred<{ ok: boolean }>();
    fetchJson.mockImplementationOnce(() => cleanup.promise.then(() => { throw new Error("Could not stop running commands"); }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const stopping = access.stopTurn();
      FakeEventSource.instances[0]!.notify("turn/completed", { turn: turn("interrupted") });
      cleanup.resolve({ ok: false });
      await stopping;
      expect(query("#codex-chat-messages").textContent).toContain("Could not stop running commands");
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("shows one user message per turn when Stop history uses different item IDs", async () => {
    const input = { type: "userMessage", id: "live-input", content: [{ type: "text", text: "Check the same opening" }] };
    const previous = { ...turn("completed"), id: "previous-turn", items: [{ ...input, id: "previous-input" }] };
    access.renderThread(thread([previous, { ...turn("inProgress"), items: [input] }]));
    const stopped = { ...turn("interrupted"), items: [{ ...input, id: "item-2" }] };
    fetchJson.mockImplementation(async path => {
      if (path.endsWith("/interrupt")) return { ok: true };
      if (path === "/codex/threads/thread-1") return { thread: thread([previous, stopped]) };
      return { data: [thread([previous, stopped])] };
    });
    await access.stopTurn();
    expect(document.querySelectorAll('section[data-codex-turn-id="turn-1"] .is-user')).toHaveLength(1);
    FakeEventSource.instances[0]!.notify("item/completed", { item: input });
    expect(document.querySelectorAll('section[data-codex-turn-id="turn-1"] .is-user')).toHaveLength(1);
    access.renderThread(thread([previous, stopped]));
    expect(document.querySelectorAll(".codex-chat-message.is-user")).toHaveLength(2);
    expect(fetchJson.mock.calls.some(([path]) => path.endsWith("/turns"))).toBe(false);
  });

  it("keeps a live user message when recovered history has not saved it yet", () => {
    const input = { type: "userMessage", id: "live-input", content: [{ type: "text", text: "Keep my request" }] };
    access.renderThread(thread([{ ...turn("inProgress"), items: [input] }]));
    access.renderThread(thread([{ ...turn("inProgress"), items: [] }]));
    expect(document.querySelectorAll(".codex-chat-message.is-user")).toHaveLength(1);
    expect(query("#codex-chat-messages").textContent).toContain("Keep my request");
  });

  it("keeps both the original request and a clarification answer in one running turn", () => {
    const request = { type: "userMessage", id: "live-request", content: [{ type: "text", text: "Prepare a survey report" }] };
    const answer = { type: "userMessage", id: "live-answer", content: [{ type: "text", text: "My answer is Metric" }] };
    access.renderThread(thread([{ ...turn("inProgress"), items: [request] }]));
    FakeEventSource.instances[0]!.notify("item/completed", { item: answer });
    expect(document.querySelectorAll(".codex-chat-message.is-user")).toHaveLength(2);
    // A snapshot taken before the answer must not discard the newer input.
    access.renderThread(thread([{ ...turn("inProgress"), items: [request] }]));
    expect(document.querySelectorAll(".codex-chat-message.is-user")).toHaveLength(2);
    access.renderThread(thread([{ ...turn("completed"), items: [
      { ...request, id: "saved-request" }, { ...answer, id: "saved-answer" },
    ] }]));
    FakeEventSource.instances[0]!.notify("item/completed", { item: answer });
    const messages = [...document.querySelectorAll(".codex-chat-message.is-user")];
    expect(messages).toHaveLength(2);
    expect(messages[0]!.textContent).toContain("Prepare a survey report");
    expect(messages[1]!.textContent).toContain("My answer is Metric");
  });

  it("shows one assistant progress message when Stop reloads it under a saved item ID", async () => {
    access.renderNewThread();
    access.activeThreadId = "thread-1";
    const progress = { type: "agentMessage", id: "live-progress", text: "I will measure the opening.\n" };
    const previous = { ...turn("completed"), id: "previous-turn", items: [{ ...progress, id: "previous-progress" }] };
    access.renderThread(thread([previous, { ...turn("inProgress"), items: [progress] }]));
    const stopped = { ...turn("interrupted"), items: [{ ...progress, id: "item-2" }] };
    fetchJson.mockImplementation(async path => {
      if (path.endsWith("/interrupt")) return { ok: true };
      if (path === "/codex/threads/thread-1") return { thread: thread([previous, stopped]) };
      return { data: [thread([previous, stopped])] };
    });
    await access.stopTurn();
    expect(document.querySelectorAll('section[data-codex-turn-id="turn-1"] .is-assistant')).toHaveLength(1);
    expect(query('[data-codex-item-id="item-2"]').textContent).toContain("I will measure the opening.");
    access.renderThread(thread([previous, stopped]));
    expect(document.querySelectorAll(".codex-chat-message.is-assistant")).toHaveLength(2);
    expect(fetchJson.mock.calls.some(([path]) => path.endsWith("/turns"))).toBe(false);
  });

  it("reconciles repeated assistant text one item at a time within its own turn", () => {
    access.renderNewThread();
    access.activeThreadId = "thread-1";
    const progress = { type: "agentMessage", text: "Checking the scan." };
    const live = { ...turn("inProgress"), items: [
      { ...progress, id: "live-first" }, { ...progress, id: "live-second" },
      { ...progress, id: "live-unsaved" },
    ] };
    access.renderThread(thread([live]));
    access.renderThread(thread([{ ...live, items: [
      { ...progress, id: "saved-first" }, { ...progress, id: "saved-second" },
    ] }]));
    expect(document.querySelectorAll(".codex-chat-message.is-assistant")).toHaveLength(3);
    expect(query('[data-codex-item-id="live-unsaved"]').textContent).toContain("Checking the scan.");
  });

  it("keeps assistant content that history has not saved and newer identical streamed messages", async () => {
    access.renderNewThread();
    access.activeThreadId = "thread-1";
    const progress = { type: "agentMessage", id: "existing", text: "Checking the scan." };
    access.renderThread(thread([{ ...turn("inProgress"), items: [progress] }]));
    const source = FakeEventSource.instances[0]!;
    source.emit("open");
    source.notify("item/completed", { item: { ...progress, id: "new-message" } });
    source.notify("item/completed", { item: { ...progress, id: "new-detail", text: "The scan has a missing wall." } });
    snapshot.resolve({ thread: thread([{ ...turn("inProgress"), items: [{ ...progress, id: "saved-existing" }] }]) });
    await flush();
    expect(document.querySelectorAll(".codex-chat-message.is-assistant")).toHaveLength(3);
    expect(query('[data-codex-item-id="new-message"]').textContent).toContain("Checking the scan.");
    expect(query('[data-codex-item-id="new-detail"]').textContent).toContain("missing wall");
  });

  it("refreshes the saved turn after Stop when its completion event was missed", async () => {
    const stopped = turn("interrupted", "Saved result before Stop");
    fetchJson.mockImplementation(async path => {
      if (path.endsWith("/interrupt")) return { ok: true };
      if (path === "/codex/threads/thread-1") return { ok: true, thread: thread([stopped]) };
      return { ok: true, data: [thread([stopped])] };
    });
    await access.stopTurn();
    await vi.advanceTimersByTimeAsync(2000);
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query("#codex-chat-messages").textContent).toContain("Saved result before Stop");
    expect(fetchJson.mock.calls.filter(([path]) => path.endsWith("/interrupt"))).toHaveLength(1);
    expect(fetchJson.mock.calls.some(([path]) => path.endsWith("/turns"))).toBe(false);
  });

  it.each(["error", "stopped"])("refreshes stale running state when the provider reports %s", async status => {
    const source = FakeEventSource.instances[0]!;
    source.emit("message", { kind: "status", status, message: "Provider process ended" });
    snapshot.resolve({ thread: thread([{ ...turn("failed", "Saved partial result"), error: { message: "Provider process ended" } }]) });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query("#codex-chat-messages").textContent).toContain("Saved partial result");
    expect(fetchJson.mock.calls.every(([path]) => !path.endsWith("/turns") && !path.endsWith("/interrupt"))).toBe(true);
  });

  it("waits for a delayed Stop to finish using reads, even without a completion event", async () => {
    let saved = turn("inProgress", "Saved before Stop");
    fetchJson.mockImplementation(async path => {
      if (path.endsWith("/interrupt")) return { ok: true };
      if (path === "/codex/threads/thread-1") return { ok: true, thread: thread([saved]) };
      return { ok: true, data: [thread([saved])] };
    });
    await access.stopTurn();
    expect(query<HTMLButtonElement>("#codex-chat-stop").disabled).toBe(true);
    expect(query("#codex-chat-hint").textContent).toContain("Stop requested");
    await access.stopTurn();
    await vi.advanceTimersByTimeAsync(2000);
    expect(access.activeTurnId).toBe("turn-1");
    saved = turn("interrupted", "Saved before Stop");
    await vi.advanceTimersByTimeAsync(2000);
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-send").disabled).toBe(false);
    const readCount = fetchJson.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(fetchJson).toHaveBeenCalledTimes(readCount);
    expect(fetchJson.mock.calls.filter(([path]) => path.endsWith("/interrupt"))).toHaveLength(1);
    expect(fetchJson.mock.calls.some(([path]) => path.endsWith("/turns"))).toBe(false);
  });

  it("does not switch conversations when an earlier Stop response arrives", async () => {
    const response = deferred<{ ok: boolean }>();
    fetchJson.mockImplementationOnce(() => response.promise);
    const stopping = access.stopTurn();
    access.activeThreadId = "thread-2";
    access.renderThread({ ...thread([turn("completed", "Other conversation")]), id: "thread-2" });
    response.resolve({ ok: true });
    await stopping;
    expect(access.activeThreadId).toBe("thread-2");
    expect(query("#codex-chat-messages").textContent).toContain("Other conversation");
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual(["/codex/threads/thread-1/interrupt"]);
  });

  it("recovers a missed answer and completion without sending the task again", async () => {
    const source = FakeEventSource.instances[0]!;
    source.emit("error");
    expect(document.body.textContent).toContain("Reconnecting");
    source.emit("open");
    snapshot.resolve({ thread: thread([turn("completed")]) });
    await flush();
    expect(query('[data-codex-item-id="answer"]').textContent).toContain("Saved answer");
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(document.body.textContent).not.toContain("Reconnecting");
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([
      "/codex/threads", "/codex/threads/thread-1",
    ]);
    expect(query("#codex-chat-tasks").textContent).not.toContain("Running");
  });

  it("shows a friendly Free tab-close notice on completion and enables an explicit next message", () => {
    const reason = "CADground AI stopped because the Free editor disconnected. Send a message to continue.";
    const interrupted = { ...turn("interrupted"), interruptionReason: reason };
    FakeEventSource.instances[0]!.notify("turn/completed", { turn: interrupted });
    expect(query('#codex-chat-messages [role="status"]').textContent).toBe(reason);
    expect(query('#codex-chat-messages [role="status"]').closest(".codex-chat-details")).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query<HTMLTextAreaElement>("#codex-chat-input").disabled).toBe(false);
    expect(query<HTMLButtonElement>("#codex-chat-send").disabled).toBe(false);
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("recovers a Free interruption notice from history without resending the task", async () => {
    const reason = "CADground AI stopped because the Free editor disconnected. Send a message to continue.";
    FakeEventSource.instances[0]!.emit("open");
    snapshot.resolve({ thread: thread([{ ...turn("interrupted"), interruptionReason: reason }]) });
    await flush();
    expect(query('#codex-chat-messages [role="status"]').textContent).toBe(reason);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query<HTMLTextAreaElement>("#codex-chat-input").disabled).toBe(false);
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([
      "/codex/threads", "/codex/threads/thread-1",
    ]);
  });

  it("identifies an interrupted saved Pro turn even when native history has no reason", async () => {
    FakeEventSource.instances[0]!.emit("open");
    snapshot.resolve({ thread: thread([turn("interrupted")]) });
    await flush();
    expect(query('#codex-chat-messages [role="status"]').textContent).toBe(
      "This task was interrupted before it finished. Saved work is still available. Send a message to continue.",
    );
    expect(query('[data-codex-item-id="answer"]').textContent).toContain("Saved answer");
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query<HTMLButtonElement>("#codex-chat-send").disabled).toBe(false);
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([
      "/codex/threads", "/codex/threads/thread-1",
    ]);
  });

  it("keeps the newer Free interruption notice when a stale running history arrives", async () => {
    const reason = "CADground AI stopped because the Free editor disconnected. Send a message to continue.";
    const source = FakeEventSource.instances[0]!;
    source.emit("open");
    const interrupted = { ...turn("interrupted"), interruptionReason: reason };
    source.notify("turn/completed", { turn: interrupted });
    source.notify("turn/completed", { turn: interrupted });
    snapshot.resolve({ thread: thread([turn("inProgress")]) });
    await flush();
    expect(document.querySelectorAll('#codex-chat-messages [role="status"]')).toHaveLength(1);
    expect(query('#codex-chat-messages [role="status"]').textContent).toBe(reason);
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
  });

  it("removes interrupted-task approvals while preserving other turn and thread requests", () => {
    const source = FakeEventSource.instances[0]!;
    for (const [requestId, threadId, turnId] of [
      ["stopped-turn", "thread-1", "turn-1"],
      ["stopped-thread", "thread-1", undefined],
      ["other-turn", "thread-1", "turn-2"],
      ["other-thread", "thread-2", "turn-1"],
    ]) {
      source.emit("message", { kind: "request", requestId,
        method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
    }
    source.notify("turn/completed", { turn: turn("interrupted") });
    expect(document.querySelector('[data-codex-request-id="stopped-turn"]')).toBeNull();
    expect(document.querySelector('[data-codex-request-id="stopped-thread"]')).toBeNull();
    expect(document.querySelector('[data-codex-request-id="other-turn"]')).not.toBeNull();
    access.activeThreadId = "thread-2";
    access.renderThread({ ...thread([turn("inProgress")]), id: "thread-2" });
    expect(document.querySelector('[data-codex-request-id="other-thread"]')).not.toBeNull();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("removes stale approval cards when reconnect history reports the missed interruption", async () => {
    const source = FakeEventSource.instances[0]!;
    source.emit("message", { kind: "request", requestId: "stale-approval",
      method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-1" } });
    source.emit("open");
    snapshot.resolve({ thread: thread([turn("interrupted")]) });
    await flush();
    expect(document.querySelector('[data-codex-request-id="stale-approval"]')).toBeNull();
  });

  it("keeps the current thread-only approval when history includes an older interrupted turn", () => {
    const source = FakeEventSource.instances[0]!;
    source.notify("turn/started", { turn: { ...turn("inProgress"), id: "turn-2" } });
    source.emit("message", { kind: "request", requestId: "current-approval",
      method: "item/commandExecution/requestApproval", params: { threadId: "thread-1" } });
    access.renderThread(thread([turn("interrupted"), { ...turn("inProgress"), id: "turn-2" }]));
    expect(document.querySelector('[data-codex-request-id="current-approval"]')).not.toBeNull();
  });

  it("removes approvals for an interrupted thread even while another conversation is selected", () => {
    const source = FakeEventSource.instances[0]!;
    source.emit("message", { kind: "request", requestId: "background-approval",
      method: "item/commandExecution/requestApproval", params: { threadId: "thread-2", turnId: "turn-1" } });
    source.notify("turn/completed", { threadId: "thread-2", turn: turn("interrupted") });
    access.activeThreadId = "thread-2";
    access.renderThread({ ...thread([turn("interrupted")]), id: "thread-2" });
    expect(document.querySelector('[data-codex-request-id="background-approval"]')).toBeNull();
  });

  it.each([false, true])("keeps a terminal HTTP response idle for a new conversation: %s", async (newConversation) => {
    if (newConversation) access.renderNewThread();
    else access.renderThread(thread([turn("completed")]));
    query<HTMLTextAreaElement>("#codex-chat-input").value = "Continue explicitly";
    const interrupted = { ...turn("interrupted"), interruptionReason: "The Free editor disconnected. Send a message to continue." };
    fetchJson.mockResolvedValueOnce(newConversation
      ? { thread: thread([interrupted]), turn: interrupted } : { turn: interrupted });
    await access.sendMessage();
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query<HTMLTextAreaElement>("#codex-chat-input").disabled).toBe(false);
    expect(query('#codex-chat-messages [role="status"]').textContent).toBe(interrupted.interruptionReason);
  });

  it("clears a current thread-only approval when interruption arrives through the HTTP response", async () => {
    access.renderThread(thread([turn("completed")]));
    query<HTMLTextAreaElement>("#codex-chat-input").value = "Continue explicitly";
    const response = deferred<{ turn: CodexTurn }>();
    fetchJson.mockImplementationOnce(() => response.promise);
    const sending = access.sendMessage();
    await flush();
    const source = FakeEventSource.instances[0]!;
    source.notify("turn/started", { turn: { ...turn("inProgress"), id: "turn-2" } });
    source.emit("message", { kind: "request", requestId: "pending-approval",
      method: "item/commandExecution/requestApproval", params: { threadId: "thread-1" } });
    response.resolve({ turn: { ...turn("interrupted"), id: "turn-2" } });
    await sending;
    expect(document.querySelector('[data-codex-request-id="pending-approval"]')).toBeNull();
    expect(access.activeTurnId).toBeUndefined();
  });

  it("preserves the newer streamed completion when its earlier running HTTP response arrives", async () => {
    access.renderThread(thread([turn("completed")]));
    query<HTMLTextAreaElement>("#codex-chat-input").value = "Continue explicitly";
    const response = deferred<{ turn: CodexTurn }>();
    fetchJson.mockImplementationOnce(() => response.promise);
    const sending = access.sendMessage();
    await flush();
    const source = FakeEventSource.instances[0]!;
    const running = { ...turn("inProgress"), id: "turn-2" };
    const interrupted = { ...running, status: "interrupted" as const,
      interruptionReason: "The Free editor disconnected. Send a message to continue." };
    source.notify("turn/started", { turn: running });
    source.notify("turn/completed", { turn: interrupted });
    response.resolve({ turn: running });
    await sending;
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query<HTMLTextAreaElement>("#codex-chat-input").disabled).toBe(false);
    expect(query('#codex-chat-messages [role="status"]').textContent).toBe(interrupted.interruptionReason);
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  it("preserves manual Stop behavior without a Free tab-close notice", () => {
    FakeEventSource.instances[0]!.notify("turn/completed", { turn: turn("interrupted") });
    expect(query('#codex-chat-messages [role="status"]').textContent).toContain("This task was interrupted");
    expect(query('#codex-chat-messages [role="status"]').textContent).not.toContain("Free editor disconnected");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
    expect(query<HTMLTextAreaElement>("#codex-chat-input").disabled).toBe(false);
  });

  it("keeps newer stream deltas, completion and open Details when a stale snapshot arrives", async () => {
    const source = FakeEventSource.instances[0]!;
    source.notify("item/started", { item: { type: "commandExecution", id: "cmd", command: "inspect" } });
    query<HTMLDetailsElement>(".codex-chat-details").open = true;
    source.emit("open");
    expect(fetchJson).toHaveBeenCalledWith("/codex/threads/thread-1");
    source.notify("item/agentMessage/delta", { itemId: "answer", delta: "New streamed answer" });
    source.notify("turn/completed", { turn: turn("completed") });
    snapshot.resolve({ thread: thread([turn("inProgress", "Old answer")]) });
    await flush();
    expect(query('[data-codex-item-id="answer"]').textContent).toContain("New streamed answer");
    expect(query('[data-codex-item-id="answer"]').textContent).not.toContain("Old answer");
    expect(access.activeTurnId).toBeUndefined();
    expect(query<HTMLDetailsElement>(".codex-chat-details").open).toBe(true);
  });

  it("retains a newly started turn absent from a not-yet-persisted snapshot", async () => {
    const source = FakeEventSource.instances[0]!;
    source.emit("open");
    expect(fetchJson).toHaveBeenCalledWith("/codex/threads/thread-1");
    source.notify("turn/started", { turn: { ...turn("inProgress"), id: "turn-2", items: [] } });
    snapshot.resolve({ thread: thread([turn("completed")]) });
    await flush();
    expect(access.activeTurnId).toBe("turn-2");
  });

  it("ignores old source callbacks and in-flight snapshots after scene rebinding or disposal", async () => {
    const source = FakeEventSource.instances[0]!;
    source.emit("open");
    window.history.replaceState(null, "", "?scene=other");
    chat.refreshSceneBinding();
    const count = fetchJson.mock.calls.length;
    const reboundStatus = query("#codex-chat-connection").textContent;
    const reboundProgress = query("#codex-chat-progress-label").textContent;
    source.emit("error");
    source.emit("open");
    source.notify("item/completed", { item: { type: "agentMessage", id: "old", text: "Wrong scene" } });
    snapshot.resolve({ thread: thread([turn("completed", "Wrong snapshot")]) });
    await flush();
    expect(fetchJson).toHaveBeenCalledTimes(count);
    expect(document.body.textContent).not.toContain("Wrong");
    expect(query("#codex-chat-connection").textContent).toBe(reboundStatus);
    expect(query("#codex-chat-progress-label").textContent).toBe(reboundProgress);
    chat.dispose();
    FakeEventSource.instances[1]!.emit("open");
    expect(fetchJson).toHaveBeenCalledTimes(count);
    window.history.replaceState(null, "", "/");
  });

  it("does not replace a different selected thread with an earlier snapshot", async () => {
    FakeEventSource.instances[0]!.emit("open");
    expect(fetchJson).toHaveBeenCalledWith("/codex/threads/thread-1");
    access.activeThreadId = "thread-2";
    snapshot.resolve({ thread: thread([turn("completed", "Wrong conversation")]) });
    await flush();
    expect(document.body.textContent).not.toContain("Wrong conversation");
  });

  it("retries closed streams with bounded backoff, leaving native CONNECTING retries alone", async () => {
    FakeEventSource.instances[0]!.emit("error");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    for (const delay of [1000, 2000, 4000]) {
      const source = FakeEventSource.instances.at(-1)!;
      source.readyState = 2;
      source.emit("error");
      source.emit("error");
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(FakeEventSource.instances).toHaveLength(4);
    const source = FakeEventSource.instances.at(-1)!;
    source.readyState = 2;
    source.emit("error");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeEventSource.instances).toHaveLength(5);
    expect(query<HTMLButtonElement>("#codex-chat-send").disabled).toBe(true);
  });

  it("cancels a closed-stream retry when disposed", async () => {
    const source = FakeEventSource.instances[0]!;
    source.readyState = 2;
    source.emit("error");
    chat.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
