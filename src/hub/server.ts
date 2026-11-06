import { WorkspaceHub } from "./WorkspaceHub";
import { ManagedChromium } from "./ManagedChromium";

const browserMode = process.env.CADGROUND_BROWSER_MODE ?? "user";
if (browserMode !== "user" && browserMode !== "managed") {
  throw new Error("CADGROUND_BROWSER_MODE must be user or managed.");
}
if (browserMode === "managed" && process.env.CADGROUND_RUNTIME_KIND !== "pro_vm") {
  throw new Error("Managed Chromium is only available on a configured Pro runtime.");
}
const basePath = process.env.CADGROUND_BASE_PATH ?? "/";
const taskGatewayOrigin = process.env.CADGROUND_TASK_GATEWAY_ORIGIN;
if (browserMode === "managed" && !taskGatewayOrigin) {
  throw new Error("Managed Pro AI requires CADGROUND_TASK_GATEWAY_ORIGIN for SaaS task authorization.");
}
if (browserMode === "managed" && (!basePath.startsWith("/") || !basePath.endsWith("/") || basePath === "/")) {
  throw new Error("Managed Chromium requires a non-root CADGROUND_BASE_PATH, such as /cadground/.");
}
const webgl = process.env.CADGROUND_MANAGED_WEBGL ?? "auto";
if (webgl !== "auto" && webgl !== "swiftshader") {
  throw new Error("CADGROUND_MANAGED_WEBGL must be auto or swiftshader.");
}

const hub = new WorkspaceHub(
  "127.0.0.1",
  Number(process.env.CADGROUND_HUB_PORT ?? 5_174),
  undefined,
  process.env.CADGROUND_LOCAL_MODE === "1" ? process.env.CADGROUND_WORKSPACE_ROOT : undefined,
  browserMode === "managed" ? (session, workspaceId) => {
    const url = new URL(basePath, `http://127.0.0.1:${process.env.CADGROUND_UI_PORT ?? 5173}`);
    url.searchParams.set("workspace", workspaceId);
    session.setManagedRenderer(new ManagedChromium({
      url: url.href,
      softwareWebgl: webgl === "swiftshader",
      executablePath: process.env.CADGROUND_CHROMIUM_EXECUTABLE,
      idleTimeoutMs: Number(process.env.CADGROUND_MANAGED_IDLE_MS ?? 300_000),
      isBusy: () => session.hasActiveWork,
    }));
    session.setManagedTaskAccess(taskGatewayOrigin!);
    if (process.env.CADGROUND_EXTERNAL_MCP_ENABLED === "true") session.setExternalMcpAccess(taskGatewayOrigin!);
  } : undefined,
);
let shuttingDown = false;

const shutdown = async (): Promise<void> => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await hub.stop();
};

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});

try {
  await hub.start();
  console.log(`[CADground hub] ready at ${hub.origin}`);
} catch (error) {
  console.error("[CADground hub] failed to start:", error);
  process.exitCode = 1;
}
