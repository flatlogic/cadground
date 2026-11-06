// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";

class EventStream {
  static instances: EventStream[] = [];
  static CLOSED = 2;
  readyState = 1;
  listeners = new Map<string, (event: { data: string }) => void>();
  close = vi.fn();
  constructor(readonly url: string) { EventStream.instances.push(this); }
  addEventListener(name: string, callback: (event: { data: string }) => void) { this.listeners.set(name, callback); }
  emit(name: string, data?: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
  ready() { this.emit("message", { kind: "status", status: "ready" }); }
}
const query = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const send = () => query<HTMLButtonElement>("#codex-chat-send");
const status = () => query("#codex-chat-connection").textContent;
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
let chat: CodexChat;
let httpFailure: boolean;
let httpStatus: number;
let savedThread: Record<string, unknown>;
let requests: Array<{ path: string; method: string }>;
let fetchMock: ReturnType<typeof vi.fn>;
const thread = (running: boolean) => ({
  id: "thread-1", name: "Model", preview: "", cwd: "/fixture", createdAt: 1_700_000_000, updatedAt: 1_700_000_000,
  status: { type: running ? "active" : "idle" },
  turns: [{ id: "turn-1", status: running ? "inProgress" : "interrupted", error: null,
    interruptionReason: running ? undefined : "Work stopped because the Free editor disconnected.",
    items: [{ id: "answer", type: "agentMessage", text: running ? "Working" : "Saved result after reconnect" }] }],
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  EventStream.instances = [];
  httpFailure = false;
  httpStatus = 200;
  savedThread = thread(false);
  requests = [];
  vi.stubGlobal("EventSource", EventStream);
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push({ path, method: init?.method ?? "GET" });
    if (httpFailure) throw new TypeError("Failed to fetch");
    return { ok: httpStatus === 200, status: httpStatus, json: async () => httpStatus !== 200
      ? { ok: false, error: "Service unavailable" }
      : { ok: true, data: [savedThread], thread: savedThread } };
  });
  vi.stubGlobal("fetch", fetchMock);
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div><button id="scene-edit">Edit scene</button>';
  chat = new CodexChat({ workspaceId: "default", launcherHost: query("#launcher"), panelHost: query("#panel"),
    onOpen: vi.fn(), uploadPointCloud: vi.fn() });
});
afterEach(() => { chat.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
async function connect(expectedStatus = "CADground AI ready") {
  EventStream.instances.at(-1)!.emit("open");
  EventStream.instances.at(-1)!.ready();
  await flush();
  expect(status()).toBe(expectedStatus);
}

it("blocks startup and stale ready until HTTP history is available", async () => {
  expect(send().disabled).toBe(true);
  httpFailure = true;
  EventStream.instances[0]!.emit("open");
  EventStream.instances[0]!.ready();
  await flush();
  expect(status()).toBe("Reconnecting…");
  expect(send().disabled).toBe(true);
  httpFailure = false;
  await vi.advanceTimersByTimeAsync(2000);
  expect(status()).toBe("CADground AI ready");
  expect(send().disabled).toBe(false);
});

it("detects an HTTP-only outage with a live stream, preserves the draft and recovers automatically", async () => {
  await connect();
  const input = query<HTMLTextAreaElement>("#codex-chat-input");
  input.value = "Keep my draft";
  httpFailure = true;
  chat.close();
  query<HTMLButtonElement>("#toggle-agent-dock").click();
  await flush();
  expect(query("#codex-chat-tasks").textContent).toContain("Failed to fetch");
  expect(status()).toBe("Reconnecting…");
  EventStream.instances[0]!.ready();
  expect(status()).toBe("Reconnecting…");
  expect(send().disabled).toBe(true);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(requests.every(request => request.method === "GET")).toBe(true);
  expect(query<HTMLButtonElement>("#scene-edit").disabled).toBe(false);
  httpFailure = false;
  await vi.advanceTimersByTimeAsync(2000);
  expect(send().disabled).toBe(false);
  expect(status()).toBe("CADground AI ready");
  expect(input.value).toBe("Keep my draft");
  expect(query("#codex-chat-tasks").textContent).not.toContain("Failed to fetch");
});

it("refreshes history and interrupted task after browser offline/online without resending work", async () => {
  savedThread = thread(true);
  await connect("CADground AI is working…");
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  const oldStream = EventStream.instances[0]!;
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  window.dispatchEvent(new Event("offline"));
  expect(oldStream.close).toHaveBeenCalled();
  oldStream.ready();
  expect(status()).toBe("Offline");
  expect(send().disabled).toBe(true);
  savedThread = thread(false);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  expect(send().disabled).toBe(true);
  await connect();
  expect(query("#codex-chat-messages").textContent).toContain("Saved result after reconnect");
  expect(query("#codex-chat-messages").textContent).toContain("Work stopped because the Free editor disconnected.");
  expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
  expect(send().disabled).toBe(false);
  expect(requests.every(request => request.method === "GET")).toBe(true);
});

it.each([401, 403, 503])("treats HTTP %s as unavailable even while events say ready", async code => {
  await connect();
  httpStatus = code;
  query<HTMLButtonElement>("#toggle-agent-dock").click();
  await flush();
  expect(status()).toBe("Reconnecting…");
  expect(send().disabled).toBe(true);
  httpStatus = 200;
  await vi.advanceTimersByTimeAsync(2000);
  expect(send().disabled).toBe(false);
});

it("does not recover until the selected task snapshot is refreshed", async () => {
  await connect();
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  let resolve!: (value: unknown) => void;
  fetchMock.mockImplementationOnce(() => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, data: [savedThread] }) }));
  fetchMock.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  EventStream.instances[0]!.emit("open");
  await flush();
  expect(send().disabled).toBe(true);
  expect(status()).toBe("Reconnecting…");
  resolve({ ok: true, status: 200, json: async () => ({ ok: true, thread: savedThread }) });
  await flush();
  expect(send().disabled).toBe(false);
});

