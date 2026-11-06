import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { BROWSER_PROTOCOL_VERSION } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { SessionHub, type ProcessLauncher } from "./SessionHub";

// Exercise the real HTTP, WebSocket and child-process boundaries without a
// provider, customer history, real command execution or billable requests.
const FAKE_APP_SERVER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const historyPath = process.env.CADGROUND_TEST_HISTORY;
const rpcPath = process.env.CADGROUND_TEST_RPC;
const history = fs.existsSync(historyPath) ? JSON.parse(fs.readFileSync(historyPath, "utf8")) : {};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const save = () => fs.writeFileSync(historyPath, JSON.stringify(history));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.method) return;
  fs.appendFileSync(rpcPath, JSON.stringify({ method: message.method, params: message.params }) + "\n");
  let result = {};
  if (message.method === "thread/start") {
    const id = "thread-" + (Object.keys(history).length + 1);
    history[id] = { id, preview: "Synthetic task", name: null, cwd: process.cwd(), source: "appServer",
      threadSource: "test", createdAt: 1, updatedAt: 1, status: { type: "idle" }, turns: [] };
    result = { thread: history[id] };
  }
  if (message.method === "thread/resume" || message.method === "thread/read") {
    result = { thread: history[message.params.threadId] };
  }
  if (message.method === "thread/list") result = { data: Object.values(history), nextCursor: null };
  if (message.method === "thread/backgroundTerminals/list") result = { data: [], nextCursor: null };
  if (message.method === "turn/start") {
    const thread = history[message.params.threadId];
    const turn = { id: "turn-" + (thread.turns.length + 1), status: "inProgress", error: null,
      startedAt: 1, completedAt: null, durationMs: null,
      items: [{ id: "user-" + thread.turns.length, type: "userMessage", content: message.params.input },
        { id: "partial-" + thread.turns.length, type: "agentMessage", text: "Saved partial work." }] };
    thread.turns.push(turn);
    thread.status = { type: "active", activeFlags: [] };
    fs.mkdirSync(path.join(process.cwd(), "outputs"), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), "outputs", "partial.step"), "ISO-10303-21;\nSynthetic saved geometry\nEND-ISO-10303-21;");
    result = { turn };
  }
  if (message.method === "turn/interrupt") {
    const thread = history[message.params.threadId];
    const turn = thread.turns.find((turn) => turn.id === message.params.turnId);
    turn.status = "interrupted";
    thread.status = { type: "idle" };
    save();
    send({ method: "turn/completed", params: { threadId: thread.id, turn } });
  }
  save();
  if (message.id !== undefined) send({ id: message.id, result });
});
`;

type NativeCall = { method: string; params?: { threadId?: string; turnId?: string } };
type Thread = { id: string; turns: Array<{ id: string; status: string; items: unknown[]; [key: string]: unknown }> };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function close(browser: WebSocket): Promise<void> {
  if (browser.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    browser.once("close", () => resolve());
    browser.close();
  });
}

describe("Free editor disconnect", () => {
  let hub: SessionHub | undefined;
  let root: string | undefined;
  const browsers: WebSocket[] = [];

  afterEach(async () => {
    for (const browser of browsers.splice(0)) browser.terminate();
    await hub?.stop();
    hub = undefined;
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  async function createHub(): Promise<SessionHub> {
    root ??= await realpath(await mkdtemp(join(tmpdir(), "cadground-free-disconnect-")));
    const launch: ProcessLauncher = (_command, _args, options) => spawn(process.execPath, ["-e", FAKE_APP_SERVER], {
      ...options, env: { ...options.env, CADGROUND_TEST_HISTORY: join(root!, "native-history.json"), CADGROUND_TEST_RPC: join(root!, "native-rpc.jsonl") },
    });
    const result = new SessionHub("127.0.0.1", 0, join(root, "clouds"), launch,
      join(root, "conversions"), join(root, "poisson"), join(root, "geometry"),
      undefined, "free-disconnect-test", join(root, "workspace"));
    await result.start();
    hub = result;
    return result;
  }

  async function connect(scene = "demo", autoPong = true): Promise<WebSocket> {
    const browser = new WebSocket(`${hub!.origin.replace("http", "ws")}/ws`, { autoPong });
    browsers.push(browser);
    await new Promise<void>((resolve, reject) => { browser.once("open", resolve); browser.once("error", reject); });
    const bootstrapped = new Promise<void>((resolve) => {
      browser.on("message", (data) => { if (JSON.parse(data.toString()).kind === "session.bootstrap") resolve(); });
    });
    browser.send(JSON.stringify({ kind: "hello", pageId: `test-${browsers.length}`, sceneId: scene,
      protocolVersion: BROWSER_PROTOCOL_VERSION, document: { source: { kind: "builtin", id: scene },
        scene: { ...new CadgroundEngine().snapshot(), coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
          pointCloud: { name: scene, pointCount: 1, centroid: [0, 0, 0], volume: { kind: "aabb", min: [-1, -1, -1], max: [1, 1, 1] } } } } }));
    await bootstrapped;
    return browser;
  }

  async function start(scene = "demo"): Promise<Thread> {
    const response = await fetch(`${hub!.origin}/codex/threads?scene=${scene}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "Create synthetic output" }),
    });
    expect(response.status).toBe(201);
    const result = await response.json() as { thread: Thread; turn: Thread["turns"][number] };
    return { ...result.thread, turns: [result.turn] };
  }

  async function nativeCalls(): Promise<NativeCall[]> {
    return (await readFile(join(root!, "native-rpc.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as NativeCall);
  }

  async function readThread(id: string, scene = "demo"): Promise<Thread> {
    const response = await fetch(`${hub!.origin}/codex/threads/${id}?scene=${scene}`);
    expect(response.status).toBe(200);
    return (await response.json() as { thread: Thread }).thread;
  }

  it("interrupts the active turn after the last scene tab closes and preserves saved work and history", async () => {
    await createHub();
    const browser = await connect();
    const thread = await start();
    await close(browser);
    await wait(4_500);
    expect((await nativeCalls()).filter((call) => call.method === "turn/interrupt")).toHaveLength(0);
    await expect.poll(async () => (await nativeCalls()).filter((call) => call.method === "turn/interrupt"), { timeout: 3_000 }).toHaveLength(1);
    const restored = await readThread(thread.id);
    expect(restored.turns[0]!.status).toBe("interrupted");
    expect(restored.turns[0]!.interruptionReason).toContain("editor disconnected");
    expect(restored.turns[0]!.items).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Saved partial work." })]));
    const output = join(root!, "workspace/project/outputs/partial.step");
    expect(await readFile(output, "utf8")).toContain("Synthetic saved geometry");

    await hub!.stop();
    await createHub();
    await connect();
    const afterRestart = await readThread(thread.id);
    expect(afterRestart.turns[0]!.status).toBe("interrupted");
    expect(afterRestart.turns[0]!.interruptionReason).toContain("editor disconnected");
    expect(await readFile(output, "utf8")).toContain("Synthetic saved geometry");
    expect((await nativeCalls()).filter((call) => call.method === "turn/start")).toHaveLength(1);
  }, 12_000);

  it("rejects a new message with no connected scene tab before starting the native agent", async () => {
    await createHub();
    const browser = await connect();
    await close(browser);
    const response = await fetch(`${hub!.origin}/codex/threads?scene=demo`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "Do not run without the editor" }),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    await expect(access(join(root!, "native-rpc.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
    await connect();
    expect((await start()).turns[0]!.status).toBe("inProgress");
  });

  it("keeps the turn running when another tab for the same scene remains open", async () => {
    await createHub();
    const first = await connect();
    await connect();
    const thread = await start();
    await close(first);
    await wait(5_500);
    expect((await nativeCalls()).filter((call) => call.method === "turn/interrupt")).toHaveLength(0);
    expect((await readThread(thread.id)).turns[0]!.status).toBe("inProgress");
  }, 12_000);

  it("cancels the pending interruption when the scene reconnects within the grace period", async () => {
    await createHub();
    const browser = await connect();
    const thread = await start();
    await close(browser);
    await wait(250);
    await connect();
    await wait(5_300);
    expect((await nativeCalls()).filter((call) => call.method === "turn/interrupt")).toHaveLength(0);
    expect((await readThread(thread.id)).turns[0]!.status).toBe("inProgress");
  }, 12_000);

  it("does not count a different scene tab as presence for the original scene", async () => {
    await createHub();
    const first = await connect();
    const thread = await start();
    await connect("other-scene");
    await close(first);
    await expect.poll(async () => (await nativeCalls()).filter((call) => call.method === "turn/interrupt"), { timeout: 6_500 }).toHaveLength(1);
    expect((await readThread(thread.id)).turns[0]!.status).toBe("interrupted");
  }, 12_000);

  it("allows a fresh message after returning without replaying the interrupted message", async () => {
    await createHub();
    const browser = await connect();
    const thread = await start();
    await close(browser);
    await expect.poll(async () => (await nativeCalls()).some((call) => call.method === "turn/interrupt"), { timeout: 6_500 }).toBe(true);
    await connect();
    const response = await fetch(`${hub!.origin}/codex/threads/${thread.id}/turns?scene=demo`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "Continue from saved output" }),
    });
    expect(response.status).toBe(202);
    const restored = await readThread(thread.id);
    expect(restored.turns.map((turn) => turn.status)).toEqual(["interrupted", "inProgress"]);
    expect((await nativeCalls()).filter((call) => call.method === "turn/start")).toHaveLength(2);
  }, 12_000);
  it("detects a silent socket with no pong and then applies the reconnect grace period", async () => {
    // Only accelerate the heartbeat. Child-process/HTTP/WS I/O and the actual
    // five-second disconnect grace remain real, avoiding simulated transports.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await createHub();
      const browser = await connect("demo", false);
      const thread = await start();
      const pingReceived = new Promise<void>((resolve) => browser.once("ping", () => resolve()));
      await vi.advanceTimersByTimeAsync(10_000);
      await pingReceived;
      expect(browser.readyState).toBe(WebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect.poll(() => browser.readyState, { timeout: 1_000 }).toBe(WebSocket.CLOSED);
      await expect.poll(async () => (await nativeCalls()).some((call) => call.method === "turn/interrupt"), { timeout: 6_500 }).toBe(true);
      expect((await readThread(thread.id)).turns[0]!.status).toBe("interrupted");
    } finally {
      await hub?.stop();
      hub = undefined;
      vi.useRealTimers();
    }
  }, 12_000);

});
