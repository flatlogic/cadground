import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserTaskJournal } from "./BrowserTaskJournal";
import { ChatSubmissions } from "./ChatSubmissions";
import { CodexConversationService } from "./CodexConversationService";
import type { CodexThread, CodexTurn, CodexTurnInput } from "./types";

const directories: string[] = [];
const services: CodexConversationService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function thread(id: string, updatedAt = 200, preview = "Measure the north opening"): CodexThread {
  return { id, preview, name: null, cwd: process.cwd(), source: "appServer", threadSource: null,
    createdAt: 100, updatedAt, status: { type: "notLoaded" }, turns: [] };
}

function turn(id: string): CodexTurn {
  return { id, status: "inProgress", items: [], error: null,
    startedAt: 200, completedAt: null, durationMs: null };
}

async function fixture(saved: CodexThread[], provider: {
  reads: Record<string, CodexThread | null>;
  listed?: CodexThread[];
  nextCursor?: string | null;
}) {
  vi.stubEnv("CADGROUND_BROWSER_MODE", "user");
  vi.stubEnv("CADGROUND_LOCAL_MODE", "0");
  const directory = mkdtempSync(join(tmpdir(), "cadground-list-recovery-"));
  directories.push(directory);
  const taskStatePath = join(directory, "tasks.json");
  const requestsPath = join(directory, "requests.jsonl");
  const submissions = new ChatSubmissions(join(directory, "submissions"));
  const journal = new BrowserTaskJournal(taskStatePath);
  const requestIds = new Map<string, string>();
  for (const header of saved) {
    const input: CodexTurnInput[] = [{ type: "text", text: header.preview, text_elements: [] }];
    const accepted = turn(header.id + "-turn");
    journal.bind(journal.begin(header.id, input, []), accepted.id);
    const requestId = randomUUID();
    requestIds.set(header.id, requestId);
    await submissions.run(requestId, null, header.preview, [], async () => header, async beforeDispatch => {
      beforeDispatch(header.id, input);
      return { thread: header, turn: accepted };
    });
  }

  const server = String.raw`
const { appendFileSync } = require("node:fs");
const fixture = JSON.parse(process.env.CADGROUND_TEST_RECOVERY_FIXTURE);
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  appendFileSync(process.env.CADGROUND_TEST_REQUESTS, JSON.stringify(request) + "\n");
  let result;
  if (request.method === "initialize" || request.method === "thread/archive") {
    result = {};
  } else if (request.method === "thread/list") {
    result = { data: fixture.listed || [], nextCursor: fixture.nextCursor || null };
  } else if (request.method === "thread/read") {
    const header = fixture.reads[request.params.threadId];
    if (header === null) {
      send({ id: request.id, error: { code: -32000, message: "no rollout found for thread id " + request.params.threadId } });
      return;
    }
    if (!header) throw new Error("Unexpected fixture thread " + request.params.threadId);
    result = { thread: header };
  } else {
    send({ id: request.id, error: { code: -32000, message: "Unexpected provider mutation: " + request.method } });
    return;
  }
  send({ id: request.id, result });
});
`;
  const createService = () => {
    const service = new CodexConversationService({ cwd: process.cwd(), mcpRoot: process.cwd(),
      workspaceId: "recovery-fixture", sceneId: "scan", sceneKey: "builtin:scan", projectRoot: directory,
      taskStatePath, model: "test-model", reasoningEffort: "medium",
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", server], {
        ...options, env: { ...options.env, CADGROUND_TEST_RECOVERY_FIXTURE: JSON.stringify(provider),
          CADGROUND_TEST_REQUESTS: requestsPath },
      }),
    });
    services.push(service);
    return service;
  };
  return { service: createService(), createService, requestIds,
    requests: () => readFileSync(requestsPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
      method: string; params?: { threadId?: string; searchTerm?: string };
    }),
  };
}

