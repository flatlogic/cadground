// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";
import type { CodexStreamEvent, CodexThread, CodexThreadItem, CodexTurn } from "../codex/types";

const start = Date.UTC(2026, 11, 15, 13, 31);
const finish = Date.UTC(2026, 11, 15, 16, 16);
const iso = (time: number) => new Date(time).toISOString();
const query = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const timeOf = (id: string) => document.querySelector<HTMLTimeElement>(`[data-codex-item-id="${id}"] time`)?.dateTime;
const history = (items: CodexThreadItem[], status: CodexTurn["status"] = "completed"): CodexThread => ({
  id: "thread-1", name: "Tower", preview: "", cwd: "/fixture", source: null, threadSource: null,
  createdAt: start / 1000, updatedAt: finish / 1000, status: { type: "idle" },
  turns: [{ id: "turn-1", items, status, error: null, startedAt: start / 1000, completedAt: finish / 1000, durationMs: finish - start }],
});

let chat: CodexChat;
let access: { renderThread(thread: CodexThread): void; handleEvent(event: CodexStreamEvent): void };
const create = () => {
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
  chat = new CodexChat({ workspaceId: "fixture", launcherHost: query("#launcher"), panelHost: query("#panel"), onOpen: vi.fn(), uploadPointCloud: vi.fn() });
  Object.assign(chat, { activeThreadId: "thread-1", connectionUnavailable: false, streamConnected: true });
  access = chat as unknown as typeof access;
};
beforeEach(() => {
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  create();
});
afterEach(() => { chat.dispose(); vi.unstubAllGlobals(); });

describe("chat message timestamps", () => {
  it("restores each reply and a mid-turn user answer at its own time after reopening", () => {
    const items: CodexThreadItem[] = [
      { type: "userMessage", id: "request", content: [{ type: "text", text: "Reconstruct the tower" }], completedAtMs: start + 420 },
      { type: "agentMessage", id: "inspect", text: "I can see the mast.", startedAtMs: null, completedAtMs: start + 106_917 },
      { type: "userMessage", id: "answer", content: [{ type: "text", text: "Design intent" }], completedAtMs: start + 119_827 },
      { type: "agentMessage", id: "acknowledge", text: "I will use design intent.", completedAtMs: start + 130_516 },
      { type: "agentMessage", id: "measure", text: "The mast is measured.", completedAtMs: start + 288_695 },
    ];
    for (let reload = 0; reload < 2; reload++) {
      access.renderThread(history(items, "interrupted"));
      for (const item of items) expect(timeOf(item.id!)).toBe(iso(item.completedAtMs!));
      expect([...document.querySelectorAll<HTMLTimeElement>(".codex-chat-message time")].every(time => time.dateTime !== iso(finish))).toBe(true);
      if (reload === 0) {
        chat.dispose();
        create();
      }
    }
  });

  it("uses an item's start time when supplied and does not replace it with its completion", () => {
    access.renderThread(history([{ type: "agentMessage", id: "reply", text: "Measured.", startedAtMs: start + 1000, completedAtMs: start + 5000 }]));
    expect(timeOf("reply")).toBe(iso(start + 1000));
  });

  it("keeps a streamed time through updates and history refresh when history has no item time", () => {
    const item = { type: "agentMessage", id: "reply", text: "Measured." };
    access.renderThread(history([], "inProgress"));
    access.handleEvent({ kind: "notification", method: "item/started", emittedAtMs: start + 1000,
      params: { threadId: "thread-1", turnId: "turn-1", item } });
    access.handleEvent({ kind: "notification", method: "item/completed", emittedAtMs: start + 30_000,
      params: { threadId: "thread-1", turnId: "turn-1", item } });
    access.renderThread(history([item]));
    access.renderThread(history([item]));
    expect(timeOf("reply")).toBe(iso(start + 1000));
    access.renderThread(history([{ ...item, startedAtMs: start + 900 }]));
    expect(timeOf("reply")).toBe(iso(start + 900));
  });

  it("prefers the item timestamp when an event arrives later", () => {
    access.renderThread(history([], "inProgress"));
    access.handleEvent({ kind: "notification", method: "item/completed", emittedAtMs: finish,
      params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", id: "reply", text: "Measured.", completedAtMs: start + 2000 } } });
    expect(timeOf("reply")).toBe(iso(start + 2000));
  });

  it("does not assign a turn's time to undated replies or later user inputs", () => {
    access.renderThread(history([
      { type: "userMessage", id: "request", content: [{ type: "text", text: "Inspect" }] },
      { type: "agentMessage", id: "reply", text: "Inspecting.", startedAtMs: null, completedAtMs: null },
      { type: "userMessage", id: "answer", content: [{ type: "text", text: "Metric" }] },
      { type: "agentMessage", id: "last", text: "Measured." },
    ]));
    expect(timeOf("request")).toBe(iso(start));
    for (const id of ["reply", "answer", "last"]) expect(timeOf(id)).toBeUndefined();
  });
});
