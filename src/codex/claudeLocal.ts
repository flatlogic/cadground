import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { type Options } from "@anthropic-ai/claude-agent-sdk";
import { nodeScriptArgs } from "../nodeRuntime";

const root = resolve(import.meta.dirname, "../..");

export function claudeExecutable(): string {
  const require = createRequire(import.meta.url);
  const musl = process.platform === "linux" && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${musl ? "-musl" : ""}`;
  const sdkRequire = createRequire(require.resolve("@anthropic-ai/claude-agent-sdk"));
  return resolve(dirname(sdkRequire.resolve(`${name}/package.json`)), process.platform === "win32" ? "claude.exe" : "claude");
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
    args: nodeScriptArgs("src/mcp/server", root),
    env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  };
}
