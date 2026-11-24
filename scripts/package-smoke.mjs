// Install and exercise the actual tarball, outside the source tree and its dependencies.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";

assert(process.env.npm_execpath, "Run npm run test:package.");
const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(await readFile(resolve(sourceRoot, "package.json"), "utf8"));
const tarball = resolve(sourceRoot, process.argv[2] ?? `dist/cadground-${manifest.version}.tgz`);
await access(tarball);
const temporary = await mkdtemp(join(tmpdir(), "cadground package "));
// Use a downloaded archive on the local disk, including when the source checkout
// is on a Windows network/WSL path that npm cannot install from directly.
const localArchive = join(temporary, "cadground.tgz");
await copyFile(tarball, localArchive);
const dataDirectory = join(temporary, "saved data");
const workingDirectory = join(temporary, "unrelated working directory");
await mkdir(workingDirectory);
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (name.startsWith("CADGROUND_")) delete env[name];
}
env.CADGROUND_DATA_DIR = dataDirectory;
env.CODEX_HOME = join(temporary, "codex configuration");
await mkdir(env.CODEX_HOME);
let child;
let log = "";

function npm(args, cwd = workingDirectory) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, env, encoding: "utf8", timeout: 10 * 60_000 });
  assert.equal(result.status, 0, `${args.join(" ")} failed: ${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
async function install(directory) {
  await mkdir(directory);
  console.log(`Installing the package in ${directory}...`);
  npm(["install", "--prefix", directory, "--omit=dev", "--no-audit", "--no-fund", localArchive]);
  const root = await realpath(join(directory, "node_modules/cadground"));
  const installed = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(installed.version, manifest.version);
  assert.equal(installed.bin.cadground, "src/local/cli.js");
  assert(!installed.devDependencies && !installed.private && !installed.scripts);
  assert(!Object.keys(installed.dependencies).some(name => name.startsWith("@anthropic-ai/") || name.includes("claude-agent-acp")), "Claude must stay outside the standard installation.");
  for (const name of ["vite", "tsx", "typescript", "@anthropic-ai/claude-agent-sdk", "@agentclientprotocol/claude-agent-acp"]) {
    await assert.rejects(access(join(directory, "node_modules", name)), { code: "ENOENT" });
  }
  const version = npm(["exec", "--prefix", directory, "--", "cadground", "--version"], directory);
  assert.equal(version.trim(), manifest.version);
  const files = await readdir(root, { recursive: true });
  assert(!files.some((path) => /(?:^|[/\\])(?:\.env|\.local|release|tests|\.git)(?:[/\\]|$)/.test(path)), "Package includes private/build-only paths.");
  assert(!files.some((path) => /\.ts$/.test(path)), "The installed application must contain built JavaScript.");
  for (const asset of [/replicad.*\.wasm$/, /web-ifc.*\.wasm$/, /InterVariable.*\.woff2$/]) {
    assert(files.some((path) => asset.test(path)), `Package is missing runtime asset ${asset}.`);
  }
  const catalog = (await import(pathToFileURL(join(root, "src/demoCatalog.node.js")))).default;
  assert.deepEqual(Object.values(catalog).flat().map((scene) => scene.id).sort(),
    ["demo", "drone-roof-inspection", "gabled-building", "scaniverse-room", "transmission-tower-22"]);
  for (const path of [".agents/skills/cadground/SKILL.md", "llms-read-this.md", "LICENSE", "NOTICE",
    "src/codex/models.json", "scripts/setup-poisson.js", "scripts/setup-reconstruction.js", "scripts/poisson-reconstruct.py"]) {
    await access(join(root, path));
  }
  return root;
}
async function start(root) {
  log = "";
  const servers = [createServer(), createServer()];
  await Promise.all(servers.map(async (server) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); }));
  const [uiPort, hubPort] = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  const args = [join(root, "src/local/cli.js"), "--no-open", "--port", String(uiPort), "--hub-port", String(hubPort), "--provider", "claude"];
  child = spawn(process.execPath, args, { cwd: workingDirectory, env, stdio: ["ignore", "pipe", "pipe"] });
  let launchError;
  child.on("error", (error) => { launchError = error; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { log += data; });
  const origin = `http://127.0.0.1:${uiPort}`;
  let lastError;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Installed app exited.\n${log}`);
    try {
      const response = await fetch(`${origin}/hub/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok && (await response.json()).ok) return { origin, uiPort, hubPort, root };
    } catch (error) {
      // Connection refusal is expected until the child starts; preserve the error on timeout.
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`Installed app did not start.\n${log}`, { cause: lastError });
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  try {
    await Promise.race([exited, delay(15_000, null, { ref: false }).then(() => { throw new Error(`Installed app did not stop.\n${log}`); })]);
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw error;
  }
}
async function json(app, path, body) {
  const response = await fetch(`${app.origin}/hub${path}`, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json", Origin: app.origin }, body: JSON.stringify(body),
  });
  const value = await response.json();
  assert(response.ok && value.ok, `${path}: ${response.status} ${JSON.stringify(value)}`);
  return value;
}
async function mcp(app) {
  const client = new Client({ name: "cadground-package-check", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(app.root, "src/local/cli.js"), "mcp", "--port", String(app.uiPort), "--hub-port", String(app.hubPort)],
      cwd: workingDirectory, env, stderr: "inherit" }));
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["get_cadground_skill", "list_workspaces", "take_picture", "measure", "create_object"]) assert(tools.includes(name));
    const skill = await client.callTool({ name: "get_cadground_skill", arguments: {} });
    assert(!skill.isError);
    assert.match(skill.content[0].text, /Mandatory before any CADground MCP operation/);
    const workspaces = await client.callTool({ name: "list_workspaces", arguments: {} });
    assert(!workspaces.isError, JSON.stringify(workspaces));
    assert(JSON.parse(workspaces.content[0].text).workspaces.some((workspace) => workspace.id === "package-roof"));
  } finally {
    await client.close();
  }
}

