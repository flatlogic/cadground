import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { localEnvironment } from "../src/codex/localMode";
import { claudeExecutable } from "../src/codex/claudeLocal";
import { isChatProvider } from "../src/codex/chatProviders";
import { readLocalChatConfig } from "../src/codex/localChatConfig";

const root = resolve(import.meta.dirname, "..");
const env = localEnvironment(process.env);
const providerIndex = process.argv.indexOf("--provider");
const provider = providerIndex === -1 ? readLocalChatConfig(env).defaultProvider ?? "codex" : process.argv[providerIndex + 1];
if (!provider || !isChatProvider(provider)) throw new Error("--provider must be codex, claude, kimi, opencode or hermes.");
env.CADGROUND_LOCAL_AI_PROVIDER = provider;
for (const key of ["CADGROUND_UI_PORT", "CADGROUND_HUB_PORT"]) {
  const port = Number(env[key]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${key} must be a port between 1024 and 65535.`);
}
if (env.CADGROUND_UI_PORT === env.CADGROUND_HUB_PORT) throw new Error("UI and hub must use different ports.");

if (process.argv.includes("--login")) {
  if (provider !== "codex" && provider !== "claude") throw new Error(`Configure ${provider} with its native CLI. See docs/local-development.md.`);
  const command = provider === "claude" ? claudeExecutable() : process.execPath;
  const args = provider === "claude" ? ["auth", "login", "--claudeai"] : [resolve(root, "node_modules/@openai/codex/bin/codex.js"), "login"];
  const child = spawn(command, args, { env, stdio: "inherit", windowsHide: true });
  child.on("error", (error) => { console.error(error); process.exitCode = 1; });
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
} else {
  await mkdir(env.CADGROUND_WORKSPACE_ROOT!, { recursive: true });
  console.log(`[CADground local] Default harness: ${provider}. Model access is checked by the harness when sending a message.`);
  console.log(`[CADground local] Projects: ${env.CADGROUND_WORKSPACE_ROOT}`);
  if (!process.argv.includes("--check")) {
    // dev.ts and its hub see only the local environment, including on Windows.
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    await import("./dev");
  }
}
