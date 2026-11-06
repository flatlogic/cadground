import { CODEX_MODEL_CATALOG_ARGS } from "./modelCatalog";
import { codexInvocation } from "./localMode";
import type {
  ChildProcess,
  SpawnOptions,
} from "node:child_process";
import { createInterface } from "node:readline";
import type {
  CodexRequestId,
  CodexStreamEvent,
} from "./types";

export type CodexProcessLauncher = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;

interface CodexAppServerClientOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  launch: CodexProcessLauncher;
  command?: string;
  sceneTools?: boolean;
  onEvent: (event: CodexStreamEvent) => void;
}

interface PendingRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingServerRequest {
  id: CodexRequestId;
  method: string;
}

interface AppServerError {
  code?: number;
  message?: string;
  data?: unknown;
}

const REQUEST_TIMEOUT_MS = 3 * 60 * 1_000;
const GRACEFUL_STOP_TIMEOUT_MS = 2_000;
const TERMINATE_TIMEOUT_MS = 3_000;

export class CodexAppServerClient {
  private readonly options: CodexAppServerClientOptions;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly serverRequests = new Map<
    string,
    PendingServerRequest
  >();
  private process?: ChildProcess;
  private processGroupPid?: number;
  private starting?: Promise<void>;
  private stoppingPromise?: Promise<void>;
  private nextRequestId = 1;
  private stopping = false;
  private accessRevoked = false;
  private accessGeneration = 0;

  constructor(options: CodexAppServerClientOptions) {
    this.options = { ...options, env: { ...options.env } };
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    const generation = this.accessGeneration;
    const metadata = ["thread/list", "thread/read", "thread/archive", "thread/start"].includes(method);
    await this.ensureStarted(metadata, generation);
    if (generation !== this.accessGeneration || (this.accessRevoked && !metadata)) throw new Error("CADground AI task access changed before its request was sent.");
    return (await this.sendRequest(method, params)) as T;
  }

  async respond(
    requestId: CodexRequestId,
    result: unknown,
  ): Promise<void> {
    const generation = this.accessGeneration;
    await this.ensureStarted(false, generation);
    if (generation !== this.accessGeneration || this.accessRevoked) throw new Error("CADground AI task access changed before its approval response was sent.");
    const key = String(requestId);
    const pending = this.serverRequests.get(key);
    if (!pending) {
      throw new Error(
        `Codex request ${key} is no longer waiting for a response.`,
      );
    }
    this.serverRequests.delete(key);
    this.write({ id: pending.id, result });
  }

  async stop(force = false): Promise<void> {
    await this.stopProcessSafely(force, force);
  }

  async stopAfterBrowserDisconnect(): Promise<void> {
    await this.stopProcessSafely(true, false);
  }

