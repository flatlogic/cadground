// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";
import type { ChatQuestion } from "../codex/ChatQuestions";
import type { CodexStreamEvent, CodexThread } from "../codex/types";

const question = (id = "question-1"): ChatQuestion => ({ id, threadId: "thread-1", turnId: "turn-1",
  question: "Which units should the report use?", options: ["Metric", "Imperial", "Both"], createdAt: 1, updatedAt: 1, delivery: "pending" });
const query = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const event = (value: ChatQuestion): CodexStreamEvent => ({ kind: "notification", method: "cadground/question", params: { threadId: value.threadId, question: value } });
let chat: CodexChat;
let access: { activeThreadId?: string; activeTurnId?: string; handleEvent(event: CodexStreamEvent): void; renderThread(thread: CodexThread): void; renderRequests(): void };
let fetchJson: ReturnType<typeof vi.fn>;
const create = () => {
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
  chat = new CodexChat({ workspaceId: "fixture", launcherHost: query("#launcher"), panelHost: query("#panel"), onOpen: vi.fn(), uploadPointCloud: vi.fn() });
  access = chat as unknown as typeof access;
  Object.assign(chat, { activeThreadId: "thread-1", activeTurnId: "turn-1", connectionUnavailable: false, streamConnected: true, fetchJson });
};
beforeEach(() => {
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  sessionStorage.clear();
  fetchJson = vi.fn();
  create();
});
afterEach(() => { chat.dispose(); vi.unstubAllGlobals(); });

describe("non-blocking question cards", () => {
  it("keeps controls usable during work and delivers an explicit choice without using the disabled composer", async () => {
    fetchJson.mockResolvedValue({ ok: true, needsTurn: false, question: { ...question(), answer: "Both", delivery: "delivered", updatedAt: 2 } });
    access.handleEvent(event(question()));
    const choices = [...document.querySelectorAll<HTMLButtonElement>(".codex-chat-question-choices button")];
    expect(choices.map(button => button.getAttribute("aria-pressed"))).toEqual(["false", "false", "false"]);
    expect(choices.every(button => !button.disabled)).toBe(true);
    choices[2]!.click();
    expect(query<HTMLTextAreaElement>(".codex-chat-question textarea").value).toBe("Both");
    query<HTMLButtonElement>('.codex-chat-question button[type="submit"]').click();
    await vi.waitFor(() => expect(query(".codex-chat-question summary").textContent).toContain("Answered"));
    expect(fetchJson).toHaveBeenCalledWith("/codex/requests/question-1/respond", expect.objectContaining({ body: JSON.stringify({ result: { answer: "Both" } }) }));
    expect(access.activeTurnId).toBe("turn-1");
  });

  it("preserves a custom draft and focus through another question, reconnect replay and page refresh", () => {
    access.handleEvent(event(question()));
    const input = query<HTMLTextAreaElement>(".codex-chat-question textarea");
    input.value = "Metric, with areas in m²";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    access.handleEvent(event({ ...question("question-2"), question: "Which file format?" }));
    access.handleEvent(event(question()));
    expect(query(".codex-chat-question textarea")).toBe(input);
    expect(document.activeElement).toBe(input);
    chat.dispose();
    create();
    access.handleEvent(event(question()));
    expect(query<HTMLTextAreaElement>(".codex-chat-question textarea").value).toBe("Metric, with areas in m²");
  });

  it("does not revive an answered question from stale history or show another conversation's question", () => {
    access.handleEvent(event({ ...question(), delivery: "delivered", answer: "Metric", updatedAt: 3 }));
    access.handleEvent(event(question()));
    access.handleEvent(event({ ...question("other"), threadId: "other-thread" }));
    expect(document.querySelectorAll(".codex-chat-question")).toHaveLength(1);
    expect(query(".codex-chat-question summary").textContent).toContain("Answered");
    access.activeThreadId = "other-thread";
    access.renderRequests();
    expect(query(".codex-chat-question").dataset.questionId).toBe("other");
  });

  it("sends Skip as no answer, and starts an idle continuation through the existing task endpoint", async () => {
    Object.assign(chat, { selectedSettings: () => ({ model: "review-model", effort: "medium" }) });
    const queued = { ...question(), answer: null, delivery: "queued", updatedAt: 2 };
    fetchJson.mockResolvedValueOnce({ ok: true, question: queued, needsTurn: true })
      .mockResolvedValueOnce({ ok: true, question: { ...queued, delivery: "delivered", updatedAt: 3 } });
    access.activeTurnId = undefined;
    access.handleEvent(event(question()));
    [...document.querySelectorAll<HTMLButtonElement>(".codex-chat-question button")].find(button => button.textContent === "Skip")!.click();
    await vi.waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetchJson.mock.calls[0]![1].body).result.answer).toBeNull();
    expect(fetchJson.mock.calls[1]![0]).toBe("/codex/threads/thread-1/turns");
    expect(JSON.parse(fetchJson.mock.calls[1]![1].body)).toEqual({ questionId: "question-1", model: "review-model", effort: "medium" });
    expect(fetchJson.mock.calls[1]![1].headers["Idempotency-Key"]).toBe("question-1");
  });

  it("keeps the answer editable and shows a visible error after a rejected request", async () => {
    fetchJson.mockRejectedValue(new Error("Connection unavailable"));
    access.handleEvent(event(question()));
    const input = query<HTMLTextAreaElement>(".codex-chat-question textarea");
    input.value = "Metric";
    query<HTMLButtonElement>('.codex-chat-question button[type="submit"]').click();
    await vi.waitFor(() => expect(query('.codex-chat-question [role="alert"]').textContent).toBe("Connection unavailable"));
    expect(input.value).toBe("Metric");
    expect(query<HTMLButtonElement>('.codex-chat-question button[type="submit"]').disabled).toBe(false);
  });
});