it("does not retry after disposal", async () => {
  await connect();
  httpFailure = true;
  query<HTMLButtonElement>("#toggle-agent-dock").click();
  await flush();
  const count = requests.length;
  chat.dispose();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(requests).toHaveLength(count);
});

it("keeps a failed send as a draft and only retries reads after recovery", async () => {
  await connect();
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  const input = query<HTMLTextAreaElement>("#codex-chat-input");
  input.value = "Reconstruct this scene";
  httpFailure = true;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await flush();
  expect(input.value).toBe("Reconstruct this scene");
  expect(send().disabled).toBe(true);
  expect(status()).toBe("Reconnecting…");
  expect(requests.filter(request => request.method === "POST")).toHaveLength(1);
  httpFailure = false;
  await vi.advanceTimersByTimeAsync(2000);
  expect(send().disabled).toBe(false);
  expect(requests.filter(request => request.method === "POST")).toHaveLength(1);
});

it("does not let a successful in-flight recovery erase a newer stream failure", async () => {
  await connect();
  let resolve!: (value: unknown) => void;
  fetchMock.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  EventStream.instances[0]!.emit("open");
  EventStream.instances[0]!.emit("error");
  resolve({ ok: true, status: 200, json: async () => ({ ok: true, data: [] }) });
  await flush();
  EventStream.instances[0]!.ready();
  expect(status()).toBe("Reconnecting…");
  expect(send().disabled).toBe(true);
  await connect();
  expect(send().disabled).toBe(false);
});

it("does not turn an ordinary rejected attachment into a connection outage", async () => {
  await connect();
  httpStatus = 409;
  const access = chat as unknown as { fetchJson(path: string): Promise<unknown> };
  await expect(access.fetchJson("/project-files")).rejects.toThrow("Service unavailable");
  expect(status()).toBe("CADground AI ready");
  expect(send().disabled).toBe(false);
});

it("does not flood the selected conversation with identical retry errors", async () => {
  await connect();
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  httpFailure = true;
  query<HTMLButtonElement>("#toggle-agent-dock").click();
  await flush();
  await vi.advanceTimersByTimeAsync(6000);
  expect(query("#codex-chat-messages").querySelectorAll(".codex-chat-system.is-error")).toHaveLength(1);
  expect(send().disabled).toBe(true);
});

it.each(['ai_allowance_exhausted', 'ai_allowance_unavailable'])("preserves %s in the conversation without restarting work on reconnect", async code => {
  const saved = thread(false);
  savedThread = { ...saved, turns: [{ ...saved.turns[0], status: 'failed', interruptionReason: undefined,
    error: { message: `unexpected status 402 Payment Required: {"error":"${code}","message":"Fixture"}` } }] };
  await connect();
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  expect(query('[data-codex-allowance]').textContent).toContain('AI work paused');
  expect(query('[data-codex-allowance]').textContent).toContain('will not restart automatically');
  expect(query('#codex-chat-messages').textContent).toContain('Saved result after reconnect');
  expect(query<HTMLButtonElement>('#scene-edit').disabled).toBe(false);
  expect(query<HTMLButtonElement>('#codex-chat-stop').hidden).toBe(true);
  window.dispatchEvent(new Event('online'));
  await connect();
  await vi.advanceTimersByTimeAsync(30000);
  expect(document.querySelectorAll('[data-codex-allowance]')).toHaveLength(1);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  const input = query<HTMLTextAreaElement>('#codex-chat-input');
  input.value = 'Continue the saved work';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await flush();
  expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
});

