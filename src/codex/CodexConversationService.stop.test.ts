import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CodexConversationService } from "./CodexConversationService";
import type { CodexStreamEvent } from "./types";

// A real file-writing child survives turn/interrupt, just like the production
// unified-exec regression. Only the thread-scoped cleanup RPC stops that child.
const SERVER = String.raw`
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const children = new Map();
const turns = new Map();
const stopping = new Set();
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const threadId = m.params?.threadId;
  if (m.method === "thread/read" || m.method === "thread/resume") {
    send({ id: m.id, result: { thread: { id: threadId, turns: turns.has(threadId) ? [turns.get(threadId)] : [] } } });
    return;
  }
  if (m.method === "turn/start") {
    const child = spawn(process.execPath, ["-e", 'const fs=require("node:fs"); const file=process.argv[1]; fs.writeFileSync(file,"saved checkpoint\\n"); const timer=setInterval(()=>fs.appendFileSync(file,"tick\\n"),50); setTimeout(()=>{clearInterval(timer);process.exit(0)},10000);', join(process.cwd(), threadId + ".txt")], { stdio: ["ignore", "ignore", "inherit"], detached: process.env.QA_DETACHED_TERMINAL === "1" });
    children.set(threadId, child);
    const turn = { id: "turn-" + threadId, status: "inProgress", items: [], error: null, startedAt: 1, completedAt: null, durationMs: null };
    turns.set(threadId, turn);
    send({ id: m.id, result: { turn } });
    return;
  }
  if (m.method === "turn/interrupt") {
    const turn = turns.get(threadId);
    turn.status = "interrupted";
    if (process.env.QA_ASYNC_COMPLETION === "1") {
      stopping.add(threadId);
      send({ id: m.id, result: {} });
      setTimeout(() => {
        stopping.delete(threadId);
        send({ method: "turn/completed", params: { threadId, turn } });
      }, 100);
      return;
    }
    send({ method: "turn/completed", params: { threadId, turn } });
    send({ id: m.id, result: {} });
    return;
  }
  if (m.method === "thread/backgroundTerminals/clean") {
    // The deployed CLI acknowledges this call while a unified-exec writer lives.
    send({ id: m.id, result: {} });
    return;
  }
  if (m.method === "thread/backgroundTerminals/list") {
    const child = children.get(threadId);
    send({ id: m.id, result: { data: child ? [{ processId: String(child.pid) }] : [], nextCursor: null } });
    return;
  }
  if (m.method === "thread/backgroundTerminals/terminate") {
    send({ method: "test/cleanup-started", params: { threadId } });
    if (process.env.QA_FAIL_CLEANUP === "1") {
      send({ id: m.id, error: { code: -32000, message: "Terminal cleanup failed" } });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    const child = children.get(threadId);
    if (m.params.processId !== String(child.pid)) throw new Error("Wrong terminal identity");
    if (process.env.QA_UNCONFIRMED_CLEANUP === "1") {
      send({ id: m.id, result: { terminated: true } });
      return;
    }
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    children.delete(threadId);
    send({ id: m.id, result: { terminated: true } });
    return;
  }
  send({ id: m.id, result: {} });
});
`;

describe("Stop command cleanup", () => {
  it.each(["Free disconnect", "Pro access loss", "Stop"])("stops the detached command itself before declaring %s complete", async mode => {
    vi.stubEnv("CADGROUND_BROWSER_MODE", mode === "Free disconnect" ? "user" : "managed");
    const root = await mkdtemp(join(tmpdir(), "cadground-disconnect-terminal-"));
    const service = new CodexConversationService({
      cwd: root, projectRoot: root, mcpRoot: root, workspaceId: "qa", sceneId: "room", sceneKey: "room",
      model: "test", reasoningEffort: "low",
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", SERVER], {
        ...options, env: { ...options.env, QA_DETACHED_TERMINAL: "1", QA_ASYNC_COMPLETION: "1" },
      }),
    });
    try {
      if (mode === "Pro access loss") await service.beginAuthorizedTask("a".repeat(64));
      await service.startTurn("first", "Start a detached terminal");
      const file = join(root, "first.txt");
      await expect.poll(() => readFile(file, "utf8")).toContain("tick");
      if (mode === "Free disconnect") await service.stopForBrowserDisconnect();
      else if (mode === "Stop") await service.interruptTurn("first", "turn-first");
      else await service.stopForAccessLoss("QA entitlement revoked");
      const stopped = await readFile(file, "utf8");
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(await readFile(file, "utf8")).toBe(stopped);
      expect(service.hasActiveTurns).toBe(false);
    } finally {
      await service.stop();
      vi.unstubAllEnvs();
      // The deliberately orphaned pre-fix fixture has a ten-second hard limit.
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops the requested conversation's real writer, preserves output, and leaves another writer running", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-stop-"));
    const events: CodexStreamEvent[] = [];
    const service = new CodexConversationService({
      cwd: root, projectRoot: root, mcpRoot: root, workspaceId: "qa", sceneId: "room", sceneKey: "room",
      model: "test", reasoningEffort: "low",
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", SERVER], options),
    });
    service.subscribe(event => events.push(event));
    try {
      await service.startTurn("first", "Start bounded writer");
      await service.startTurn("second", "Keep this writer running");
      const firstFile = join(root, "first.txt");
      const secondFile = join(root, "second.txt");
      await expect.poll(() => readFile(firstFile, "utf8")).toContain("tick");
      await expect.poll(() => readFile(secondFile, "utf8")).toContain("tick");
      const stopping = service.interruptTurn("first", "turn-first");
      await expect.poll(() => events.some(event => event.kind === "notification" && event.method === "test/cleanup-started")).toBe(true);
      await expect(service.startTurn("first", "Too early")).rejects.toThrow("still stopping");
      await stopping;
      const saved = await readFile(firstFile, "utf8");
      const other = await readFile(secondFile, "utf8");
      await expect.poll(() => readFile(secondFile, "utf8")).not.toBe(other);
      expect(await readFile(firstFile, "utf8")).toBe(saved);
      expect(saved).toContain("saved checkpoint");
      expect((await service.readThread("second")).turns[0]!.status).toBe("inProgress");
      const stoppingSecond = service.interruptTurn("second", "turn-second");
      await expect.poll(() => events.some(event => event.kind === "notification" &&
        event.method === "test/cleanup-started" && event.params.threadId === "second")).toBe(true);
      expect(service.hasActiveTurns).toBe(true);
      await stoppingSecond;
      expect(service.hasActiveTurns).toBe(false);
      await expect(service.startTurn("first", "Explicit follow-up")).resolves.toMatchObject({ status: "inProgress" });
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["QA_FAIL_CLEANUP", "Terminal cleanup failed"],
    ["QA_UNCONFIRMED_CLEANUP", "could not confirm"],
  ])("does not report a successful Stop when cleanup fails: %s", async (failureMode, message) => {
    const root = await mkdtemp(join(tmpdir(), "cadground-stop-error-"));
    const service = new CodexConversationService({
      cwd: root, projectRoot: root, mcpRoot: root, workspaceId: "qa", sceneId: "room", sceneKey: "room",
      model: "test", reasoningEffort: "low",
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", SERVER], {
        ...options, env: { ...options.env, [failureMode]: "1" },
      }),
    });
    try {
      await service.startTurn("first", "Start bounded writer");
      await expect(service.interruptTurn("first", "turn-first")).rejects.toThrow(message);
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