  private async stopProcessSafely(force: boolean, revoke: boolean): Promise<void> {
    this.accessGeneration++;
    if (revoke) this.accessRevoked = true;
    if (this.stoppingPromise) {
      if (force) this.stopProcessGroup();
      await this.stoppingPromise;
      return;
    }
    const stopping = this.stopProcess(force);
    this.stoppingPromise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stoppingPromise === stopping) this.stoppingPromise = undefined;
    }
  }

  private async stopProcess(force: boolean): Promise<void> {
    this.stopping = true;
    const process = this.process;
    this.process = undefined;
    this.starting = undefined;
    this.rejectPending(new Error("Codex App Server stopped."));
    this.serverRequests.clear();
    if (!process) {
      this.stopProcessGroup();
      return;
    }

    if (force && process.exitCode === null && process.signalCode === null) {
      if (this.processGroupPid !== undefined) {
        // Each app-server and its shell/MCP descendants share one private process group.
        this.stopProcessGroup();
      } else {
        process.kill("SIGKILL");
      }
    }

    const exited = new Promise<void>((resolveExit) => {
      if (process.exitCode !== null || process.signalCode !== null) {
        resolveExit();
        return;
      }
      process.once("exit", () => resolveExit());
    });
    const waitForExit = (timeoutMs: number): Promise<boolean> =>
      new Promise((resolveWait) => {
        const timer = setTimeout(() => resolveWait(false), timeoutMs);
        void exited.then(() => {
          clearTimeout(timer);
          resolveWait(true);
        });
      });

    process.stdin?.end();
    let stopped = await waitForExit(GRACEFUL_STOP_TIMEOUT_MS);
    if (!stopped) {
      process.kill("SIGTERM");
      stopped = await waitForExit(TERMINATE_TIMEOUT_MS);
    }
    if (!stopped) {
      process.kill("SIGKILL");
      await exited;
    }
    this.stopProcessGroup();
    this.options.onEvent({ kind: "status", status: "stopped" });
  }

  async beginAuthorizedTask(token: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("A Pro AI command capability is required.");
    this.options.env.CADGROUND_TASK_COMMAND_TOKEN = token;
    const generation = this.accessGeneration + 1;
    await this.stop(true);
    if (generation !== this.accessGeneration) throw new Error("Pro AI task authorization was revoked while its process was restarting.");
    this.restoreTaskAccess();
  }

  private restoreTaskAccess(): void {
    this.accessRevoked = false;
  }

  private async ensureStarted(metadata: boolean, generation: number): Promise<void> {
    if (this.stoppingPromise) await this.stoppingPromise;
    if (generation !== this.accessGeneration) throw new Error("CADground AI task access changed before its process could start.");
    if (this.accessRevoked && !metadata) throw new Error("CADground AI task access was revoked.");
    if (this.starting) {
      await this.starting;
      return;
    }
    if (this.process) {
      return;
    }
    this.stopping = false;
    this.starting = this.start();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async start(): Promise<void> {
    this.options.onEvent({ kind: "status", status: "connecting" });
    const local = this.options.env.CADGROUND_LOCAL_MODE === "1";
    const invocation = codexInvocation(
      ["app-server", "--stdio", ...(local ? [] : CODEX_MODEL_CATALOG_ARGS)],
      this.options.env,
      this.options.sceneTools,
    );
    const child = this.options.launch(
      this.options.command ?? invocation.command,
      invocation.args,
      {
        cwd: this.options.cwd,
        env: this.options.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: globalThis.process.platform !== "win32",
      },
    );
    if (globalThis.process.platform !== "win32") {
      this.processGroupPid = child.pid;
    }
    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill("SIGTERM");
      throw new Error(
        "Codex App Server must expose stdin, stdout, and stderr.",
      );
    }
    this.process = child;

    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (this.process === child && !this.stopping) this.handleLine(line);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const message = chunk.trim();
      if (message) {
        console.error(`[CADground Codex] ${message}`);
      }
    });
    child.once("error", (error) => {
      this.handleExit(child, error);
    });
    child.once("exit", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `exit code ${code}`;
      this.handleExit(
        child,
        new Error(`Codex App Server exited with ${detail}.`),
      );
    });

    try {
      await this.sendRequest("initialize", {
        clientInfo: {
          name: "cadground",
          title: "CADground",
          version: "0.1.0",
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      });
      this.write({ method: "initialized" });
      this.options.onEvent({ kind: "status", status: "ready" });
    } catch (error) {
      child.kill("SIGTERM");
      throw error;
    }
  }

  private sendRequest(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(
          new Error(`Codex App Server request timed out: ${method}`),
        );
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        method,
        resolve: resolveRequest,
        reject: rejectRequest,
        timer,
      });
      try {
        this.write({ method, id, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectRequest(
          error instanceof Error
            ? error
            : new Error(`Could not send Codex request ${method}.`),
        );
      }
    });
  }

  private write(message: unknown): void {
    const process = this.process;
    if (!process?.stdin || process.stdin.destroyed) {
      throw new Error("Codex App Server is not connected.");
    }
    process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      const failure = new Error(
        `Codex App Server emitted invalid JSON: ${line.slice(0, 300)}`,
        { cause: error },
      );
      this.options.onEvent({
        kind: "status",
        status: "error",
        message: failure.message,
      });
      this.process?.kill("SIGTERM");
      return;
    }

    if (typeof message.method === "string") {
      const params = this.recordParams(message.params);
      if (message.id !== undefined) {
        const requestId = message.id as CodexRequestId;
        this.serverRequests.set(String(requestId), {
          id: requestId,
          method: message.method,
        });
        this.options.onEvent({
          kind: "request",
          requestId,
          method: message.method,
          params,
        });
        return;
      }
      this.options.onEvent({
        kind: "notification",
        method: message.method,
        params,
        ...(typeof message.emittedAtMs === "number"
          ? { emittedAtMs: message.emittedAtMs }
          : {}),
      });
      return;
    }

    if (typeof message.id !== "number") {
      console.error(
        "[CADground Codex] Ignoring a response without a numeric request ID.",
        message,
      );
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      console.error(
        `[CADground Codex] Received a response for unknown request ${message.id}.`,
      );
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error !== undefined) {
      pending.reject(this.responseError(pending.method, message.error));
      return;
    }
    pending.resolve(message.result);
  }

  private recordParams(value: unknown): Record<string, unknown> {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return {};
  }

  private responseError(method: string, value: unknown): Error {
    const error = value as AppServerError;
    const message =
      error && typeof error.message === "string"
        ? error.message
        : JSON.stringify(value);
    return new Error(`Codex ${method} failed: ${message}`);
  }

  private handleExit(process: ChildProcess, error: Error): void {
    if (this.process !== process) {
      return;
    }
    this.process = undefined;
    this.starting = undefined;
    this.rejectPending(error);
    this.serverRequests.clear();
    try {
      this.stopProcessGroup();
    } catch (groupError) {
      this.accessRevoked = true;
      console.error("[CADground Codex] Could not stop the Pro task process group.", groupError);
      this.options.onEvent({ kind: "status", status: "error", message: "Could not stop the Pro task process group." });
    }
    if (!this.stopping) {
      console.error("[CADground Codex] App Server stopped unexpectedly.", error);
      this.options.onEvent({
        kind: "status",
        status: "error",
        message: error.message,
      });
    }
  }

  private stopProcessGroup(): void {
    if (this.processGroupPid === undefined) return;
    try {
      globalThis.process.kill(-this.processGroupPid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    this.processGroupPid = undefined;
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
