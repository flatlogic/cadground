import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { nodeScriptArgs } from "../nodeRuntime";

const root = fileURLToPath(new URL("../../", import.meta.url));

// Keep host OS settings, but never inherit hosted credentials, billing, proxies,
// Codex desktop internals or remote conversion endpoints into this runtime.
export function localEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dataDirectory = source.CADGROUND_DATA_DIR ? resolve(source.CADGROUND_DATA_DIR) : undefined;
  const env: NodeJS.ProcessEnv = {};
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|PROGRAMDATA|ALLUSERSPROFILE|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|WINDIR|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_.*|SHELL|TERM|USER|USERNAME|DISPLAY|WAYLAND_DISPLAY|XDG_.*|DBUS_SESSION_BUS_ADDRESS|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;
  for (const [key, value] of Object.entries(source)) {
    if (allowed.test(key)) env[key] = value;
  }
  const local: NodeJS.ProcessEnv = {
    ...env,
    CADGROUND_LOCAL_MODE: "1",
    CADGROUND_DATA_DIR: dataDirectory,
    CADGROUND_LOCAL_CHAT_CONFIG: source.CADGROUND_LOCAL_CHAT_CONFIG ?? (dataDirectory ? resolve(dataDirectory, "chat.json") : undefined),
    CADGROUND_DEMO_CATALOG: source.CADGROUND_LOCAL_DEMO_CATALOG,
    CADGROUND_ASSET_ROOT: source.CADGROUND_LOCAL_ASSET_ROOT,
    CADGROUND_DEMO_LIBRARY_ROOT: source.CADGROUND_LOCAL_DEMO_LIBRARY_ROOT ?? (dataDirectory ? resolve(dataDirectory, "datasets") : undefined),
    CADGROUND_BROWSER_MODE: "user",
    CADGROUND_BASE_PATH: "/",
    CADGROUND_UI_PORT: source.CADGROUND_LOCAL_UI_PORT ?? "5173",
    CADGROUND_HUB_PORT: source.CADGROUND_LOCAL_HUB_PORT ?? "5174",
    CADGROUND_WORKSPACE_ROOT: resolve(root, source.CADGROUND_LOCAL_PROJECTS ?? (dataDirectory ? resolve(dataDirectory, "projects") : ".local/projects")),
    CADGROUND_POISSON_PYTHON: source.CADGROUND_LOCAL_POISSON_PYTHON,
    CADGROUND_RECONSTRUCTION_PYTHON: source.CADGROUND_LOCAL_RECONSTRUCTION_PYTHON,
    CADGROUND_POLYFIT_BINARY: source.CADGROUND_LOCAL_POLYFIT_BINARY,
    CADGROUND_BOOTSTRAP_PYTHON: source.CADGROUND_BOOTSTRAP_PYTHON,
    CODEX_HOME: source.CODEX_HOME ?? resolve(homedir(), ".codex"),
    CADGROUND_CODEX_COMMAND: source.CADGROUND_LOCAL_CODEX_COMMAND,
    CADGROUND_CODEX_MODEL: source.CADGROUND_LOCAL_MODEL,
    CADGROUND_CODEX_REASONING_EFFORT: source.CADGROUND_LOCAL_REASONING,
    CADGROUND_CLAUDE_MODEL: source.CADGROUND_LOCAL_CLAUDE_MODEL,
    CLAUDE_CONFIG_DIR: source.CLAUDE_CONFIG_DIR,
    CLAUDE_CODE_GIT_BASH_PATH: source.CLAUDE_CODE_GIT_BASH_PATH,
    CADGROUND_MCP_ROOT: root,
  };
  return Object.fromEntries(Object.entries(local).filter(([, value]) => value !== undefined));
}

export function codexInvocation(args: string[], env: NodeJS.ProcessEnv, sceneTools = true): { command: string; args: string[] } {
  if (env.CADGROUND_LOCAL_MODE !== "1") {
    return { command: env.CADGROUND_CODEX_COMMAND ?? "codex", args };
  }
  // CLI overrides work even when the working directory is a newly created
  // project outside the repository. Do not modify the user's Codex config.
  const mcp = {
    command: process.execPath,
    args: nodeScriptArgs("src/mcp/server", root),
    cwd: root,
    env_vars: ["CADGROUND_LOCAL_MODE", "CADGROUND_DATA_DIR", "CADGROUND_POISSON_PYTHON", "CADGROUND_RECONSTRUCTION_PYTHON", "CADGROUND_POLYFIT_BINARY", "CADGROUND_WORKSPACE_ROOT", "CADGROUND_HUB_PORT", "CADGROUND_WORKSPACE_ID", "CADGROUND_SCENE_ID", "CADGROUND_TASK_COMMAND_TOKEN", "CADGROUND_RUN_ID", "CADGROUND_STAGE_ID", "CADGROUND_AGENT_ROLE", "CADGROUND_STAGE_ROUND", "CADGROUND_RUN_DIRECTORY", "CADGROUND_REPORT_PATH"],
    required: true,
    enabled: true,
    startup_timeout_sec: 120,
    tool_timeout_sec: 660,
  };
  const config = [
    ...(sceneTools ? Object.entries(mcp).flatMap(([key, value]) => ["--config", `mcp_servers.cadground.${key}=${JSON.stringify(value)}`]) : []),
  ];
  if (env.CADGROUND_CODEX_COMMAND) {
    return { command: env.CADGROUND_CODEX_COMMAND, args: [...args, ...config] };
  }
  // Spawn the executable directly so cancellation also reaches Codex on Windows.
  const require = createRequire(import.meta.url);
  const codexRequire = createRequire(require.resolve("@openai/codex/package.json"));
  const packageRoot = dirname(codexRequire.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`));
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const targets: Record<string, string> = { win32: "pc-windows-msvc", linux: "unknown-linux-musl", darwin: "apple-darwin" };
  const command = resolve(packageRoot, "vendor", `${arch}-${targets[process.platform]}`, "bin", process.platform === "win32" ? "codex.exe" : "codex");
  return { command, args: [...args, ...config] };
}
