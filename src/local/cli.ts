#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { localEnvironment } from "../codex/localMode";
import { acpInvocation, CLAUDE_SETUP_HELP, localChatLaunch, readLocalChatConfig } from "../codex/localChatConfig";
import { isChatProvider } from "../codex/chatProviders";
import { nodeScriptArgs, projectRoot } from "../nodeRuntime";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
  "data-dir": { type: "string" }, port: { type: "string" }, "hub-port": { type: "string" },
  provider: { type: "string" }, "no-open": { type: "boolean" },
} });
const command = positionals[0] ?? "start";
const commands = ["start", "mcp", "login", "setup-poisson", "setup-reconstruction"];

if (values.help) {
  console.log(`CADground — a 3D workspace for AI agents working with real-world scans.

Usage: cadground [command] [options]

  start                  Start the local app and open your browser (default)
  mcp                    Connect an agent through stdio MCP; start the app first
  login                  Log in with Codex or Claude Code
  setup-poisson          Install the optional Python reconstruction tools
  setup-reconstruction   Install Python tools and build the optional PolyFit worker

  --data-dir <directory>  Projects, chat.json, datasets and outputs (default: ~/CADground)
  --port <number>         Browser port (default: 5173)
  --hub-port <number>     Backend port (default: browser port + 1)
  --provider <name>       codex, claude, kimi, opencode or hermes
  --no-open              Start without opening a browser
  --version              Print the installed version

Use the same --data-dir and port options for start and mcp.
CADGROUND_DATA_DIR also sets the data directory. Ctrl+C stops the server.`);
} else if (values.version) {
  const packageJson = JSON.parse(await readFile(resolve(projectRoot, "package.json"), "utf8"));
  console.log(packageJson.version);
} else {
  if (Number(process.versions.node.split(".")[0]) < 24) {
    throw new Error("CADground requires Node.js 24 or newer.");
  }
  if (positionals.length > 1 || !commands.includes(command)) {
    throw new Error(`Unknown command: ${positionals.join(" ")}. Run cadground --help.`);
  }
  const originalEnvironment = { ...process.env };
  const dataDirectory = resolve(values["data-dir"] ?? process.env.CADGROUND_DATA_DIR ?? resolve(homedir(), "CADground"));
  const uiPort = Number(values.port ?? process.env.CADGROUND_LOCAL_UI_PORT ?? "5173");
  const hubPort = Number(values["hub-port"] ?? process.env.CADGROUND_LOCAL_HUB_PORT ?? uiPort + 1);
  for (const port of [uiPort, hubPort]) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("Ports must be integers between 1024 and 65535.");
    }
  }
  if (uiPort === hubPort) {
    throw new Error("The browser and backend need different ports.");
  }
  const env = localEnvironment({ ...process.env, CADGROUND_DATA_DIR: dataDirectory,
    CADGROUND_LOCAL_UI_PORT: String(uiPort), CADGROUND_LOCAL_HUB_PORT: String(hubPort) });
  // An absent chat.json is the normal first-run configuration.
  const configPath = env.CADGROUND_LOCAL_CHAT_CONFIG!;
  await mkdir(dataDirectory, { recursive: true });
  if (!process.env.CADGROUND_LOCAL_CHAT_CONFIG) {
    const { writeFile } = await import("node:fs/promises");
    try { await writeFile(configPath, "{}\n", { flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const provider = values.provider ?? readLocalChatConfig(env).defaultProvider ?? "codex";
  if (!isChatProvider(provider)) {
    throw new Error("Choose codex, claude, kimi, opencode or hermes with --provider.");
  }
  env.CADGROUND_LOCAL_AI_PROVIDER = provider;
  if (originalEnvironment.CADGROUND_WORKSPACE_ID) {
    env.CADGROUND_WORKSPACE_ID = originalEnvironment.CADGROUND_WORKSPACE_ID;
  }
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);

  if (command === "mcp") {
    await import("../mcp/server");
  } else if (command === "start") {
    const { startLocalServer } = await import("./server");
    const app = await startLocalServer(uiPort, hubPort);
    const url = `http://127.0.0.1:${uiPort}/`;
    console.log(`CADground: ${url}\nProjects: ${env.CADGROUND_WORKSPACE_ROOT}\nChat configuration: ${configPath}\nPress Ctrl+C to stop.`);
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      try { await app.close(); process.exit(0); }
      catch (error) { console.error("[CADground] Shutdown failed:", error); process.exit(1); }
    };
    process.on("SIGINT", () => { void stop(); });
    process.on("SIGTERM", () => { void stop(); });
    if (!values["no-open"]) {
      let executable = process.platform === "darwin" ? "open" : "xdg-open";
      let args = [url];
      if (process.platform === "win32") {
        executable = "rundll32.exe";
        args = ["url.dll,FileProtocolHandler", url];
      } else if (originalEnvironment.WSL_DISTRO_NAME) {
        executable = "cmd.exe";
        args = ["/d", "/c", "start", "", url];
      }
      const browser = spawn(executable, args, { env: originalEnvironment, stdio: "ignore", detached: true });
      browser.on("error", (error) => console.error(`[CADground] Could not open the browser. Open ${url} manually.`, error));
      browser.on("exit", (code) => { if (code) console.error(`[CADground] Browser launcher exited with code ${code}. Open ${url} manually.`); });
      browser.unref();
    }
  } else if (command === "login") {
    const require = createRequire(import.meta.url);
    const config = localChatLaunch(provider, env);
    let executable = process.execPath;
    let args = [resolve(require.resolve("@openai/codex/package.json"), "../bin/codex.js"), "login"];
    let shell = false;
    if (provider === "claude") {
      const invocation = acpInvocation(provider, config);
      executable = invocation.command;
      args = [...invocation.args, "--cli", "auth", "login"];
      shell = invocation.shell;
    } else if (provider !== "codex") {
      throw new Error(`Use ${provider}'s native CLI to configure its provider login.`);
    }
    const child = spawn(executable, args, { env: { ...env, ...config.env }, stdio: "inherit", shell });
    child.on("error", (error) => { console.error(error); if (provider === "claude") console.error(CLAUDE_SETUP_HELP); process.exitCode = 1; });
    child.on("exit", (code) => { process.exitCode = code ?? 1; });
  } else {
    const script = nodeScriptArgs(`scripts/${command}`);
    const child = spawn(process.execPath, script, { cwd: projectRoot, env, stdio: "inherit" });
    child.on("error", (error) => { console.error(error); process.exitCode = 1; });
    child.on("exit", (code) => { process.exitCode = code ?? 1; });
  }
}
