import {
  spawn,
  type ChildProcess,
} from "node:child_process";
import { resolve } from "node:path";
import {
  createServer as createViteServer,
  preview as createVitePreviewServer,
  type PreviewServer,
  type ViteDevServer,
} from "vite";

const projectRoot = resolve(import.meta.dirname, "..");
const production = process.argv.includes("--production");
const logPrefix = production ? "[CADground]" : "[CADground dev]";
let vite: PreviewServer | ViteDevServer | undefined;
let shuttingDown = false;
const hub = spawn(
  process.execPath,
  [
    ...(production ? [] : ["--watch", "--watch-preserve-output"]),
    "--import",
    "tsx",
    resolve(projectRoot, "src/hub/server.ts"),
  ],
  {
    cwd: projectRoot,
    env: process.env,
    stdio: "inherit",
  },
);

const stopChild = (
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> =>
  new Promise((resolveStop) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveStop();
      return;
    }
    const forceTimer = setTimeout(() => child.kill("SIGKILL"), 8_000);
    forceTimer.unref();
    child.once("exit", () => {
      clearTimeout(forceTimer);
      resolveStop();
    });
    child.kill(signal);
  });

const shutdown = async (): Promise<void> => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await Promise.allSettled([
    vite?.close() ?? Promise.resolve(),
    stopChild(hub),
  ]);
};

hub.once("error", (error) => {
  console.error(`${logPrefix} could not start the hub:`, error);
  void shutdown().finally(() => {
    process.exitCode = 1;
  });
});
hub.once("exit", (code, signal) => {
  if (shuttingDown) {
    return;
  }
  console.error(
    `${logPrefix} hub exited unexpectedly (${
      signal ?? `code ${code ?? "unknown"}`
    }).`,
  );
  void shutdown().finally(() => {
    process.exitCode = code && code !== 0 ? code : 1;
  });
});

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});

try {
  const viteConfig = {
    root: projectRoot,
    configFile: resolve(projectRoot, "vite.config.ts"),
  };
  if (production) {
    vite = await createVitePreviewServer(viteConfig);
  } else {
    vite = await createViteServer(viteConfig);
    await vite.listen();
  }
  // Direct editor deployments also proxy uploads through Vite. Match the Hub's
  // bounded body deadline rather than Node's five-minute default.
  vite.httpServer!.requestTimeout = 20 * 60_000;
  vite.httpServer!.headersTimeout = 60_000;
  vite.printUrls();
} catch (error) {
  console.error(`${logPrefix} failed to start:`, error);
  await shutdown();
  process.exitCode = 1;
}
