// Exercise the real local entry point and stdio MCP connection without model credentials.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

assert(process.env.npm_execpath, "Run this check with npm run test:startup.");
const root = process.cwd();
const temporary = await mkdtemp(join(tmpdir(), "cadground startup "));
const reservations = [createServer(), createServer()];
await Promise.all(reservations.map(async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
}));
const [uiPort, hubPort] = reservations.map((server) => server.address().port);
await Promise.all(reservations.map((server) => new Promise((done) => server.close(done))));
await writeFile(join(temporary, "chat.json"), "{}\n");
const env = {
  ...process.env,
  CADGROUND_LOCAL_UI_PORT: String(uiPort),
  CADGROUND_LOCAL_HUB_PORT: String(hubPort),
  CADGROUND_LOCAL_PROJECTS: join(temporary, "projects"),
  CADGROUND_LOCAL_CHAT_CONFIG: join(temporary, "chat.json"),
};
// The primary source uses dev:local; the distribution's npm start uses that same entry point.
const script = process.argv[2] ?? "start";
assert(["start", "dev:local"].includes(script), "Expected start or dev:local.");
const child = spawn(process.execPath, [process.env.npm_execpath, "run", script], {
  cwd: root, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
let launchError;
child.on("error", (error) => { launchError = error; });
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (data) => { output += data.toString(); });
}
const client = new Client({ name: "cadground-startup-check", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(root, "scripts/mcp.mjs")],
  // Desktop MCP clients commonly start outside the clone; this path also contains spaces.
  cwd: temporary, env, stderr: "inherit",
});

async function ready(url) {
  let lastError;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Local startup exited before ${url} became available.\n${output}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      assert(response.ok, `${url}: HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      // Connection refusal is expected while the child starts. Preserve its cause on timeout.
      lastError = error;
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${url}.\n${output}`, { cause: lastError });
}

try {
  const html = await ready(`http://127.0.0.1:${uiPort}/`);
  assert.match(html, /<title>CADground<\/title>/i);
  const health = JSON.parse(await ready(`http://127.0.0.1:${hubPort}/health`));
  assert.equal(health.ok, true);
  await client.connect(transport);
  const { tools } = await client.listTools();
  for (const name of ["get_cadground_skill", "list_workspaces", "select_workspace", "take_picture", "measure", "add_point_region", "update_point_region", "export_scene"]) {
    assert(tools.some((tool) => tool.name === name), `MCP is missing ${name}.`);
  }
  for (const name of ["get_cadground_skill", "list_workspaces"]) {
    const result = await client.callTool({ name, arguments: {} });
    assert(!result.isError, `${name}: ${JSON.stringify(result)}`);
    const text = result.content.find((item) => item.type === "text").text;
    if (name === "list_workspaces") {
      assert(Array.isArray(JSON.parse(text).workspaces));
    } else {
      assert.match(text, /Mandatory before any CADground MCP operation/);
    }
  }
  console.log(`Local startup and MCP passed on ${process.platform}/${process.arch}, Node ${process.versions.node}.`);
} catch (error) {
  console.error(output);
  throw error;
} finally {
  try {
    await client.close();
  } finally {
    if (child.pid) {
      if (process.platform === "win32") {
        if (child.exitCode === null && child.signalCode === null) {
          const stopped = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { encoding: "utf8" });
          assert.equal(stopped.status, 0, `Could not stop startup process tree: ${stopped.stderr}`);
        }
      } else {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        await once(child, "exit");
      }
    }
    await rm(temporary, { recursive: true, force: true });
  }
}
