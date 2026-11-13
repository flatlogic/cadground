import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CodexAppServerClient } from "./CodexAppServerClient";
import { codexInvocation, localEnvironment } from "./localMode";
import { runtimeUploadPolicy } from "../uploadPolicy";

afterEach(() => vi.unstubAllEnvs());

describe("local harness mode", () => {
  it("keeps packaged application data and optional tools outside the installation", () => {
    const directory = resolve("package data");
    expect(localEnvironment({ CADGROUND_DATA_DIR: directory, CADGROUND_LOCAL_RECONSTRUCTION_PYTHON: "custom-python" })).toMatchObject({
      CADGROUND_DATA_DIR: directory,
      CADGROUND_WORKSPACE_ROOT: resolve(directory, "projects"),
      CADGROUND_LOCAL_CHAT_CONFIG: resolve(directory, "chat.json"),
      CADGROUND_DEMO_LIBRARY_ROOT: resolve(directory, "datasets"),
      CADGROUND_RECONSTRUCTION_PYTHON: "custom-python",
    });
  });
  it("passes explicitly configured local examples to the server", () => {
    expect(localEnvironment({
      CADGROUND_LOCAL_DEMO_CATALOG: "/examples/catalog.json",
      CADGROUND_LOCAL_ASSET_ROOT: "/examples",
      CADGROUND_LOCAL_DEMO_LIBRARY_ROOT: "/datasets",
    })).toMatchObject({
      CADGROUND_DEMO_CATALOG: "/examples/catalog.json",
      CADGROUND_ASSET_ROOT: "/examples",
      CADGROUND_DEMO_LIBRARY_ROOT: "/datasets",
    });
  });

  it("preserves native provider settings while resetting CADground cloud settings and desktop internals", () => {
    const env = localEnvironment({ Path: "test-path", SystemRoot: "C:/Windows", SystemDrive: "C:", ProgramData: "C:/ProgramData", CODEX_HOME: "C:/Codex home",
      OPENAI_API_KEY: "api-key", OPENAI_BASE_URL: "https://proxy.invalid", PROJECT_UUID: "cloud-project",
      CADGROUND_FREE_ORGANIZATION_ID: "org", CADGROUND_CONVERTER_URL: "https://converter.invalid",
      CADGROUND_TASK_GATEWAY_ORIGIN: "https://gateway.invalid", CADGROUND_BROWSER_MODE: "managed",
      CODEX_THREAD_ID: "desktop-thread", CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "desktop", CADGROUND_CODEX_COMMAND: "hosted-codex", HTTP_PROXY: "http://proxy.invalid",
      CADGROUND_LOCAL_UI_PORT: "5273", CADGROUND_LOCAL_HUB_PORT: "5274" });
    expect(env).toMatchObject({ Path: "test-path", SystemRoot: "C:/Windows", SystemDrive: "C:", ProgramData: "C:/ProgramData", CODEX_HOME: "C:/Codex home",
      CADGROUND_BROWSER_MODE: "user", CADGROUND_UI_PORT: "5273", CADGROUND_HUB_PORT: "5274",
      OPENAI_API_KEY: "api-key", OPENAI_BASE_URL: "https://proxy.invalid", PROJECT_UUID: "cloud-project", HTTP_PROXY: "http://proxy.invalid" });
    for (const key of ["CADGROUND_FREE_ORGANIZATION_ID", "CADGROUND_CONVERTER_URL", "CADGROUND_TASK_GATEWAY_ORIGIN",
      "CODEX_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CADGROUND_CODEX_COMMAND"]) {
      expect(env).not.toHaveProperty(key);
    }
    expect(Object.values(env)).not.toContain(undefined);
    expect(runtimeUploadPolicy(env)).toMatchObject({ tier: "local", remoteConversion: false });
  });

  it.each([null, { type: "apiKey" }])("does not impose a subscription preflight on native configuration: %j", async (account) => {
    const events: string[] = [];
    const client = new CodexAppServerClient({ cwd: process.cwd(), env: localEnvironment(process.env),
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", `
        require('node:readline').createInterface({input:process.stdin}).on('line', line => {
          const message=JSON.parse(line);
          if(message.id) process.stdout.write(JSON.stringify({id:message.id,result:{account:${JSON.stringify(account)}}})+'\\n');
        });`], options),
      onEvent: (event) => { if (event.kind === "status") events.push(event.status); },
    });
    try {
      await expect(client.request("thread/list")).resolves.toEqual({ account });
      expect(events).toContain("ready");
    } finally { await client.stop(); }
  });

  it("starts the configured MCP using Node, including Windows paths, without a shell or cloud", async () => {
    const env = localEnvironment(process.env);
    const invocation = codexInvocation(["app-server", "--stdio"], env);
    expect(invocation.args.join(" ")).not.toMatch(/forced_login_method|model_provider|chatgpt_base_url/);
    const setting = (name: string): string => invocation.args.find((arg) => arg.startsWith(`mcp_servers.cadground.${name}=`))!.split("=").slice(1).join("=");
    expect(setting("required")).toBe("true");
    const client = new Client({ name: "cadground-local-startup-test", version: "1" });
    const transport = new StdioClientTransport({ command: JSON.parse(setting("command")), args: JSON.parse(setting("args")),
      cwd: JSON.parse(setting("cwd")), env: env as Record<string, string>, stderr: "inherit" });
    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("get_scene_state");
      expect(names).toContain("create_object");
    } finally { await client.close(); }
  }, 15000);
});
