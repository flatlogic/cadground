import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserTaskJournal, BROWSER_DISCONNECT_REASON } from "./BrowserTaskJournal";
import type { CodexThread, CodexTurn } from "./types";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function thread(turns: Partial<CodexTurn>[]): CodexThread {
  return { id: "owned", status: { type: "active" }, turns: turns.map((turn) => ({ items: [], status: "inProgress", error: null,
    startedAt: Date.now(), completedAt: null, durationMs: null, ...turn })) } as CodexThread;
}

describe("BrowserTaskJournal", () => {
  it("recovers only an exact owned input inside its request window, preserving baseline and later writer turns", () => {
    const journal = new BrowserTaskJournal();
    journal.begin("owned", [{ type: "text", text: "hello", text_elements: [] }], ["old"]);
    journal.interrupt(BROWSER_DISCONNECT_REASON);
    const result = journal.overlay(thread([
      { id: "old", items: [{ type: "userMessage", content: [{ type: "text", text: "hello" }] }] },
      { id: "different", items: [{ type: "userMessage", content: [{ type: "text", text: "other" }] }] },
      { id: "later", startedAt: Date.now() + 60_000, items: [{ type: "userMessage", content: [{ type: "text", text: "hello" }] }] },
      { id: "mine", items: [{ type: "userMessage", content: [{ type: "text", text: "hello" }] }] },
    ]));
    expect(result.turns.map((turn) => turn.status)).toEqual(["inProgress", "inProgress", "inProgress", "interrupted"]);
    expect(result.status.type).toBe("active");
  });

  it("does not resurrect Running after an owned interrupted turn, while preserving unknown active writers", () => {
    const journal = new BrowserTaskJournal();
    const intent = journal.begin("owned", [{ type: "text", text: "hello", text_elements: [] }], []);
    journal.bind(intent, "mine"); journal.interrupt(BROWSER_DISCONNECT_REASON);
    expect(journal.overlay(thread([{ id: "mine" }])).status.type).toBe("idle");
    expect(journal.overlay(thread([{ id: "mine" }, { id: "foreign" }])).status.type).toBe("active");
    expect(journal.hasInterrupted("owned")).toBe(true);
  });

  it("forgets completed ownership so a later writer cannot inherit an interruption", () => {
    const journal = new BrowserTaskJournal();
    const intent = journal.begin("owned", [{ type: "text", text: "hello", text_elements: [] }], []);
    journal.bind(intent, "mine"); journal.complete("owned", { id: "mine", status: "completed" } as CodexTurn);
    journal.interrupt(BROWSER_DISCONNECT_REASON);
    expect(journal.overlay(thread([{ id: "mine" }])).turns[0]!.status).toBe("inProgress");
  });

  it("never assigns an old unresolved interruption to an identical fresh submission", () => {
    const journal = new BrowserTaskJournal();
    const input = [{ type: "text" as const, text: "hello", text_elements: [] as [] }];
    journal.begin("owned", input, []); journal.interrupt(BROWSER_DISCONNECT_REASON);
    journal.begin("owned", input, []);
    const result = journal.overlay(thread([{ id: "new", items: [{ type: "userMessage", content: input }] }]));
    expect(result.turns[0]!.status).toBe("inProgress");
  });

  it("persists a bounded original disconnect time across later restarts", () => {
    const root = mkdtempSync(join(tmpdir(), "cadground-task-journal-")); roots.push(root);
    const path = join(root, "journal.json");
    const journal = new BrowserTaskJournal(path);
    const intent = journal.begin("owned", [{ type: "text", text: "hello", text_elements: [] }], []);
    journal.bind(intent, "mine"); journal.interrupt(BROWSER_DISCONNECT_REASON);
    const saved = readFileSync(path, "utf8");
    const reopened = new BrowserTaskJournal(path);
    expect(readFileSync(path, "utf8")).toBe(saved);
    expect(reopened.overlay(thread([{ id: "mine" }])).turns[0]).toMatchObject({ status: "interrupted", interruptionReason: BROWSER_DISCONNECT_REASON });
  });
});