it.each(["missing rollout", "readable empty header", "readable empty in-progress turn", "readable empty interrupted turn"])(
  "lists acknowledged input after restart with a %s without dispatching work", async state => {
    const saved = thread("interrupted");
    const native = structuredClone(saved);
    native.preview = "";
    if (state === "readable empty in-progress turn") native.turns = [turn("interrupted-turn")];
    if (state === "readable empty interrupted turn") {
      native.turns = [{ ...turn("interrupted-turn"), status: "interrupted" }];
    }
    const f = await fixture([saved], { reads: { interrupted: state === "missing rollout" ? null : native } });
    for (let refresh = 0; refresh < 2; refresh++) {
      const listed = await f.service.listThreads();
      expect(listed.data.map(t => t.id)).toEqual([saved.id]);
      expect(listed.data[0]!.preview).toBe(saved.preview);
      expect(listed.data[0]!.turns).toHaveLength(1);
      expect(listed.data[0]!.turns[0]).toMatchObject({ id: "interrupted-turn", status: "interrupted", items: [
        { type: "userMessage", content: [{ type: "text", text: saved.preview }] },
      ] });
    }
    const read = await f.service.readThread(saved.id);
    expect(read.turns[0]!.items.filter(item => item.type === "userMessage")).toHaveLength(1);
    const replay = await f.service.submissions.run(f.requestIds.get(saved.id)!, null, saved.preview, [],
      id => f.service.readThread(id), async () => { throw new Error("A replay must not dispatch work"); });
    expect(replay.turn).toMatchObject({ id: "interrupted-turn", status: "interrupted" });
    expect(f.service.hasActiveTurns).toBe(false);
    expect(f.requests().every(request => ["initialize", "thread/list", "thread/read"].includes(request.method))).toBe(true);
  },
);

it("preserves the provider's nonempty preview and name when restoring input", async () => {
  const saved = thread("named-recovery");
  const native = { ...saved, preview: "Provider preview", name: "North elevation" };
  const f = await fixture([saved], { reads: { "named-recovery": native } });
  const restored = (await f.service.listThreads()).data[0]!;
  expect(restored).toMatchObject({ preview: native.preview, name: native.name });
  expect(restored.turns[0]!.items).toMatchObject([
    { type: "userMessage", content: [{ text: saved.preview }] },
  ]);
});

it("does not restore completed readable conversations omitted by the provider", async () => {
  const saved = thread("completed");
  const native = { ...saved, turns: [{ ...turn("completed-turn"), status: "completed" as const, items: [
    { type: "userMessage", id: "native-input", content: [{ type: "text", text: saved.preview }] },
    { type: "agentMessage", id: "native-answer", text: "The opening is 0.9 m wide." },
  ] }] };
  const f = await fixture([saved], { reads: { completed: native } });
  expect((await f.service.listThreads()).data).toEqual([]);
  expect((await f.service.readThread(saved.id)).turns[0]!.items).toEqual(native.turns[0]!.items);
  expect((await f.service.listThreads()).data).toEqual([]);
});

it("keeps an explicitly archived recovered conversation out of the list after another restart", async () => {
  const saved = thread("archived");
  const f = await fixture([saved], { reads: { archived: saved } });
  await f.service.archiveThread(saved.id);
  await f.service.stop();
  const restarted = f.createService();
  expect((await restarted.listThreads()).data).toEqual([]);
  expect((await restarted.readThread(saved.id)).turns[0]!.items).toHaveLength(1);
  expect((await restarted.listThreads()).data).toEqual([]);
});

it("keeps recovered listings inside the search and current page boundaries", async () => {
  const recent = thread("recent", 250);
  const named = { ...thread("named", 200, "Inspect the scan"), name: "Opening review" };
  const unrelated = thread("unrelated", 300, "Measure the roof");
  const older = thread("older", 99);
  const listed = thread("listed", 100);
  const f = await fixture([recent, named, unrelated, older], {
    reads: Object.fromEntries([recent, named, unrelated, older].map(t => [t.id, t])),
    listed: [listed], nextCursor: "next-page",
  });
  const result = await f.service.listThreads("OPENING");
  expect(result.nextCursor).toBe("next-page");
  expect(result.data.map(t => t.id)).toEqual(["recent", "named", "listed"]);
  expect(f.requests().filter(r => r.method === "thread/read").map(r => r.params!.threadId)).not.toContain("older");
  expect(f.requests().filter(r => r.method === "thread/read").map(r => r.params!.threadId)).not.toContain("unrelated");
  expect(f.requests().find(r => r.method === "thread/list")!.params!.searchTerm).toBe("OPENING");
});
