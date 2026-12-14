// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";
import type { CodexStreamEvent, CodexThread, CodexTurn } from "../codex/types";
import { hostedChatModels } from "../codex/chatProviders";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  close = vi.fn();
  addEventListener = vi.fn();
  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
}
let chat: CodexChat;
const create = () => new CodexChat({ workspaceId: "demo", launcherHost: document.querySelector("#launcher")!,
  panelHost: document.querySelector("#panel")!, onOpen: vi.fn(), uploadPointCloud: vi.fn() });
beforeEach(() => {
  vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, data: [], models: [] }) })));
  FakeEventSource.instances = [];
  window.localStorage.clear();
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
});
afterEach(() => { chat.dispose(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("hosted plan model selection", () => {
  const access = () => chat as unknown as { settingsKey(): string; loadModelOptions(): Promise<void>; selectedSettings(): unknown };

  beforeEach(() => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "");
  });

  it("shows Astra disabled with an upgrade hint on Free and uses Sol automatically", async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ ok: true,
      ...hostedChatModels({ CADGROUND_FREE_ORGANIZATION_ID: "free-org" }), data: [] }) } as Response);
    chat = create();
    chat.open();
    await access().loadModelOptions();
    const select = document.querySelector<HTMLSelectElement>("#codex-chat-model")!;
    expect([...select.options].map(option => [option.text, option.disabled])).toEqual([
      ["Automatic (recommended)", false], ["Sol 6.2", false], ["Sol 6.1", false],
      ["Astra 6.3 — Upgrade to Pro", true], ["Astra 6.2 — Upgrade to Pro", true], ["Astra 6 — Upgrade to Pro", true],
    ]);
    expect(access().selectedSettings()).toEqual({ modelMode: "auto" });
    expect(document.querySelector("#codex-chat-model-status")!.textContent).toBe("Automatic uses Sol 6.2.");
  });

  it("allows all hosted models on Pro and resets a remembered Astra selection when the plan becomes Free", async () => {
    let catalog = hostedChatModels({});
    vi.mocked(fetch).mockImplementation(async () => ({ ok: true, json: async () => ({ ok: true, ...catalog, data: [] }) } as Response));
    chat = create();
    chat.open();
    await access().loadModelOptions();
    const select = document.querySelector<HTMLSelectElement>("#codex-chat-model")!;
    expect([...select.options].map(option => [option.text, option.disabled])).toEqual([
      ["Automatic (recommended)", false], ["Astra 6.3", false], ["Astra 6.2", false], ["Astra 6", false],
      ["Sol 6.2", false], ["Sol 6.1", false],
    ]);
    expect(document.querySelector("#codex-chat-model-status")!.textContent).toBe("Automatic uses Astra 6.3.");
    for (const model of ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"]) {
      select.value = model;
      select.dispatchEvent(new Event("change"));
      await access().loadModelOptions();
      expect(access().selectedSettings()).toEqual({ model });
    }
    catalog = hostedChatModels({ CADGROUND_FREE_ORGANIZATION_ID: "free-org" });
    await access().loadModelOptions();
    expect(access().selectedSettings()).toEqual({ modelMode: "auto" });
    expect(JSON.parse(window.localStorage.getItem(access().settingsKey())!)).toEqual({ modelMode: "auto" });
    expect(select.querySelector<HTMLOptionElement>('[value="gpt-6.3-astra"]')!.disabled).toBe(true);
    expect(document.querySelector("#codex-chat-model-status")!.textContent).toContain("Switched to Automatic");
  });
});