try {
  const root = await install(join(temporary, "first installation"));
  const app = await start(root);
  const html = await (await fetch(`${app.origin}/`)).text();
  assert.match(html, /<title>CADground<\/title>/);
  assert.match(html, /name="cadground-ai-provider" content="claude"/);
  for (const path of [...html.matchAll(/(?:src|href)="(\/[^"?#]+)"/g)].map((match) => match[1])) {
    const response = await fetch(`${app.origin}${path}`);
    assert.equal(response.status, 200, path);
    await response.arrayBuffer();
  }
  const modelPath = "/scenes/25_public_scans/drone-roof-inspection/mesh.glb";
  const ranged = await fetch(`${app.origin}${modelPath}`, { headers: { Range: "bytes=0-3" } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), "glTF");
  assert.match(ranged.headers.get("content-range"), /^bytes 0-3\/[1-9]\d+$/);
  assert.equal((await fetch(`${app.origin}${modelPath}`, { method: "HEAD" })).status, 200);
  assert.equal((await fetch(`${app.origin}${modelPath}`, { headers: { Range: "bytes=999999999-" } })).status, 416);
  assert.equal((await fetch(`${app.origin}/missing.js`)).status, 404);
  const socket = new WebSocket(`${app.origin.replace("http", "ws")}/hub/ws`, { origin: app.origin });
  try {
    await once(socket, "open");
    const pong = once(socket, "pong");
    socket.ping("package-check");
    assert.equal((await pong)[0].toString(), "package-check");
  } finally {
    const closed = once(socket, "close");
    socket.close();
    await closed;
  }
  for (const [name, demoId] of [["Package roof", "drone-roof-inspection"], ["Package room", "scaniverse-room"]]) {
    const { workspace } = await json(app, "/workspaces", { name });
    const setup = await json(app, `/project-setup?workspace=${workspace.id}`, { demoId });
    assert.equal(setup.initialized, true);
    assert.equal(setup.demoId, demoId);
  }
  await mcp(app);
  // The bundled Codex runtime must work when npm hoists platform dependencies.
  const { localEnvironment, codexInvocation } = await import(pathToFileURL(join(root, "src/codex/localMode.js")));
  const localEnv = localEnvironment(env);
  const invocation = codexInvocation(["--version"], localEnv, false);
  const versionResult = spawnSync(invocation.command, ["--version"], { env, cwd: workingDirectory, encoding: "utf8", timeout: 30_000 });
  assert.equal(versionResult.status, 0, `${invocation.command}: ${versionResult.error ?? ""}\n${versionResult.stderr}`);
  const { CodexAppServerClient } = await import(pathToFileURL(join(root, "src/codex/CodexAppServerClient.js")));
  const codex = new CodexAppServerClient({ cwd: workingDirectory, env: localEnv, launch: spawn,
    onEvent: () => {}, sceneTools: false });
  try {
    const threads = await codex.request("thread/list", { limit: 1 });
    assert(Array.isArray(threads.data), "The installed native app-server must initialize without a source checkout or model login.");
  } finally {
    await codex.stop();
  }
  // Exercise the optional connector through its external executable, including
  // Windows npm shims and the packaged login command, without installing Claude.
  const { AcpConversationClient } = await import(pathToFileURL(join(root, "src/codex/AcpConversationClient.js")));
  const bin = join(temporary, "external agent bin");
  await mkdir(bin);
  const fixture = join(sourceRoot, "tests/acp-agent.fixture.mjs");
  await writeFile(join(bin, process.platform === "win32" ? "claude-agent-acp.cmd" : "claude-agent-acp"), process.platform === "win32"
    ? `@"${process.execPath}" "${fixture}" %*\r\n`
    : `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(fixture).href)};\n`, { mode: 0o755 });
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") ?? "PATH";
  const connectorEnv = { ...env, [pathKey]: `${bin}${delimiter}${env[pathKey] ?? ""}` };
  const login = spawnSync(process.execPath, [join(root, "src/local/cli.js"), "login", "--provider", "claude"], {
    env: connectorEnv, cwd: workingDirectory, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(login.status, 0, `Optional connector login failed: ${login.error ?? ""}\n${login.stderr}`);
  assert.match(login.stdout, /External ACP login launched/);
  let finish;
  const completion = new Promise(resolve => { finish = resolve; });
  const claude = new AcpConversationClient({ provider: "claude", cwd: workingDirectory,
    env: { ...localEnvironment(connectorEnv), CADGROUND_MCP_ROOT: root }, configuration: {},
    historyPath: join(temporary, "claude-history.json"), launch: spawn, onEvent: event => {
      if (event.kind === "notification" && event.method === "turn/completed") finish(event.params.turn);
    } });
  try {
    const { thread } = await claude.request("thread/start", { developerInstructions: "Inspect the test scene." });
    await claude.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Inspect", text_elements: [] }] });
    const turn = await Promise.race([completion, delay(15_000, null, { ref: false }).then(() => { throw new Error("Optional connector did not complete."); })]);
    assert.equal(turn.status, "completed", JSON.stringify(turn.error));
    assert(turn.items.some(item => item.text === "Scene inspected."));
  } finally {
    await claude.stop();
  }
  await stop();
  const savedFile = join(dataDirectory, "projects/package-roof/project/files/demo-drone-roof-inspection/mesh.glb");
  const savedBytes = await readFile(savedFile);
  // Installing into a different location simulates an npx cache change or upgrade.
  await rm(join(temporary, "first installation"), { recursive: true, force: true });
  const newRoot = await install(join(temporary, "second installation"));
  const restarted = await start(newRoot);
  const restored = await json(restarted, "/project-setup?workspace=package-roof");
  assert.equal(restored.demoId, "drone-roof-inspection");
  assert.equal(restored.initialized, true);
  assert.deepEqual(await readFile(savedFile), savedBytes);
  await mcp(restarted);
  console.log(`Installed package passed on ${process.platform}/${process.arch}, Node ${process.versions.node}: CLI, UI, assets, ranges, WebSocket, both demos, stdio MCP, native harnesses and data preserved across reinstall.`);
} catch (error) {
  console.error(log);
  throw error;
} finally {
  await stop();
  await rm(temporary, { recursive: true, force: true });
}
