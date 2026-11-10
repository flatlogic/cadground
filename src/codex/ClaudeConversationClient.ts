import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import { query, type Options as ClaudeOptions, type PermissionResult, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeOptions, claudeSceneServer } from "./claudeLocal";
import type { ChatSettings, ChatModelOptions } from "./chatProviders";
import type { CodexRequestId, CodexStreamEvent, CodexThread, CodexThreadItem, CodexTurn, CodexTurnInput } from "./types";

interface Options {
  cwd: string;
  env: NodeJS.ProcessEnv;
  defaults?: ChatSettings;
  historyPath: string;
  onEvent: (event: CodexStreamEvent) => void;
}

interface SavedThread {
  thread: CodexThread;
  sessionId?: string;
  archived?: boolean;
}

interface ActiveTurn {
  turn: CodexTurn;
  session?: Query;
  stopped: boolean;
  done: Promise<void>;
}

// Adapts Claude's SDK stream to the existing chat protocol so both providers
// share the browser-disconnect journal, approvals and chat rendering.
export class ClaudeConversationClient {
  private readonly threads = new Map<string, SavedThread>();
  private readonly instructions = new Map<string, string>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly approvals = new Map<string, { threadId: string; tool: string; resolve: (result: PermissionResult) => void; input: Record<string, unknown> }>();