describe("local AI provider selection", () => {
  const models = { ok: true, data: [], defaultModel: "recommended", model: "recommended", efforts: ["medium"],
    models: [{ value: "recommended", name: "Recommended model", efforts: ["medium"] }, { value: "other", name: "Another model", efforts: ["low"] }] };
  const access = () => chat as unknown as { settingsKey(): string; loadModelOptions(): Promise<void>; selectedSettings(): unknown };

  it("starts with Automatic in a real dropdown and shows the resolved default", async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => models } as Response);
    chat = create();
    chat.open();
    await vi.waitFor(() => expect(document.querySelector("#codex-chat-model-status")!.textContent).toBe("Automatic uses Recommended model."));
    const select = document.querySelector<HTMLSelectElement>("#codex-chat-model")!;
    expect(select.tagName).toBe("SELECT");
    expect(select.value).toBe("");
    expect([...select.options].map(option => option.text)).toEqual([
      "Automatic (recommended)", "Recommended model", "Another model", "Advanced: custom model…",
    ]);
    expect(access().selectedSettings()).toEqual({ modelMode: "auto" });
    expect(document.querySelector<HTMLElement>("#codex-chat-custom-model-settings")!.hidden).toBe(true);
  });

  it("replaces an unavailable remembered model and effort with Automatic", async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => models } as Response);
    chat = create();
    const key = access().settingsKey();
    window.localStorage.setItem(key, JSON.stringify({ model: "unavailable-model", effort: "ultra" }));
    chat.open();
    await vi.waitFor(() => expect(document.querySelector("#codex-chat-model-status")!.textContent).toContain("Switched to Automatic"));
    expect(access().selectedSettings()).toEqual({ modelMode: "auto" });
    expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual({ modelMode: "auto" });
    await access().loadModelOptions();
    expect(document.querySelector<HTMLSelectElement>("#codex-chat-model")!.value).toBe("");
  });

  it("remembers a supported manual choice and requires an explicit custom-model option for an unknown ID", async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => models } as Response);
    chat = create();
    chat.open();
    await access().loadModelOptions();
    const select = document.querySelector<HTMLSelectElement>("#codex-chat-model")!;
    select.value = "other";
    select.dispatchEvent(new Event("change"));
    await access().loadModelOptions();
    expect(select.value).toBe("other");
    expect(access().selectedSettings()).toEqual({ model: "other" });
    select.value = "__custom__";
    select.dispatchEvent(new Event("change"));
    const custom = document.querySelector<HTMLInputElement>("#codex-chat-custom-model")!;
    custom.value = "my-deployment";
    custom.dispatchEvent(new Event("change"));
    await access().loadModelOptions();
    expect(access().selectedSettings()).toEqual({ model: "my-deployment", modelMode: "custom" });
    expect(document.querySelector<HTMLElement>("#codex-chat-custom-model-settings")!.hidden).toBe(false);
    select.value = "";
    select.dispatchEvent(new Event("change"));
    expect(access().selectedSettings()).toEqual({ modelMode: "auto" });
  });

  it("shows a model rejection that arrives before the new-thread response and restores the draft", async () => {
    chat = create();
    const access = chat as unknown as { sendMessage(): Promise<void>; handleEvent(event: CodexStreamEvent): void; fetchJson(path: string, init?: RequestInit): Promise<unknown> };
    Object.assign(chat, { connectionUnavailable: false, streamConnected: true });
    let reply!: (value: unknown) => void;
    const response = new Promise(resolve => { reply = resolve; });
    access.fetchJson = async (_path, init) => init?.method === "POST" ? response : { ok: true, data: [] };
    document.querySelector<HTMLInputElement>("#codex-chat-model")!.value = "gpt-6-astra";
    const input = document.querySelector<HTMLTextAreaElement>("#codex-chat-input")!;
    input.value = "Inspect the scene";
    const sending = access.sendMessage();
    const turn: CodexTurn = { id: "fast-turn", status: "failed", error: { message: "Model gpt-6-astra is not configured" },
      items: [{ type: "userMessage", id: "input", content: [{ type: "text", text: "Inspect the scene" }] }], startedAt: 1, completedAt: 2, durationMs: 1 };
    access.handleEvent({ kind: "notification", method: "turn/completed", params: { threadId: "fast-thread", turn } });
    const thread: CodexThread = { id: "fast-thread", name: null, preview: "Inspect", cwd: "/fixture", source: "kimi", threadSource: null,
      createdAt: 1, updatedAt: 2, status: { type: "idle" }, turns: [] };
    reply({ ok: true, thread, turn: { ...turn, status: "inProgress", error: null } });
    await sending;
    expect(document.querySelector("#codex-chat-messages")!.textContent).toContain("Model gpt-6-astra is not configured");
    expect(input.value).toBe("Inspect the scene");
    expect(document.querySelector<HTMLButtonElement>("#codex-chat-send")!.disabled).toBe(false);
  });

  it("shows the first assistant output when it arrives before the new-chat HTTP response", async () => {
    chat = create();
    Object.assign(chat, { connectionUnavailable: false, streamConnected: true, modelOptions: models });
    const client = chat as unknown as { sendMessage(): Promise<void>; handleEvent(event: CodexStreamEvent): void;
      fetchJson(path: string, init?: RequestInit): Promise<unknown> };
    client.fetchJson = async (_path, init) => {
      if (init?.method !== "POST") return { ok: true, data: [] };
      expect(JSON.parse(init.body as string)).toMatchObject({ modelMode: "auto" });
      client.handleEvent({ kind: "notification", method: "item/completed", params: {
        threadId: "new-chat", turnId: "first-turn", item: { type: "agentMessage", id: "answer", text: "Scene inspected." },
      } });
      client.handleEvent({ kind: "notification", method: "item/completed", params: {
        threadId: "unrelated-chat", turnId: "other-turn", item: { type: "agentMessage", id: "other-answer", text: "Unrelated response" },
      } });
      return { ok: true, thread: { id: "new-chat", name: null, preview: "Inspect" },
        turn: { id: "first-turn", items: [], status: "inProgress", error: null } };
    };
    document.querySelector<HTMLTextAreaElement>("#codex-chat-input")!.value = "Inspect the scene";
    await client.sendMessage();
    expect(document.querySelector("#codex-chat-messages")!.textContent).toContain("Scene inspected.");
    expect(document.querySelector("#codex-chat-messages")!.textContent).not.toContain("Unrelated response");
  });

  it("waits for the first local chat open before contacting a harness", () => {
    chat = create();
    chat.refreshSceneBinding();
    window.dispatchEvent(new Event("online"));
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    chat.open();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(fetch).toHaveBeenCalled();
  });

  it("switches HTTP and events together, clears the old conversation, and remembers the choice", async () => {
    chat = create();
    chat.open();
    Object.assign(chat, { activeThreadId: "codex-thread", pendingRequests: new Map([["old", {}]]) });
    const select = document.querySelector<HTMLSelectElement>("#codex-chat-provider")!;
    select.value = "claude";
    select.dispatchEvent(new Event("change"));
    expect(FakeEventSource.instances[0]!.close).toHaveBeenCalled();
    expect(new URL(FakeEventSource.instances.at(-1)!.url).searchParams.get("provider")).toBe("claude");
    expect(vi.mocked(fetch).mock.calls.at(-1)![0].toString()).toContain("provider=claude");
    expect((chat as unknown as { activeThreadId?: string }).activeThreadId).toBeUndefined();
    expect(window.localStorage.getItem("cadground.local.aiProvider")).toBe("claude");
    await Promise.resolve();
    chat.dispose();
    chat = create();
    expect(document.querySelector<HTMLSelectElement>("#codex-chat-provider")!.value).toBe("claude");
  });

  it("does not switch providers while a turn is active", () => {
    chat = create();
    chat.open();
    Object.assign(chat, { activeTurnId: "turn" });
    const select = document.querySelector<HTMLSelectElement>("#codex-chat-provider")!;
    select.value = "claude";
    select.dispatchEvent(new Event("change"));
    expect(select.value).toBe("codex");
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("does not expose Claude in hosted mode", () => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "");
    window.localStorage.setItem("cadground.local.aiProvider", "claude");
    chat = create();
    expect(document.querySelector("#codex-chat-provider")).toBeNull();
    expect(new URL(FakeEventSource.instances[0]!.url).searchParams.has("provider")).toBe(false);
  });
});
