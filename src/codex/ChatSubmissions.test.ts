import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ChatSubmissions } from "./ChatSubmissions";
import type { CodexThread, CodexTurn, CodexTurnInput } from "./types";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("keeps acknowledged input after a restart even if the provider lost the user item, and never dispatches a replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadground-submission-"));
  dirs.push(dir);
  const input: CodexTurnInput[] = [{ type: "text", text: "inspect second opening", text_elements: [] }];
  const turn: CodexTurn = { id: "turn", items: [], status: "inProgress", error: null, startedAt: 1, completedAt: null, durationMs: null };
  const thread = { id: "thread", turns: [turn] } as CodexThread;
  const id = randomUUID();
  let journal = new ChatSubmissions(dir);
  const read = async () => journal.restore(thread);
  const send = vi.fn(async (begin: (id: string, input: CodexTurnInput[]) => void) => { begin(thread.id, input); return { thread, turn }; });
  await Promise.all([1, 2].map(() => journal.run(id, null, "inspect second opening", [], read, send)));
  journal = new ChatSubmissions(dir);
  turn.status = "interrupted";
  const replay = await journal.run(id, null, "inspect second opening", [], read, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(replay.turn).toMatchObject({ id: turn.id, status: "interrupted", items: [{ type: "userMessage", content: input }] });
  expect(journal.restore({ ...thread, turns: [] }).turns[0]).toMatchObject({ id: turn.id, status: "interrupted", items: replay.turn!.items });
  const canonical = { type: "userMessage", id: "native", content: input };
  expect(journal.restore({ ...thread, turns: [{ ...turn, items: [canonical] }] }).turns[0]!.items).toEqual([canonical]);
  await expect(journal.run(id, "another-thread", "different", [], read, send)).rejects.toThrow("different message");
  await expect(journal.run(id, null, "inspect second opening", [], read, send, { model: "another-model" })).rejects.toThrow("different message");
});

it("refuses a second dispatch when the first provider response was lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadground-submission-"));
  dirs.push(dir);
  const id = randomUUID();
  const send = vi.fn(async (begin: (id: string, input: CodexTurnInput[]) => void) => {
    begin("t", [{ type: "text", text: "hello", text_elements: [] }]); throw new Error("transport closed");
  });
  const invoke = () => new ChatSubmissions(dir).run(id, "t", "hello", [], vi.fn(), send);
  await expect(invoke()).rejects.toThrow("transport closed");
  await expect(invoke()).rejects.toThrow("could not be confirmed");
  expect(send).toHaveBeenCalledTimes(1);
});
