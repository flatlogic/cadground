import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hostedChatModels } from "../src/codex/chatProviders";
import { CODEX_MODEL_CATALOG_ARGS } from "../src/codex/modelCatalog";

// Uses a disposable Codex home and a loopback-only provider with a dummy key.
// Interrupts before any response is needed; no real AI requests or user files.
const probe = async (model: string) => {
  const home = await mkdtemp(join(tmpdir(), "cadground-model-metadata-"));
  const cli = process.env.CADGROUND_METADATA_CODEX_COMMAND;
  const received = Promise.withResolvers<string>();
  const provider = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    received.resolve(JSON.parse(body).model);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("Missing local model probe address");
  const child = spawn(cli || process.execPath, [
    ...(cli ? [] : [fileURLToPath(new URL("../node_modules/@openai/codex/bin/codex.js", import.meta.url))]),
    "app-server", "--stdio",
    "--config", 'model_provider="metadata-test"',
    "--config", `model_providers.metadata-test={name="Local metadata test",base_url="http://127.0.0.1:${address.port}/v1",wire_api="responses",env_key="CADGROUND_METADATA_TEST_KEY"}`,
    ...CODEX_MODEL_CATALOG_ARGS,
  ], { cwd: home, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home,
    CADGROUND_METADATA_TEST_KEY: "dummy-not-a-real-key" }, stdio: ["pipe", "pipe", "pipe"] });
  const notifications: Array<{ method: string; params?: { message?: string } }> = [];
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    } else notifications.push(message);
  });
  const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const failPending = (error: Error) => { for (const request of pending.values()) request.reject(error); pending.clear(); };
  child.once("error", failPending);
  child.once("exit", () => failPending(new Error(`Codex exited: ${stderr}`)));
  const timer = setTimeout(() => { child.kill("SIGKILL"); failPending(new Error("Codex metadata probe timed out")); }, 15000);
  try {
    await request("initialize", { clientInfo: { name: "cadground-model-metadata-test", version: "1" } });
    child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
    const thread = await request("thread/start", { model, cwd: home,
      approvalPolicy: "never", sandbox: "read-only", ephemeral: true });
    if (thread.model !== model) throw new Error("Selected model changed");
    const turn = await request("turn/start", { threadId: thread.thread.id,
      input: [{ type: "text", text: "Metadata probe only" }] });
    const sentModel = await Promise.race([received.promise, exited]);
    if (sentModel !== model) throw new Error(`Expected ${model} at /v1/responses, received ${sentModel}: ${stderr}`);
    await request("turn/interrupt", { threadId: thread.thread.id, turnId: turn.turn.id });
    return notifications.filter((event) => event.method === "warning" &&
      event.params?.message?.includes("fallback metadata")).map((event) => event.params!.message!);
  } finally {
    clearTimeout(timer);
    provider.close();
    provider.closeAllConnections();
    lines.close();
    child.kill("SIGKILL");
    await exited;
    await rm(home, { recursive: true, force: true });
  }
};

for (const { value: model } of hostedChatModels({}).models) {
  const warnings = await probe(model);
  if (warnings.length) throw new Error(JSON.stringify({ model, warnings }));
  console.log(`PASS: ${model} selected without fallback metadata.`);
}