it.each(['ai_allowance_exhausted', 'ai_allowance_unavailable'])("shows one actionable pause for streamed %s retries and after reopening", async code => {
  savedThread = thread(true);
  await connect("CADground AI is working…");
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  const stream = EventStream.instances.at(-1)!;
  const detail = `unexpected status 402: {"error":"${code}"}, url: https://provider.invalid/responses, cf-ray: private-ray, request id: private-request`;
  const emit = (method: string, params: Record<string, unknown>) => stream.emit('message', {
    kind: 'notification', method, params: { threadId: 'thread-1', turnId: 'turn-1', ...params },
  });
  for (let retry = 1; retry <= 5; retry++) {
    emit('error', { willRetry: true, error: { message: `Reconnecting... ${retry}/5`, additionalDetails: detail } });
    expect(document.querySelectorAll('[data-codex-allowance]')).toHaveLength(1);
    expect(query('#codex-chat-messages').textContent).not.toContain('Reconnecting...');
    expect(query('#codex-chat-messages').textContent).not.toContain('provider.invalid');
    expect(send().disabled).toBe(true);
  }
  emit('error', { willRetry: false, error: { message: detail } });
  const saved = thread(false);
  const failed = { ...saved.turns[0], status: 'failed', interruptionReason: undefined, error: { message: detail } };
  savedThread = { ...saved, turns: [failed] };
  emit('turn/completed', { turn: failed });
  expect(send().disabled).toBe(false);
  expect(query<HTMLButtonElement>('#codex-chat-stop').hidden).toBe(true);
  window.dispatchEvent(new Event('online'));
  await connect();
  expect(document.querySelectorAll('[data-codex-allowance]')).toHaveLength(1);
  expect(query('#codex-chat-messages').textContent).toContain('will not restart automatically');
  for (const privateText of ['private-ray', 'private-request', 'provider.invalid', 'Reconnecting...', code]) {
    expect(query('#codex-chat-messages').textContent).not.toContain(privateText);
  }
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  EventStream.instances.at(-1)!.emit('message', { kind: 'notification', method: 'error',
    params: { threadId: 'thread-1', turnId: 'another-turn', error: { message: 'Unrelated provider failure' } } });
  expect(query('#codex-chat-messages').textContent).toContain('Unrelated provider failure');
});

it("recovers an uncertain Stop response without sending Stop twice or losing the draft", async () => {
  savedThread = thread(true);
  await connect("CADground AI is working…");
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  const input = query<HTMLTextAreaElement>("#codex-chat-input");
  input.value = "Keep this draft";
  httpStatus = 503;
  query<HTMLButtonElement>("#codex-chat-stop").click();
  await flush();
  expect(status()).toBe("Reconnecting…");
  expect(send().disabled).toBe(true);
  savedThread = thread(false);
  httpStatus = 200;
  await vi.advanceTimersByTimeAsync(2000);
  expect(input.value).toBe("Keep this draft");
  expect(query("#codex-chat-messages").textContent).toContain("Saved result after reconnect");
  expect(query<HTMLButtonElement>("#codex-chat-stop").hidden).toBe(true);
  expect(send().disabled).toBe(false);
  expect(requests.filter(request => request.method === "POST").map(request => request.path)).toEqual(["/codex/threads/thread-1/interrupt"]);
});

it.each([429, 503])("keeps a rejected HTTP %s send and requires an explicit retry", async code => {
  await connect();
  query<HTMLButtonElement>("#codex-chat-tasks button").click();
  await flush();
  const input = query<HTMLTextAreaElement>("#codex-chat-input");
  input.value = "Measure this opening";
  httpStatus = code;
  send().click();
  await flush();
  expect(input.value).toBe("Measure this opening");
  expect(query("#codex-chat-messages").textContent).toContain("Service unavailable");
  await vi.advanceTimersByTimeAsync(6000);
  expect(requests.filter(request => request.method === "POST")).toHaveLength(1);
  httpStatus = 200;
  await vi.advanceTimersByTimeAsync(2000);
  expect(send().disabled).toBe(false);
  expect(requests.filter(request => request.method === "POST")).toHaveLength(1);
  fetchMock.mockImplementationOnce(async (url: string, init?: RequestInit) => {
    requests.push({ path: new URL(url).pathname, method: init?.method ?? "GET" });
    return { ok: true, status: 200, json: async () => ({ ok: true, turn: { ...thread(false).turns[0], status: "completed" } }) };
  });
  send().click();
  await flush();
  expect(requests.filter(request => request.method === "POST")).toHaveLength(2);
  expect(input.value).toBe("");
});
