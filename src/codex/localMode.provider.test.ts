import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { CodexAppServerClient } from "./CodexAppServerClient";
import { localEnvironment } from "./localMode";
import type { CodexStreamEvent } from "./types";

it("sends a real Codex turn using the native provider's environment credentials and headers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cadground-provider-environment-"));
  const requests: Array<{ url: string | undefined; headers: IncomingHttpHeaders }> = [];
  const answer = {
    id: "message-test", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "Provider environment received." }],
  };
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    request.resume();
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [
      { type: "response.output_item.done", output_index: 0, item: answer },
      { type: "response.completed", response: {
        id: "response-test", status: "completed", output: [answer],
        usage: { input_tokens: 1, output_tokens: 4, total_tokens: 5 },
      } },
    ]) {
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The test provider did not get a TCP port.");
  }
  const events: CodexStreamEvent[] = [];
  const client = new CodexAppServerClient({
    cwd: directory,
    env: localEnvironment({
      ...process.env, CODEX_HOME: directory,
      PROJECT_UUID: "test-project", TEST_PROVIDER_API_KEY: "test-provider-key",
    }),
    sceneTools: false,
    launch: spawn,
    onEvent: (event) => events.push(event),
  });
  try {
    await writeFile(join(directory, "config.toml"), `
model = "gpt-6.1-sol"
model_provider = "local-test"
model_catalog_json = ${JSON.stringify(resolve("src/codex/models.json"))}
[model_providers.local-test]
name = "Local test provider"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
env_key = "PROJECT_UUID"
env_http_headers = { "X-Provider-Key" = "TEST_PROVIDER_API_KEY" }
`);
    const { thread } = await client.request<{ thread: { id: string } }>("thread/start", {
      cwd: directory, approvalPolicy: "never", sandbox: "read-only", ephemeral: true,
    });
    await client.request("turn/start", {
      threadId: thread.id, input: [{ type: "text", text: "Check the provider connection." }],
    });
    const completed = () => events.find((event) => event.kind === "notification" && event.method === "turn/completed");
    await vi.waitFor(() => expect(completed()).toBeDefined(), { timeout: 15_000 });
    expect(completed()).toMatchObject({ params: { turn: { status: "completed", error: null } } });
    expect(requests).toContainEqual({
      url: "/v1/responses",
      headers: expect.objectContaining({ authorization: "Bearer test-project", "x-provider-key": "test-provider-key" }),
    });
    expect(events).toContainEqual(expect.objectContaining({
      method: "item/completed",
      params: expect.objectContaining({ item: expect.objectContaining({ type: "agentMessage", text: "Provider environment received." }) }),
    }));
  } finally {
    await client.stop(true);
    server.closeAllConnections();
    await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done()));
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
