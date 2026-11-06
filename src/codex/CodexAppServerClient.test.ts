import { CODEX_MODEL_CATALOG_ARGS } from "./modelCatalog";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  CodexAppServerClient,
  type CodexProcessLauncher,
} from "./CodexAppServerClient";
import type { CodexStreamEvent } from "./types";

const FAKE_APP_SERVER = String.raw`
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" } });
    return;
  }
  if (message.method === "initialized") {
    send({ method: "item/commandExecution/requestApproval", id: "approval-1", params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", command: "echo hello" } });
    return;
  }
  if (message.method === "thread/list") {
    send({ id: message.id, result: { data: [{ id: "thread-1", preview: "Hello" }], nextCursor: null } });
    return;
  }
  if (message.id === "approval-1") {
    send({ method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: "approval-1", decision: message.result.decision } });
  }
});
`;

describe("CodexAppServerClient", () => {
  it("waits for the old Pro process to exit before a concurrent history request can restart it", async () => {
    const leaders: Array<ReturnType<typeof spawn>> = [];
    const client = new CodexAppServerClient({ cwd: process.cwd(), env: { ...process.env, CADGROUND_BROWSER_MODE: "managed" },
      launch: (_command, _args, options) => {
        const child = spawn(process.execPath, ["-e", FAKE_APP_SERVER], options);
        leaders.push(child); return child;
      }, onEvent: () => {} });
    try {
      await client.beginAuthorizedTask("a".repeat(64));
      await client.request("thread/list");
      const finishing = client.stop(true);
      const history = client.request<{data:unknown[]}>("thread/list");
      const [, result] = await Promise.all([finishing, history]);
      expect(result.data).toHaveLength(1);
      expect(leaders).toHaveLength(2);
      expect(() => process.kill(leaders[1]!.pid!, 0)).not.toThrow();
      await expect(client.request("thread/list")).resolves.toMatchObject({data:expect.any(Array)});
      await expect(client.request("turn/start")).rejects.toThrow("revoked");
    } finally { await client.stop(true); }
  });

  it.each([false, true])("gives concurrent history the new Pro capability (existing process: %s)", async (existingProcess) => {
    const source = String.raw`
      const lines = require("node:readline").createInterface({ input: process.stdin });
      lines.on("line", line => {
        const message = JSON.parse(line);
        if (message.id) process.stdout.write(JSON.stringify({
          id: message.id,
          result: { taskCommandToken: process.env.CADGROUND_TASK_COMMAND_TOKEN },
        }) + "\n");
      });`;
    const leaders: Array<ReturnType<typeof spawn>> = [];
    const client = new CodexAppServerClient({
      cwd: process.cwd(),
      env: { ...process.env, CADGROUND_BROWSER_MODE: "managed", CADGROUND_TASK_COMMAND_TOKEN: undefined },
      launch: (_command, _args, options) => {
        const child = spawn(process.execPath, ["-e", source], options);
        leaders.push(child);
        return child;
      },
      onEvent: () => {},
    });
    try {
      if (existingProcess) {
        await client.beginAuthorizedTask("a".repeat(64));
        await client.request("thread/read");
      }
      const beginning = client.beginAuthorizedTask("b".repeat(64));
      // History can arrive while stop() is still waiting for the previous child to exit.
      const history = client.request<{ taskCommandToken: string }>("thread/read");
      const [, result] = await Promise.all([beginning, history]);
      expect(leaders).toHaveLength(existingProcess ? 2 : 1);
      // This is reported from the actual child process, not the mutable launch options.
      expect(result.taskCommandToken).toBe("b".repeat(64));
      await expect(client.request("turn/start")).resolves.toEqual({
        taskCommandToken: "b".repeat(64),
      });
    } finally {
      await client.stop(true);
    }
  });

  it("does not restore a task when revocation races its authorized restart", async () => {
    const client = new CodexAppServerClient({ cwd: process.cwd(), env: { ...process.env, CADGROUND_BROWSER_MODE: "managed" },
      launch: () => { throw new Error("A revoked task must not launch"); }, onEvent: () => {} });
    const stop = client.stop.bind(client);
    let finish!: () => void;
    const delayed = new Promise<void>((resolve) => { finish = resolve; });
    const stopping = vi.spyOn(client, "stop").mockImplementationOnce(async (force) => { await stop(force); await delayed; });
    const beginning = client.beginAuthorizedTask("a".repeat(64));
    const rejection = expect(beginning).rejects.toThrow("revoked while its process was restarting");
    await vi.waitFor(() => expect(stopping).toHaveBeenCalledOnce());
    await stop(true);
    finish();
    await rejection;
    await expect(client.request("turn/start")).rejects.toThrow("revoked");
    stopping.mockRestore();
  });

  it("rotates the private command capability and cannot restart after revocation", async () => {
    const launches: Array<string | undefined> = [];
    const env = { ...process.env, CADGROUND_BROWSER_MODE: "managed" };
    const client = new CodexAppServerClient({ cwd: process.cwd(), env,
      launch: (_command, _args, options) => {
        launches.push(options.env?.CADGROUND_TASK_COMMAND_TOKEN);
        return spawn(process.execPath, ["-e", FAKE_APP_SERVER], options);
      }, onEvent: () => {} });
    try {
      await client.beginAuthorizedTask("a".repeat(64));
      await client.request("thread/list");
      await client.stop(true);
      await expect(client.request("turn/start")).rejects.toThrow("revoked");
      await expect(client.request("thread/resume")).rejects.toThrow("revoked");
      await expect(client.respond("approval-1", {decision:"accept"})).rejects.toThrow("revoked");
      expect(launches).toHaveLength(1);
      await client.beginAuthorizedTask("b".repeat(64));
      await client.request("thread/list");
      expect(launches).toEqual(["a".repeat(64), "b".repeat(64)]);
      expect(env).not.toHaveProperty("CADGROUND_TASK_COMMAND_TOKEN");
    } finally { await client.stop(true); }
  });

  it.each(["leader-exit", "forced-stop"])("kills real detached descendants after %s", async (mode) => {
    if (process.platform === "win32") return;
    const source = String.raw`
      const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      const lines=require('node:readline').createInterface({input:process.stdin});
      lines.on('line',line=>{
        const m=JSON.parse(line);
        if(m.id)process.stdout.write(JSON.stringify({id:m.id,result:{pid:child.pid}})+'\n');
        if(m.method==='test/exit')setTimeout(()=>process.exit(0),20);
      });`;
    let leader!: ReturnType<typeof spawn>;
    let descendantPid: number | undefined;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new CodexAppServerClient({ cwd: process.cwd(), env: { ...process.env, CADGROUND_BROWSER_MODE: "managed" },
      launch: (_command, _args, options) => { leader = spawn(process.execPath, ["-e", source], options); return leader; },
      onEvent: () => {} });
    try {
      const result = await client.request<{pid:number}>("test/status");
      descendantPid = result.pid;
      expect(() => process.kill(descendantPid!, 0)).not.toThrow();
      if (mode === "leader-exit") {
        const exited = once(leader, "exit");
        await client.request("test/exit");
        await exited;
      }
      await client.stop(true);
      await vi.waitFor(() => {
        expect(() => process.kill(descendantPid!, 0)).toThrow();
      }, {timeout: 2000});
    } finally {
      await client.stop(true);
      if (leader.pid) {
        try { process.kill(-leader.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      errors.mockRestore();
    }
  });

  it("kills Free shell descendants on browser interruption without revoking the next request", async () => {
    if (process.platform === "win32") return;
    const source = String.raw`
      const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      const lines=require('node:readline').createInterface({input:process.stdin});
      lines.on('line',line=>{const m=JSON.parse(line);if(m.id)process.stdout.write(JSON.stringify({id:m.id,result:{pid:child.pid}})+'\n');});`;
    const descendants: number[] = [];
    const client = new CodexAppServerClient({ cwd: process.cwd(), env: { ...process.env, CADGROUND_BROWSER_MODE: "user" },
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", source], options), onEvent: () => {} });
    try {
      descendants.push((await client.request<{pid:number}>("test/status")).pid);
      await client.stopAfterBrowserDisconnect();
      await vi.waitFor(() => expect(() => process.kill(descendants[0]!, 0)).toThrow());
      descendants.push((await client.request<{pid:number}>("test/status")).pid);
      expect(descendants[1]).not.toBe(descendants[0]);
    } finally {
      await client.stop();
      for (const pid of descendants) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
  });

  it("initializes over JSONL, handles requests, and returns approvals", async () => {
    const events: CodexStreamEvent[] = [];
    let launchedArgs: string[] = [];
    const launch: CodexProcessLauncher = (_command, args, options) => {
      launchedArgs = args;
      return spawn(process.execPath, ["-e", FAKE_APP_SERVER], options);
    };
    const client = new CodexAppServerClient({
      cwd: process.cwd(),
      env: process.env,
      launch,
      command: "fake-codex",
      onEvent: (event) => events.push(event),
    });

    const threads = await client.request<{
      data: Array<{ id: string; preview: string }>;
      nextCursor: null;
    }>("thread/list", { cwd: process.cwd() });

    expect(launchedArgs).toEqual(["app-server", "--stdio", ...CODEX_MODEL_CATALOG_ARGS]);
    expect(threads.data[0]).toEqual({ id: "thread-1", preview: "Hello" });
    await vi.waitFor(() => {
      expect(
        events.some(
          (event) =>
            event.kind === "request" &&
            event.requestId === "approval-1",
        ),
      ).toBe(true);
    });

    await client.respond("approval-1", { decision: "accept" });
    await vi.waitFor(() => {
      expect(
        events.some(
          (event) =>
            event.kind === "notification" &&
            event.method === "serverRequest/resolved",
        ),
      ).toBe(true);
    });
    expect(events).toContainEqual({ kind: "status", status: "ready" });

    await client.stop();
    expect(events).toContainEqual({ kind: "status", status: "stopped" });
  });
});