  constructor(private readonly options: Options) {
    if (options.env.CADGROUND_LOCAL_MODE !== "1") throw new Error("Claude Code is only available in local mode.");
    let saved: string;
    try {
      saved = readFileSync(options.historyPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const data = JSON.parse(saved) as { version: number; threads: SavedThread[] };
    if (data.version !== 1 || !Array.isArray(data.threads)) throw new Error("Invalid Claude conversation history.");
    for (const entry of data.threads) {
      for (const turn of entry.thread.turns) {
        if (turn.status === "inProgress") {
          turn.status = "interrupted";
          turn.interruptionReason = "Claude Code stopped when the local editor service restarted. Send a message to continue.";
          turn.completedAt = Date.now() / 1000;
        }
      }
      entry.thread.status = { type: "idle" };
      this.threads.set(entry.thread.id, entry);
    }
    this.save();
  }

  async request<T>(method: string, value: unknown = {}): Promise<T> {
    const params = value as { threadId: string; turnId: string; input: CodexTurnInput[]; developerInstructions: string; searchTerm?: string } & ChatSettings;
    let result: unknown;
    switch (method) {
      case "thread/list": {
        const search = params.searchTerm?.toLowerCase() ?? "";
        result = { data: [...this.threads.values()].filter((entry) => !entry.archived &&
          `${entry.thread.name ?? ""} ${entry.thread.preview}`.toLowerCase().includes(search))
          .map((entry) => entry.thread).sort((a, b) => b.updatedAt - a.updatedAt), nextCursor: null };
        break;
      }
      case "thread/start": {
        const now = Date.now() / 1000;
        const thread: CodexThread = { id: randomUUID(), preview: "", name: null, cwd: this.options.cwd,
          source: "claude", threadSource: "cadground:claude", createdAt: now, updatedAt: now, status: { type: "idle" }, turns: [] };
        this.threads.set(thread.id, { thread });
        this.instructions.set(thread.id, params.developerInstructions);
        this.save();
        result = { thread };
        break;
      }
      case "thread/read": result = { thread: this.thread(params.threadId).thread }; break;
      case "thread/resume":
        this.instructions.set(params.threadId, params.developerInstructions);
        result = { thread: this.thread(params.threadId).thread };
        break;
      case "thread/inject_items":
        // Current scene instructions are supplied on every SDK query, including resumes.
        this.thread(params.threadId);
        result = {};
        break;
      case "thread/archive":
        if (this.active.has(params.threadId)) throw new Error("Stop the Claude task before archiving its conversation.");
        this.thread(params.threadId).archived = true;
        this.save();
        result = {};
        break;
      case "turn/start": result = { turn: this.startTurn(params.threadId, params.input, { model: params.model, effort: params.effort, modelMode: params.modelMode }) }; break;
      case "turn/interrupt":
        await this.interrupt(params.threadId, params.turnId);
        result = {};
        break;
      default: throw new Error(`Unsupported Claude chat operation: ${method}`);
    }
    return structuredClone(result) as T;
  }

  private thread(id: string): SavedThread {
    const entry = this.threads.get(id);
    if (!entry || entry.archived) throw new Error("Claude conversation not found in this scene.");
    return entry;
  }

  private save(): void {
    mkdirSync(dirname(this.options.historyPath), { recursive: true });
    const temporary = `${this.options.historyPath}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, threads: [...this.threads.values()] }));
    renameSync(temporary, this.options.historyPath);
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.options.onEvent({ kind: "notification", method, params, emittedAtMs: Date.now() });
  }

  private startTurn(threadId: string, input: CodexTurnInput[], settings: ChatSettings): CodexTurn {
    if (this.active.has(threadId)) throw new Error("This Claude conversation already has an active task.");
    const entry = this.thread(threadId);
    entry.thread.settings = settings.modelMode === "auto" ? { ...settings } : { model: settings.model ?? entry.thread.settings?.model ?? this.options.defaults?.model ?? this.options.env.CADGROUND_CLAUDE_MODEL,
      effort: settings.effort ?? entry.thread.settings?.effort ?? this.options.defaults?.effort };
    const turn: CodexTurn = { id: randomUUID(), items: [{ type: "userMessage", id: randomUUID(), content: input }],
      status: "inProgress", error: null, startedAt: Date.now() / 1000, completedAt: null, durationMs: null };
    entry.thread.turns.push(turn);
    entry.thread.preview ||= input.filter((item) => item.type === "text").map((item) => item.text).join(" ").slice(0, 160);
    entry.thread.updatedAt = turn.startedAt!;
    entry.thread.status = { type: "active" };
    this.save();
    const active: ActiveTurn = { turn, stopped: false, done: Promise.resolve() };
    this.active.set(threadId, active);
    this.notify("turn/started", { threadId, turn });
    // Defer execution until the caller has registered the new turn in its journal.
    active.done = Promise.resolve().then(() => this.run(entry, active, input));
    void active.done.catch((error: unknown) => {
      console.error("[Claude Code] Could not finalize task history", error);
      this.options.onEvent({ kind: "status", status: "error", message: "Claude task history could not be saved. Check the local server log." });
    });
    return turn;
  }

  private async run(entry: SavedThread, active: ActiveTurn, input: CodexTurnInput[]): Promise<void> {
    const threadId = entry.thread.id;
    const turn = active.turn;
    let promptAuthorized = false;
    let releasePrompt!: () => void;
    const gate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    try {
      if (active.stopped) return;
      this.options.onEvent({ kind: "status", status: "connecting" });
      const content: SDKUserMessage["message"]["content"] = input.map((item) => {
        if (item.type === "text") return { type: "text" as const, text: item.text };
        const types: Record<string, "image/jpeg" | "image/png" | "image/webp"> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
        const media_type = types[extname(item.path).toLowerCase()];
        if (!media_type) throw new Error("Claude image attachment must be JPEG, PNG or WebP.");
        return { type: "image" as const, source: { type: "base64" as const, media_type, data: readFileSync(item.path).toString("base64") } };
      });
      const session = query({
        prompt: (async function* () {
          await gate;
          if (promptAuthorized && !active.stopped) yield { type: "user" as const, session_id: entry.sessionId ?? "", parent_tool_use_id: null, message: { role: "user" as const, content } };
        })(),
        options: {
          ...claudeOptions(this.options.env, this.options.cwd),
          ...(entry.sessionId ? { resume: entry.sessionId } : {}),
          model: entry.thread.settings?.model,
          effort: entry.thread.settings?.effort as ClaudeOptions["effort"],
          includePartialMessages: true,
          systemPrompt: { type: "preset", preset: "claude_code", append: `${this.instructions.get(threadId)!}\nRead the CADground skill at ${this.options.env.CADGROUND_MCP_ROOT}/.agents/skills/cadground/SKILL.md before scene reconstruction.` },
          mcpServers: { cadground: claudeSceneServer(this.options.env) },
          allowedTools: ["mcp__cadground__*", "Read", "Glob", "Grep"],
          canUseTool: (tool, toolInput, context) => this.approve(threadId, turn.id, tool, toolInput, context.signal),
        },
      });
      active.session = session;
      await session.reconnectMcpServer("cadground");
      const servers = await session.mcpServerStatus();
      const cadground = servers.find((server) => server.name === "cadground");
      if (cadground?.status !== "connected") throw new Error(`CADground scene tools failed to connect to Claude (${cadground?.status ?? "missing"}).`);
      if (active.stopped) return;
      promptAuthorized = true;
      releasePrompt();
      let completed = false;
      const blocks = new Map<number, CodexThreadItem>();
      for await (const message of session) {
        if (active.stopped) break;
        if (message.type === "system" && message.subtype === "init") {
          const server = message.mcp_servers.find((item) => item.name === "cadground");
          if (server?.status !== "connected") throw new Error(`CADground scene tools failed to connect to Claude (${server?.status ?? "missing"}).`);
          entry.sessionId = message.session_id;
          this.save();
          this.options.onEvent({ kind: "status", status: "ready" });
        }
        this.receive(message, threadId, turn, blocks);
        if (message.type === "result") {
          completed = true;
          if (message.is_error) throw new Error(message.subtype === "success" ? message.result : message.errors.join("\n"));
          turn.status = "completed";
          break;
        }
      }
      if (!completed && !active.stopped) throw new Error("Claude Code exited before completing the task.");
    } catch (error) {
      if (!active.stopped) {
        console.error("[Claude Code] Task failed", error);
        turn.status = "failed";
        turn.error = { message: error instanceof Error ? error.message : String(error) };
      }
    } finally {
      releasePrompt();
      active.session?.close();
      if (active.stopped) turn.status = "interrupted";
      turn.completedAt = Date.now() / 1000;
      turn.durationMs = (turn.completedAt - turn.startedAt!) * 1000;
      entry.thread.status = { type: "idle" };
      entry.thread.updatedAt = turn.completedAt;
      this.active.delete(threadId);
      this.save();
      this.notify("turn/completed", { threadId, turn });
      if (turn.status === "failed" && this.active.size === 0) this.options.onEvent({ kind: "status", status: "error", message: (turn.error as { message: string }).message });
    }
  }

  private receive(message: SDKMessage, threadId: string, turn: CodexTurn, blocks: Map<number, CodexThreadItem>): void {
    const itemEvent = (item: CodexThreadItem, method = "item/completed") => this.notify(method, { threadId, turnId: turn.id, item });
    if (message.type === "stream_event" && !message.parent_tool_use_id) {
      const event = message.event;
      if (event.type === "message_start") blocks.clear();
      if (event.type === "content_block_start" && event.content_block.type === "text") {
        const item: CodexThreadItem = { type: "agentMessage", id: randomUUID(), text: event.content_block.text };
        blocks.set(event.index, item);
        turn.items.push(item);
        itemEvent(item, "item/started");
      }
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        const item = blocks.get(event.index);
        if (item) {
          item.text += event.delta.text;
          this.notify("item/agentMessage/delta", { threadId, turnId: turn.id, itemId: item.id, delta: event.delta.text });
        }
      }
      if (event.type === "content_block_stop") {
        const item = blocks.get(event.index);
        if (item) itemEvent(item);
      }
    }
    if (message.type === "assistant" && !message.parent_tool_use_id) {
      for (const [index, block] of message.message.content.entries()) {
        if (block.type === "text" && !blocks.has(index)) {
          const item = { type: "agentMessage", id: `${message.uuid}-${index}`, text: block.text };
          turn.items.push(item);
          itemEvent(item);
        }
        if (block.type === "tool_use") {
          const item: CodexThreadItem = { type: "mcpToolCall", id: block.id, server: "Claude Code", tool: block.name,
            arguments: block.input, status: "inProgress" };
          turn.items.push(item);
          itemEvent(item, "item/started");
        }
      }
      this.save();
    }
    if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_result") continue;
        const item = turn.items.find((candidate) => candidate.id === block.tool_use_id);
        if (item) {
          item.status = block.is_error ? "failed" : "completed";
          item.result = block.content;
          itemEvent(item);
        }
      }
      this.save();
    }
  }

  private approve(threadId: string, turnId: string, tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
    if (signal.aborted) return Promise.resolve({ behavior: "deny", message: "Task stopped." });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const abort = () => finish({ behavior: "deny", message: "Task stopped." });
      const finish = (result: PermissionResult) => {
        signal.removeEventListener("abort", abort);
        this.approvals.delete(requestId);
        this.notify("serverRequest/resolved", { threadId, requestId });
        resolve(result);
      };
      this.approvals.set(requestId, { threadId, tool, resolve: finish, input });
      signal.addEventListener("abort", abort, { once: true });
      if (tool === "AskUserQuestion") {
        const questions = input.questions as Array<{ question: string }>;
        this.options.onEvent({ kind: "request", requestId, method: "item/tool/requestUserInput",
          params: { threadId, turnId, questions: questions.map((question, index) => ({ id: String(index), question: question.question, options: null })) } });
      } else {
        this.options.onEvent({ kind: "request", requestId, method: "item/tool/requestApproval",
          params: { threadId, turnId, reason: `Claude Code wants to use ${tool}.`, tool, input } });
      }
    });
  }

  async respond(requestId: CodexRequestId, value: unknown): Promise<void> {
    const pending = this.approvals.get(String(requestId));
    if (!pending) throw new Error("This Claude approval is no longer pending.");
    if (pending.tool === "AskUserQuestion") {
      const response = value as { answers: Record<string, { answers: string[] }> };
      const questions = pending.input.questions as Array<{ question: string }>;
      const answers = Object.fromEntries(questions.map((question, index) => {
        const answer = response.answers?.[String(index)]?.answers;
        if (!Array.isArray(answer) || !answer.every((text) => typeof text === "string")) throw new Error("Answer every Claude question before continuing.");
        return [question.question, answer.join(", ")];
      }));
      pending.resolve({ behavior: "allow", updatedInput: { ...pending.input, answers } });
      return;
    }
    const decision = (value as { decision?: string }).decision;
    pending.resolve(decision === "accept"
      ? { behavior: "allow", updatedInput: pending.input }
      : { behavior: "deny", message: "The user declined this action." });
  }

  private async interrupt(threadId: string, turnId: string): Promise<void> {
    const active = this.active.get(threadId);
    if (!active) {
      if (this.thread(threadId).thread.turns.some((turn) => turn.id === turnId && turn.status !== "inProgress")) return;
      throw new Error("Claude task not found.");
    }
    if (active.turn.id !== turnId) throw new Error("Claude task ID does not match the active task.");
    active.stopped = true;
    for (const approval of this.approvals.values()) {
      if (approval.threadId === threadId) approval.resolve({ behavior: "deny", message: "Task stopped." });
    }
    active.session?.close();
    await active.done;
  }

  async stop(_force = false): Promise<void> {
    await Promise.all([...this.active].map(([threadId, active]) => this.interrupt(threadId, active.turn.id)));
  }

  async stopAfterBrowserDisconnect(): Promise<void> { await this.stop(); }

  async modelOptions(threadId?: string): Promise<ChatModelOptions> {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const session = query({ prompt: (async function* () { await gate; })(), options: claudeOptions(this.options.env, this.options.cwd) });
    try {
      const configuredEffort = this.options.defaults?.effort;
      const models = (await session.supportedModels()).map(model => {
        const efforts = model.supportedEffortLevels ?? [];
        return { value: model.value, name: model.displayName, efforts,
          defaultEffort: configuredEffort && efforts.some(effort => effort === configuredEffort) ? configuredEffort : undefined };
      });
      const saved = threadId ? this.thread(threadId).thread.settings : undefined;
      const model = saved?.model ?? this.options.defaults?.model ?? this.options.env.CADGROUND_CLAUDE_MODEL;
      const configured = this.options.defaults?.model ?? this.options.env.CADGROUND_CLAUDE_MODEL;
      const defaultModel = models.find(item => item.value === configured)?.value ?? models.find(item => item.value === "default")?.value;
      return { model, defaultModel, effort: saved?.effort ?? this.options.defaults?.effort, models, efforts: models.find(item => item.value === model)?.efforts ?? [] };
    } finally {
      release();
      session.close();
    }
  }

  async beginAuthorizedTask(_token: string): Promise<void> {
    throw new Error("Claude subscription sessions are only available for local development.");
  }
}
