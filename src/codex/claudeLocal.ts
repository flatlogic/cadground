import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Options } from "@anthropic-ai/claude-agent-sdk";

const root = resolve(import.meta.dirname, "../..");

export function claudeExecutable(): string {
  const require = createRequire(import.meta.url);
  const musl = process.platform === "linux" && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${musl ? "-musl" : ""}`;
  return resolve(dirname(require.resolve(`${name}/package.json`)), process.platform === "win32" ? "claude.exe" : "claude");
}

export function claudeOptions(env: NodeJS.ProcessEnv, cwd: string): Options {
  return {
    cwd, env, pathToClaudeCodeExecutable: env.CADGROUND_CLAUDE_COMMAND ?? claudeExecutable(),
    settingSources: ["user", "project", "local"], strictMcpConfig: true,
    permissionMode: "default",
    stderr: (message) => console.error(`[Claude Code] ${message.trimEnd()}`),
  };
}

export function claudeSceneServer(env: NodeJS.ProcessEnv) {
  return {
    type: "stdio" as const,
    command: process.execPath,
    args: ["--import", pathToFileURL(resolve(root, "node_modules/tsx/dist/loader.mjs")).href, resolve(root, "src/mcp/server.ts")],
    env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  };
}
