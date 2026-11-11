// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";
import type { CodexThread, CodexTurn } from "../codex/types";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, () => void>();
  close = vi.fn();
  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
  addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
  open() { this.listeners.get("open")!(); }
}

const conversation = (id: string, status: CodexTurn["status"] = "completed"): CodexThread => ({
  id, name: id, preview: "", cwd: "/fixture", source: null, threadSource: null,
  createdAt: 1_700_000_000, updatedAt: 1_700_000_010,
  status: { type: status === "inProgress" ? "active" : "idle" },
  turns: [{ id: `${id}-turn`, status, error: null, startedAt: null, completedAt: null, durationMs: null,
    items: [{ id: `${id}-answer`, type: "agentMessage", text: `Saved answer for ${id}` }] }],
});
const query = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const response = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
};
let chat: CodexChat;
let threads: CodexThread[];
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
const create = () => {
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
  chat = new CodexChat({ workspaceId: "project-a", launcherHost: query("#launcher"),
    panelHost: query("#panel"), onOpen: vi.fn(), uploadPointCloud: vi.fn() });
};
const open = () => query<HTMLButtonElement>("#toggle-agent-dock").click();
const settled = () => vi.waitFor(() => expect(query("#codex-chat-tasks").hasAttribute("aria-busy")).toBe(false));

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  threads = [conversation("recent"), conversation("older")];
  fetchMock = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/codex/threads")) return response({ ok: true, data: threads, nextCursor: null });
    const thread = threads.find(thread => path.endsWith(`/codex/threads/${thread.id}`));
    if (!thread) throw new Error(`Unexpected request: ${path}`);
    return response({ ok: true, thread });
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname.endsWith("/codex/models")) {
      return response({ ok: true, defaultModel: "gpt-6-astra",
        models: [{ value: "gpt-6-astra", name: "Astra 6" }], efforts: [] });
    }
    return fetchMock(input, init);
  });
  create();
});

afterEach(() => { chat.dispose(); vi.unstubAllGlobals(); });

describe("restoring the recent conversation after refresh", () => {
  it.each(["completed", "inProgress", "interrupted"] as const)(
    "opens saved %s history after refresh using only read requests", async status => {
      threads[0] = conversation("recent", status);
      for (let reload = 0; reload < 2; reload++) {
        open();
        await settled();
        expect(query("#codex-chat-title").textContent).toBe("recent");
        expect(query("#codex-chat-messages").textContent).toContain("Saved answer for recent");
        expect(query("#codex-chat-progress").hidden).toBe(status !== "inProgress");
        expect(query('[data-codex-thread="recent"]').classList.contains("is-active")).toBe(true);
        chat.dispose();
        create();
      }
      expect(fetchMock).toHaveBeenCalledTimes(4);
      for (const [input, init] of fetchMock.mock.calls) {
        expect(init?.method ?? "GET").toBe("GET");
        expect(new URL(String(input)).searchParams.get("workspace")).toBe("project-a");
      }
    },
  );

  it("restores history when the event stream opens before the panel", async () => {
    FakeEventSource.instances[0]!.open();
    await settled();
    expect(query("#codex-chat-title").textContent).toBe("recent");
    open();
    await settled();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/threads/recent"))).toHaveLength(1);
  });

  it("keeps an explicitly chosen new conversation when a startup list arrives late", async () => {
    const list = deferred();
    fetchMock.mockImplementationOnce(() => list.promise);
    open();
    query<HTMLButtonElement>("#codex-chat-new").click();
    list.resolve(response({ ok: true, data: threads }));
    await settled();
    expect(query("#codex-chat-title").textContent).toBe("New conversation");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    query<HTMLButtonElement>("#codex-chat-refresh").click();
    await settled();
    expect(query("#codex-chat-title").textContent).toBe("New conversation");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a draft typed while the startup list is loading", async () => {
    const list = deferred();
    fetchMock.mockImplementationOnce(() => list.promise);
    open();
    query<HTMLTextAreaElement>("#codex-chat-input").value = "Measure a different room";
    list.resolve(response({ ok: true, data: threads }));
    await settled();
    expect(query("#codex-chat-title").textContent).toBe("New conversation");
    expect(query<HTMLTextAreaElement>("#codex-chat-input").value).toBe("Measure a different room");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not switch away from a conversation the user selected", async () => {
    open();
    await settled();
    query<HTMLButtonElement>('[data-codex-thread="older"]').click();
    await vi.waitFor(() => expect(query("#codex-chat-title").textContent).toBe("older"));
    query<HTMLButtonElement>("#codex-chat-refresh").click();
    await settled();
    expect(query("#codex-chat-title").textContent).toBe("older");
    expect(query("#codex-chat-messages").textContent).toContain("Saved answer for older");
  });

  it("retries restoration after the initial list request fails", async () => {
    fetchMock.mockImplementationOnce(async () => response({ ok: false, error: "Temporarily unavailable" }, 503));
    open();
    await settled();
    expect(query("#codex-chat-tasks").textContent).toContain("Temporarily unavailable");
    query<HTMLButtonElement>("#codex-chat-refresh").click();
    await settled();
    expect(query("#codex-chat-title").textContent).toBe("recent");
    expect(query("#codex-chat-messages").textContent).toContain("Saved answer for recent");
  });

  it("leaves a new conversation available for a project with no history", async () => {
    threads = [];
    open();
    await settled();
    expect(query("#codex-chat-title").textContent).toBe("New conversation");
    expect(query("#codex-chat-tasks").textContent).toBe("No conversations yet.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
