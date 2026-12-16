import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import { Readable, Writable } from "node:stream";
import { nodeScriptArgs } from "../nodeRuntime";
import { spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import * as acp from "@agentclientprotocol/sdk";
import { chatProviders, type AcpProvider, type ChatModelOptions, type ChatSettings } from "./chatProviders";
import { acpInvocation, CLAUDE_SETUP_HELP, type LocalChatLaunch } from "./localChatConfig";
import type { CodexRequestId, CodexStreamEvent, CodexThread, CodexThreadItem, CodexTurn, CodexTurnInput } from "./types";

interface Options {
  provider: AcpProvider;
  cwd: string;
  env: NodeJS.ProcessEnv;
  historyPath: string;
  configuration: LocalChatLaunch;
  launch: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  onEvent: (event: CodexStreamEvent) => void;
}

interface SavedThread {
  thread: CodexThread;
  sessionId?: string;
  configOptions?: acp.SessionConfigOption[];
  defaultSettings?: ChatSettings;
  archived?: boolean;
}

interface ActiveTurn {
  turn: CodexTurn;
  stopped: boolean;
  done: Promise<void>;
  messageId?: string;
  thoughtId?: string;
}

// Transport/session adapter only. The native harness owns inference and tools.
export class AcpConversationClient {
  private readonly threads = new Map<string, SavedThread>();
  private readonly instructions = new Map<string, string>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly loaded = new Set<string>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly approvals = new Map<string, { threadId: string; options: acp.PermissionOption[]; finish: (result: acp.RequestPermissionResponse) => void }>();
  private connection?: acp.ClientConnection;
  private connecting?: Promise<acp.ClientConnection>;
  private child?: ChildProcess;
  private capabilities?: acp.AgentCapabilities;
  private draft?: SavedThread;
  private draftLoading?: Promise<SavedThread>;

  constructor(private readonly options: Options) {
    if (options.env.CADGROUND_LOCAL_MODE !== "1") {
      throw new Error("ACP harnesses are only available in local mode.");
    }
    let text: string;
    try {
      text = readFileSync(options.historyPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const saved = JSON.parse(text) as { version: number; threads: SavedThread[] };
    if (saved.version !== 1 || !Array.isArray(saved.threads)) throw new Error("Invalid ACP conversation history.");
    for (const entry of saved.threads) {
      for (const turn of entry.thread.turns) {
        if (turn.status === "inProgress") {
          turn.status = "interrupted";
          turn.interruptionReason = "The local editor service restarted. Send a message to continue.";
          turn.completedAt = Date.now() / 1000;
        }
      }
      entry.thread.status = { type: "idle" };
      this.threads.set(entry.thread.id, entry);
    }
    this.save();
  }

  private save(): void {
    mkdirSync(dirname(this.options.historyPath), { recursive: true });
    const temporary = this.options.historyPath + ".tmp";
    writeFileSync(temporary, JSON.stringify({ version: 1, threads: [...this.threads.values()] }), { mode: 0o600 });
    renameSync(temporary, this.options.historyPath);
  }

  private thread(id: string): SavedThread {
    const entry = this.threads.get(id);
    if (!entry || entry.archived) throw new Error("Conversation not found in this project and scene.");
    return entry;
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.options.onEvent({ kind: "notification", method, params, emittedAtMs: Date.now() });
  }

  private async connect(): Promise<acp.ClientConnection> {
    if (this.connection && !this.connection.signal.aborted) return this.connection;
    if (this.connecting) return this.connecting;
    this.connecting = this.startProcess();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private async startProcess(): Promise<acp.ClientConnection> {
    const config = this.options.configuration;
    const invocation = acpInvocation(this.options.provider, config);
    const child = this.options.launch(invocation.command, invocation.args, {
      cwd: this.options.cwd,
      env: { ...this.options.env, ...config.env, CADGROUND_ACP_PROJECT_ROOT: this.options.cwd },
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32", shell: invocation.shell,
    });
    this.child = child;
    const connection = acp.client({ name: "cadground" })
      .onNotification(acp.methods.client.session.update, ({ params }) => this.receive(params))
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) => this.approve(params, signal))
      .connect(acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>));
    child.stderr!.on("data", (data: Buffer) => console.error(`[${chatProviders[this.options.provider]}] ${data.toString().trimEnd()}`));
    child.once("error", (error) => {
      connection.close(this.options.provider === "claude"
        ? new Error(`${error.message}. ${CLAUDE_SETUP_HELP}`, { cause: error }) : error);
      if (this.child === child) {
        this.child = undefined;
      }
    });
    child.once("exit", (code, signal) => {
      connection.close(new Error(`${chatProviders[this.options.provider]} exited (${signal ?? code}). See the local server log.${this.options.provider === "claude" ? ` ${CLAUDE_SETUP_HELP}` : ""}`));
      this.killProcessTree(child);
      if (this.child === child) {
        this.child = undefined;
        this.connection = undefined;
        this.loaded.clear();
      }
    });
    try {
      const initialized = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "cadground", version: "0.1.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, { cancellationSignal: AbortSignal.timeout(120_000), stopWaitingOnCancel: true });
      this.capabilities = initialized.agentCapabilities;
      this.connection = connection;
      this.options.onEvent({ kind: "status", status: "ready" });
      return connection;
    } catch (error) {
      connection.close(error);
      this.killProcessTree(child);
      throw error;
    }
  }

  private mcpServers(): acp.McpServer[] {
    const env = this.options.env;
    const root = env.CADGROUND_MCP_ROOT!;
    const names = ["CADGROUND_LOCAL_MODE", "CADGROUND_DATA_DIR", "CADGROUND_POISSON_PYTHON", "CADGROUND_RECONSTRUCTION_PYTHON", "CADGROUND_POLYFIT_BINARY", "CADGROUND_WORKSPACE_ROOT", "CADGROUND_HUB_PORT", "CADGROUND_WORKSPACE_ID", "CADGROUND_SCENE_ID"];
    return [{ name: "cadground", command: process.execPath,
      args: nodeScriptArgs("src/mcp/server", root),
      env: names.filter(name => env[name] !== undefined).map(name => ({ name, value: env[name]! })),
    }];
  }

  private async ensureSession(entry: SavedThread): Promise<void> {
    let pending = this.loading.get(entry.thread.id);
    if (!pending) {
      pending = this.loadSession(entry);
      this.loading.set(entry.thread.id, pending);
    }
    try {
      await pending;
    } finally {
      if (this.loading.get(entry.thread.id) === pending) this.loading.delete(entry.thread.id);
    }
  }

  private async loadSession(entry: SavedThread): Promise<void> {
    const connection = await this.connect();
    if (entry.sessionId && this.loaded.has(entry.sessionId)) return;
    const params = { cwd: this.options.cwd, mcpServers: this.mcpServers() };
    if (entry.sessionId) {
      if (!this.capabilities?.loadSession) throw new Error("This harness cannot restore its native session. Start a new conversation.");
      const response = await connection.agent.request(acp.methods.agent.session.load, { ...params, sessionId: entry.sessionId },
        { cancellationSignal: AbortSignal.timeout(120_000), stopWaitingOnCancel: true });
      entry.configOptions = response.configOptions ?? [];
    } else {
      const response = await connection.agent.request<acp.NewSessionResponse>(acp.methods.agent.session.new, params,
        { cancellationSignal: AbortSignal.timeout(120_000), stopWaitingOnCancel: true });
      entry.sessionId = response.sessionId;
      entry.configOptions = response.configOptions ?? [];
    }
    if (!entry.defaultSettings) {
      const model = entry.configOptions.find(option => option.category === "model")?.currentValue;
      const effort = entry.configOptions.find(option => option.category === "thought_level")?.currentValue;
      entry.defaultSettings = { model: typeof model === "string" ? model : undefined, effort: typeof effort === "string" ? effort : undefined };
    }
    this.loaded.add(entry.sessionId!);
    this.save();
  }

  private async newDraft(): Promise<SavedThread> {
    if (this.draft) return this.draft;
    if (this.draftLoading) return this.draftLoading;
    this.draftLoading = (async () => {
      const now = Date.now() / 1000;
      const entry: SavedThread = { thread: { id: randomUUID(), preview: "", name: null,
        cwd: this.options.cwd, source: this.options.provider, threadSource: `cadground:${this.options.provider}`,
        createdAt: now, updatedAt: now, status: { type: "idle" }, turns: [] } };
      await this.ensureSession(entry);
      this.draft = entry;
      return entry;
    })();
    try { return await this.draftLoading; } finally { this.draftLoading = undefined; }
  }

  async modelOptions(threadId?: string): Promise<ChatModelOptions> {
    const entry = threadId ? this.thread(threadId) : await this.newDraft();
    await this.ensureSession(entry);
    const model = entry.configOptions?.find(option => option.category === "model");
    const effort = entry.configOptions?.find(option => option.category === "thought_level");
    const values = (option?: acp.SessionConfigOption) => option?.type === "select"
      ? option.options.flatMap(item => "options" in item ? item.options : [item]) : [];
    const efforts = values(effort).map(item => item.value);
    const configuredEffort = this.options.configuration.effort ?? entry.defaultSettings?.effort;
    const models = values(model).map(item => ({ value: item.value, name: item.name, efforts,
      defaultEffort: configuredEffort && efforts.includes(configuredEffort) ? configuredEffort : undefined }));
    return {
      defaultModel: models.find(item => item.value === this.options.configuration.model)?.value ?? entry.defaultSettings?.model,
      model: entry.thread.settings?.model ?? this.options.configuration.model ?? (typeof model?.currentValue === "string" ? model.currentValue : undefined),
      effort: entry.thread.settings?.effort ?? this.options.configuration.effort ?? (typeof effort?.currentValue === "string" ? effort.currentValue : undefined),
      models,
      efforts,
    };
  }

  async request<T>(method: string, value: unknown = {}): Promise<T> {
    const params = value as { threadId: string; turnId: string; input: CodexTurnInput[]; developerInstructions: string; searchTerm?: string } & ChatSettings;
    let result: unknown;
    switch (method) {
      case "thread/list": {
        const search = params.searchTerm?.toLowerCase() ?? "";
        result = { data: [...this.threads.values()].filter(entry => !entry.archived &&
          `${entry.thread.name ?? ""} ${entry.thread.preview}`.toLowerCase().includes(search))
          .map(entry => entry.thread).sort((a, b) => b.updatedAt - a.updatedAt), nextCursor: null };
        break;
      }
      case "thread/start": {
        const entry = await this.newDraft();
        this.draft = undefined;
        this.threads.set(entry.thread.id, entry);
        this.instructions.set(entry.thread.id, params.developerInstructions);
        this.save();
        result = { thread: entry.thread };
        break;
      }
      case "thread/read": result = { thread: this.thread(params.threadId).thread }; break;
      case "thread/resume":
        this.instructions.set(params.threadId, params.developerInstructions);
        result = { thread: this.thread(params.threadId).thread };
        break;
      case "thread/inject_items": {
        this.thread(params.threadId);
        const items = (value as { items: Array<{ role: string; content: Array<{ text?: string }> }> }).items;
        const text = items.filter(item => item.role === "developer").flatMap(item => item.content.map(part => part.text ?? "")).join("\n");
        if (text) this.instructions.set(params.threadId, text);
        result = {};
        break;
      }
      case "thread/archive":
        if (this.active.has(params.threadId)) throw new Error("Stop this task before archiving its conversation.");
        this.thread(params.threadId).archived = true;
        this.save();
        result = {};
        break;
      case "turn/start": result = { turn: this.startTurn(params.threadId, params.input, { model: params.model, effort: params.effort, modelMode: params.modelMode }) }; break;
      case "turn/interrupt": await this.interrupt(params.threadId, params.turnId); result = {}; break;
      default: throw new Error(`Unsupported ACP chat operation: ${method}`);
    }
    return structuredClone(result) as T;
  }

  private startTurn(threadId: string, input: CodexTurnInput[], settings: ChatSettings): CodexTurn {
    if (this.active.has(threadId)) throw new Error("This conversation already has an active task.");
    const entry = this.thread(threadId);
    const startedAtMs = Date.now();
    const turn: CodexTurn = { id: randomUUID(), items: [{ type: "userMessage", id: randomUUID(), content: input, startedAtMs }],
      status: "inProgress", error: null, startedAt: startedAtMs / 1000, completedAt: null, durationMs: null };
    entry.thread.turns.push(turn);
    entry.thread.preview ||= input.filter(item => item.type === "text").map(item => item.text).join(" ").slice(0, 160);
    entry.thread.status = { type: "active" };
    entry.thread.updatedAt = turn.startedAt!;
    entry.thread.settings = settings.modelMode === "auto" ? { ...settings,
      model: settings.model ?? entry.defaultSettings?.model, effort: settings.effort ?? entry.defaultSettings?.effort } : {
      model: settings.model ?? entry.thread.settings?.model ?? this.options.configuration.model,
      effort: settings.effort ?? entry.thread.settings?.effort ?? this.options.configuration.effort,
    };
    this.save();
    const active: ActiveTurn = { turn, stopped: false, done: Promise.resolve() };
    this.active.set(threadId, active);
    this.notify("turn/started", { threadId, turn });
    active.done = Promise.resolve().then(() => this.run(entry, active, input));
    void active.done.catch((error: unknown) => {
      console.error("[ACP] Could not save task history", error);
      this.options.onEvent({ kind: "status", status: "error", message: "Task history could not be saved. Check the local server log." });
    });
    return turn;
  }

  private async run(entry: SavedThread, active: ActiveTurn, input: CodexTurnInput[]): Promise<void> {
    const threadId = entry.thread.id;
    try {
      await this.ensureSession(entry);
      const agent = this.connection!.agent;
      const sessionId = entry.sessionId!;
      for (const [category, value] of [["model", entry.thread.settings?.model], ["thought_level", entry.thread.settings?.effort]]) {
        if (!value) continue;
        const option = entry.configOptions?.find(item => item.category === category);
        if (!option) throw new Error(`This harness does not advertise a ${category} setting. Configure it in the native CLI.`);
        if (option.currentValue !== value) {
          const changed = await agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: option.id, value });
          entry.configOptions = changed.configOptions;
        }
      }
      if (active.stopped) return;
      const prompt: acp.ContentBlock[] = [{ type: "text", text: this.instructions.get(threadId)! }];
      for (const item of input) {
        if (item.type === "text") prompt.push({ type: "text", text: item.text });
        else {
          if (!this.capabilities?.promptCapabilities?.image) throw new Error("This harness does not support image attachments.");
          const mimeType = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" } as Record<string, string>)[extname(item.path).toLowerCase()];
          if (!mimeType) throw new Error("Image attachments must be PNG, JPEG or WebP.");
          prompt.push({ type: "image", mimeType, data: readFileSync(item.path).toString("base64") });
        }
      }
      const response = await agent.request(acp.methods.agent.session.prompt, { sessionId, prompt });
      active.turn.status = response.stopReason === "cancelled" ? "interrupted" : "completed";
      if (response.stopReason !== "end_turn" && response.stopReason !== "cancelled") {
        throw new Error(`The harness stopped with ${response.stopReason}. Review its response and retry.`);
      }
      if (response.stopReason === "end_turn" && active.turn.items.every(item => item.type === "userMessage")) {
        throw new Error("The harness ended without a response or tool activity. Check its native logs and model configuration, then retry.");
      }
    } catch (error) {
      if (!active.stopped) {
        const data = error instanceof acp.RequestError ? error.data as { details?: unknown } | undefined : undefined;
        const detail = typeof data?.details === "string" ? `: ${data.details}` : "";
        const message = `${chatProviders[this.options.provider]}${entry.thread.settings?.model ? ` · ${entry.thread.settings.model}` : ""}: ${error instanceof Error ? error.message : String(error)}${detail}`;
        console.error("[ACP] Task failed", error);
        active.turn.status = "failed";
        active.turn.error = { message };
      }
    } finally {
      if (active.stopped) active.turn.status = "interrupted";
      active.turn.completedAt = Date.now() / 1000;
      active.turn.durationMs = (active.turn.completedAt - active.turn.startedAt!) * 1000;
      entry.thread.status = { type: "idle" };
      entry.thread.updatedAt = active.turn.completedAt;
      this.active.delete(threadId);
      this.save();
      this.notify("turn/completed", { threadId, turn: active.turn });
    }
  }

  private receive(params: acp.SessionNotification): void {
    if (!this.loaded.has(params.sessionId)) return;
    const entry = [...this.threads.values()].find(item => item.sessionId === params.sessionId) ?? (this.draft?.sessionId === params.sessionId ? this.draft : undefined);
    if (!entry) return; // Session/load replays native history before it returns; saved UI history already contains it.
    const update = params.update;
    if (update.sessionUpdate === "config_option_update") {
      entry.configOptions = update.configOptions;
      this.save();
      return;
    }
    const active = this.active.get(entry.thread.id);
    if (!active) return;
    const threadId = entry.thread.id;
    const turnId = active.turn.id;
    const publish = (item: CodexThreadItem) => this.notify("item/completed", { threadId, turnId, item });
    if ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && update.content.type === "text") {
      const thought = update.sessionUpdate === "agent_thought_chunk";
      const key = thought ? "thoughtId" : "messageId";
      active[key] ??= randomUUID();
      let item = active.turn.items.find(item => item.id === active[key]);
      if (!item) {
        item = { id: active[key], type: thought ? "reasoning" : "agentMessage", text: "", startedAtMs: Date.now() };
        active.turn.items.push(item);
      }
      item.text += update.content.text;
      if (thought) item.summary = [item.text!];
      publish(item);
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      active.messageId = undefined;
      active.thoughtId = undefined;
      let item = active.turn.items.find(item => item.id === update.toolCallId);
      if (!item) {
        item = { id: update.toolCallId, type: "mcpToolCall", server: chatProviders[this.options.provider], tool: update.title ?? "Tool" };
        active.turn.items.push(item);
      }
      if (update.title) item.tool = update.title;
      if (update.status) item.status = update.status === "in_progress" || update.status === "pending" ? "inProgress" : update.status;
      if (update.rawInput !== undefined) item.arguments = update.rawInput;
      if (update.rawOutput !== undefined || update.content !== undefined) item.result = update.rawOutput ?? update.content;
      publish(item);
    }
    this.save();
  }

  private approve(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    const entry = [...this.threads.values()].find(item => item.sessionId === params.sessionId);
    const active = entry && this.active.get(entry.thread.id);
    if (!entry || !active || active.stopped || signal.aborted) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const requestId = randomUUID();
    return new Promise(resolvePermission => {
      const abort = () => finish({ outcome: { outcome: "cancelled" } });
      const finish = (result: acp.RequestPermissionResponse) => {
        signal.removeEventListener("abort", abort);
        this.approvals.delete(requestId);
        this.notify("serverRequest/resolved", { threadId: entry.thread.id, requestId });
        resolvePermission(result);
      };
      this.approvals.set(requestId, { threadId: entry.thread.id, options: params.options, finish });
      signal.addEventListener("abort", abort, { once: true });
      const tool = active.turn.items.find(item => item.id === params.toolCall.toolCallId);
      this.options.onEvent({ kind: "request", requestId, method: "item/tool/requestApproval", params: {
        threadId: entry.thread.id, turnId: active.turn.id, reason: params.toolCall.title ?? "The harness requests permission.",
        tool: params.toolCall.title,
        input: params.toolCall.rawInput ?? tool?.arguments ?? params.toolCall.content ?? tool?.result,
      } });
    });
  }

  async respond(requestId: CodexRequestId, value: unknown): Promise<void> {
    const pending = this.approvals.get(String(requestId));
    if (!pending) throw new Error("This permission request is no longer pending.");
    const kind = (value as { decision?: string }).decision === "accept" ? "allow_once" : "reject_once";
    const option = pending.options.find(option => option.kind === kind);
    if (kind === "allow_once" && !option) throw new Error("The harness did not offer permission for a single action.");
    pending.finish({ outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } });
  }

  private async interrupt(threadId: string, turnId: string): Promise<void> {
    const entry = this.thread(threadId);
    const active = this.active.get(threadId);
    if (!active) {
      if (entry.thread.turns.some(turn => turn.id === turnId && turn.status !== "inProgress")) return;
      throw new Error("Task not found.");
    }
    if (active.turn.id !== turnId) throw new Error("Task ID does not match the active task.");
    active.stopped = true;
    for (const pending of this.approvals.values()) {
      if (pending.threadId === threadId) pending.finish({ outcome: { outcome: "cancelled" } });
    }
    if (entry.sessionId && this.connection && !this.connection.signal.aborted) {
      await this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: entry.sessionId });
    }
    const timer = setTimeout(() => {
      console.error("[ACP] Cancellation timed out; closing the native process.");
      this.connection?.close(new Error("Task stopped."));
      if (this.child) this.killProcessTree(this.child);
    }, 8_000);
    try { await active.done; } finally { clearTimeout(timer); }
  }

  async stop(_force = false): Promise<void> {
    await Promise.all([...this.active].map(([threadId, active]) => this.interrupt(threadId, active.turn.id)));
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolveExit => {
        const timer = setTimeout(() => this.killProcessTree(child), 3_000);
        child.once("exit", () => { clearTimeout(timer); resolveExit(); });
        if (process.platform === "win32") {
          this.killProcessTree(child);
        } else {
          child.kill("SIGTERM");
        }
      });
    }
    this.connection?.close();
    this.connection = undefined;
    this.loaded.clear();
    this.draft = undefined;
  }

  private killProcessTree(child: ChildProcess): void {
    if (process.platform === "win32") {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const result = spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, encoding: "utf8" });
        if (result.error || result.status !== 0) {
          console.error("[ACP] Could not terminate the harness process tree", result.error ?? result.stderr);
          child.kill("SIGKILL");
        }
      }
      return;
    }
    if (!child.pid) return; // Failed spawn has no process group.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  async stopAfterBrowserDisconnect(): Promise<void> { await this.stop(); }
  async beginAuthorizedTask(_token: string): Promise<void> { throw new Error("ACP harnesses are only available in local mode."); }
}
