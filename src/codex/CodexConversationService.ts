import { BrowserTaskJournal, BROWSER_DISCONNECT_REASON } from "./BrowserTaskJournal";
import { ChatSubmissions } from "./ChatSubmissions";
import { ChatQuestions, chatQuestionInstructions, type ChatQuestion } from "./ChatQuestions";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CodexAppServerClient } from "./CodexAppServerClient";
import { AcpConversationClient } from "./AcpConversationClient";
import { localChatLaunch } from "./localChatConfig";
import { hostedChatModels, modelUnavailable, type ChatProvider, type ChatSettings, type ChatModelOptions } from "./chatProviders";
import type {
  CodexRequestId,
  CodexStreamEvent,
  CodexThread,
  CodexThreadList,
  CodexTurnInput,
  CodexTurn,
} from "./types";

interface CodexConversationServiceOptions {
  provider?: ChatProvider;
  cwd: string;
  mcpRoot: string;
  workspaceId: string;
  sceneId: string;
  sceneKey: string;
  projectRoot: string;
  model?: string;
  reasoningEffort?: string;
  approvalPolicy?: "on-request" | "never";
  taskStatePath?: string;
  launch: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => ChildProcess;
}

interface ThreadResponse {
  thread: CodexThread;
}

interface TurnResponse {
  turn: CodexTurn;
}

function missingRollout(error: unknown): boolean {
  return error instanceof Error && /rollout at [^\n]+ is empty|no rollout found for thread id/i.test(error.message);
}

const CADGROUND_DEVELOPER_INSTRUCTIONS = (
  workspaceId: string,
  sceneKey: string,
  projectRoot: string,
): string => `
You are CADground AI, the assistant inside CADground. Use this product name
when introducing yourself. Keep user-facing explanations clear and focused on
the scene and the result; tool activity is available separately under Details.

When the user asks how CADground works, explain the relevant features and how
to use them. When you need more detail or the user needs a step-by-step guide,
consult the official documentation at https://cadground.ai/docs/index.html
and link to the relevant page.

This is the current CADground session binding. It supersedes any older
CADground workspace or scene binding recorded earlier in this conversation.
You are running inside CADground workspace "${workspaceId}", scene
"${sceneKey}". The configured CADground MCP server is bound to this exact
workspace-scene pair. For
requests about inspecting, reconstructing, or modifying the scene, use the
CADground skill and its MCP tools directly. Do not inspect or replace the MCP
transport. Preserve observed point-cloud reality and report failures plainly.
Operate CADground only through its MCP tools, never browsers.
After CAD exists, inspect it over the source with take_picture view "all" (or
mesh-cad / points-cad) so gaps and unsupported geometry remain visible.

When the user refers to "here", "this wall", "where I am looking", or another
part of their visible viewport, call get_user_viewpoint before moving any
camera. Use include_picture=true when visual identification is needed. This
returns the actual user viewport, which may be the overview camera rather than
the selected drone camera.

This workspace may contain several independent scenes. Call
get_current_workspace before scene work and verify that its activeSceneKey is
"${sceneKey}". A source may acquire a new scene key when CADground promotes an
upload to a built-in scene; an older key in this conversation is not by itself
evidence of a different point cloud. The current binding and the live
get_current_workspace result are authoritative. Never reuse CAD or coordinates
from a genuinely different scene in the same workspace. Report-only leveling
or alignment is an analysis reference and must not tilt or transform CAD away
from the active point cloud.

The complete user project is at ${projectRoot}. User-provided source files are
under ${projectRoot}/files. You may inspect every file there when it helps answer
the user's request. Put every generated deliverable under ${projectRoot}/outputs
so CADground can make it available in the project. When referring to one of
those files in your response, emit
:codex-file-citation{path="<absolute file path>" purpose="output"}
with the real path. Never cite a path outside this project directory.
`.trim();

export class CodexConversationService {
  private readonly cwd: string;
  private readonly workspaceId: string;
  private readonly sceneId: string;
  private readonly sceneKey: string;
  private readonly projectRoot: string;
  private readonly model?: string;
  private readonly reasoningEffort?: string;
  private readonly provider: ChatProvider;
  private readonly client: CodexAppServerClient | AcpConversationClient;
  private readonly threadSettings = new Map<string, ChatSettings>();
  private readonly unavailableModels = new Set<string>();
  private readonly stopAutomaticTurns = new Map<string, () => void>();
  private modelAccount?: string;
  private readonly local = process.env.CADGROUND_LOCAL_MODE === "1";
  private readonly subscribers = new Set<
    (event: CodexStreamEvent) => void
  >();
  private readonly resumedThreads = new Set<string>();
  private readonly newThreads = new Map<string, CodexThread>();
  private readonly activeTurns = new Map<string, string>();
  private taskGeneration = 0;
  private pendingStarts = 0;
  private browserStopping?: Promise<void>;
  private readonly pendingIntents = new Map<string, string>();
  private readonly completedTurns = new Map<string, CodexTurn>();
  private readonly startingThreads = new Set<string>();
  private readonly stoppingThreads = new Set<string>();
  private taskStateFailure?: Error;
  private readonly approvalPolicy: "on-request" | "never";
  private readonly managed = process.env.CADGROUND_BROWSER_MODE === "managed";
  private readonly journal: BrowserTaskJournal;
  readonly questions: ChatQuestions;
  private readonly answeringQuestions = new Map<string, Promise<{ question: ChatQuestion; needsTurn: boolean }>>();
  private readonly drainingAnswers = new Set<string>();
  readonly submissions: ChatSubmissions;
  private statusEvent: CodexStreamEvent = {
    kind: "status",
    status: "stopped",
  };

  constructor(options: CodexConversationServiceOptions) {
    this.approvalPolicy = options.approvalPolicy ?? "on-request";
    this.journal = new BrowserTaskJournal(options.taskStatePath, this.managed);
    this.questions = new ChatQuestions(options.taskStatePath && join(dirname(options.taskStatePath), "questions.json"));
    this.submissions = new ChatSubmissions(options.taskStatePath && join(dirname(options.taskStatePath), "submissions"));
    this.cwd = options.cwd;
    this.workspaceId = options.workspaceId;
    this.sceneId = options.sceneId;
    this.sceneKey = options.sceneKey;
    this.projectRoot = options.projectRoot;
    this.provider = options.provider ?? "codex";
    const configuration = localChatLaunch(this.provider, process.env);
    this.model = configuration.model ?? (this.provider === "codex" ? options.model : undefined);
    this.reasoningEffort = configuration.effort ?? (this.provider === "codex" ? options.reasoningEffort : undefined);
    const clientOptions = {
      cwd: this.cwd,
      env: {
        ...process.env,
        ...configuration.env,
        ...(this.provider === "codex" && configuration.command ? { CADGROUND_CODEX_COMMAND: configuration.command } : {}),
        CODEX_HOME: process.env.CADGROUND_LOCAL_MODE === "1" ? configuration.env?.CODEX_HOME ?? process.env.CODEX_HOME : join(homedir(), ".codex"),
        CADGROUND_MCP_ROOT: options.mcpRoot,
        CADGROUND_WORKSPACE_ID: this.workspaceId,
        CADGROUND_SCENE_ID: this.sceneId,
      },
      launch: options.launch,
      onEvent: (event: CodexStreamEvent) => this.handleClientEvent(event),
    };
    if (this.provider !== "codex") {
      if (!options.taskStatePath) throw new Error("ACP history requires a project storage path.");
      this.client = new AcpConversationClient({ ...clientOptions, provider: this.provider, configuration,
        historyPath: join(dirname(options.taskStatePath), "conversations.json") });
    } else {
      this.client = new CodexAppServerClient(clientOptions);
    }
  }

  async modelOptions(threadId?: string): Promise<ChatModelOptions> {
    if (!this.local) return hostedChatModels(process.env);
    if (this.client instanceof AcpConversationClient) {
      return this.client.modelOptions(threadId);
    }
    type Model = { model: string; displayName: string; isDefault: boolean; defaultReasoningEffort: string;
      supportedReasoningEfforts: Array<{ reasoningEffort: string }> };
    const [catalog, defaults, account] = await Promise.all([
      this.client.request<{ data: Model[]; nextCursor?: string | null }>("model/list", { includeHidden: false, limit: 100 }),
      this.client.request<{ config: { model?: string; model_reasoning_effort?: string } }>("config/read", { cwd: this.cwd, includeLayers: false }),
      this.client.request<{ account: unknown }>("account/read", { refreshToken: false }),
    ]);
    const accountKey = JSON.stringify(account.account);
    if (this.modelAccount !== accountKey) {
      this.unavailableModels.clear();
      this.modelAccount = accountKey;
    }
    let cursor = catalog.nextCursor;
    while (cursor) {
      const page = await this.client.request<{ data: Model[]; nextCursor?: string | null }>("model/list", { includeHidden: false, limit: 100, cursor });
      catalog.data.push(...page.data);
      cursor = page.nextCursor;
    }
    const available = catalog.data.filter(item => !this.unavailableModels.has(item.model));
    const configured = this.model ?? "gpt-6.3-astra";
    const recommended = available.find(item => item.model === configured)
      ?? available.find(item => item.model === defaults.config.model)
      ?? available.find(item => item.isDefault) ?? available[0];
    const settings = threadId ? this.threadSettings.get(threadId) : undefined;
    const selected = available.find(item => item.model === settings?.model) ?? recommended;
    const configuredEffort = this.reasoningEffort ?? defaults.config.model_reasoning_effort;
    const models = available.map(item => {
      const efforts = item.supportedReasoningEfforts.map(effort => effort.reasoningEffort);
      return { value: item.model, name: item.displayName, efforts,
        defaultEffort: configuredEffort && efforts.includes(configuredEffort) ? configuredEffort : item.defaultReasoningEffort };
    });
    const efforts = models.find(item => item.value === selected?.model)?.efforts ?? [];
    const effort = settings?.effort ?? this.reasoningEffort ?? defaults.config.model_reasoning_effort;
    return { model: selected?.model, defaultModel: recommended?.model,
      effort: effort && efforts.includes(effort) ? effort : selected?.defaultReasoningEffort,
      models, efforts, warning: configured && !available.some(item => item.model === configured)
        ? `Configured model ${configured} is unavailable. Automatic uses ${recommended?.displayName ?? "the harness default"}.` : undefined };
  }

  private async resolveSettings(settings: ChatSettings, threadId?: string): Promise<ChatSettings> {
    if (!this.local) {
      const options = hostedChatModels(process.env);
      const model = settings.modelMode === "auto" || !settings.model ? options.defaultModel : settings.model;
      if (settings.modelMode === "custom" || !options.models.some(item => item.value === model && !item.disabledReason)) {
        throw new Error("This model is not included in your plan. Astra requires Pro.");
      }
      return { model, effort: this.reasoningEffort };
    }
    if (settings.modelMode === "custom" && settings.model) return settings;
    const options = await this.modelOptions(threadId);
    const automatic = settings.modelMode === "auto" || !settings.model;
    const model = automatic ? options.defaultModel : settings.model;
    const entry = options.models.find(item => item.value === model);
    if (!automatic && !entry) {
      throw new Error(`Model ${model} is unavailable for ${this.provider}. Choose Automatic or select a model from the list.`);
    }
    if (this.provider === "codex" && !entry) {
      throw new Error("Codex returned no available models. Check your Codex login and try again.");
    }
    return { model, modelMode: automatic ? "auto" : undefined,
      effort: settings.effort && (entry?.efforts ?? options.efforts).includes(settings.effort) ? settings.effort : entry?.defaultEffort };
  }

  subscribe(listener: (event: CodexStreamEvent) => void): () => void {
    this.subscribers.add(listener);
    listener(this.statusEvent);
    for (const question of this.questions.all()) listener(this.questionEvent(question));
    return () => this.subscribers.delete(listener);
  }

  get hasActiveTurns(): boolean {
    return this.pendingStarts > 0 || this.activeTurns.size > 0 || this.stoppingThreads.size > 0;
  }

  async listThreads(searchTerm?: string): Promise<CodexThreadList> {
    const result = await this.client.request<CodexThreadList>("thread/list", {
      limit: 100,
      sortKey: "updated_at",
      sortDirection: "desc",
      sourceKinds: ["appServer", "exec", "vscode", "cli"],
      cwd: this.cwd,
      // Local Codex already indexes new threads. Scanning every personal rollout
      // on Windows can take minutes and leave the conversation list stale.
      ...(process.env.CADGROUND_LOCAL_MODE === "1" ? { useStateDbOnly: true } : {}),
      ...(searchTerm ? { searchTerm } : {}),
    });
    const data = await Promise.all(result.data.map((thread) =>
      this.journal.hasInterrupted(thread.id) && !this.activeTurns.has(thread.id) && !this.pendingIntents.has(thread.id)
        ? this.readThread(thread.id) : this.journal.overlay(thread)));
    for (const saved of this.submissions.recoverableThreads()) {
      if (data.some(t => t.id === saved.id)) continue;
      if (searchTerm && ![saved.preview, saved.name].some(s => s?.toLowerCase().includes(searchTerm.toLowerCase()))) continue;
      if (result.nextCursor && result.data.length && saved.updatedAt < result.data[result.data.length - 1]!.updatedAt) continue;
      try {
        // An early crash can leave a readable task_started record without user input.
        // Keep normal readable chats subject to the provider's archive and search filters.
        const response = await this.client.request<ThreadResponse>("thread/read", { threadId: saved.id, includeTurns: true });
        const hasInput = response.thread.turns.some(turn =>
          turn.items.some(item => item.type === "userMessage" && item.content?.length));
        if (!hasInput) {
          const recovered = await this.readThread(saved.id);
          data.push({ ...recovered, preview: recovered.preview || saved.preview });
        }
      } catch (error) {
        if (!missingRollout(error)) throw error;
        data.push(this.submissions.restore(saved));
      }
    }
    return { ...result, data: data.sort((a, b) => b.updatedAt - a.updatedAt) };
  }

  async startThread(settings: ChatSettings = {}): Promise<CodexThread> {
    this.assertBrowserReady();
    const generation = this.taskGeneration;
    this.pendingStarts++;
    try {
      const resolved = await this.resolveSettings(settings);
      if (generation !== this.taskGeneration) throw new Error("The AI task stopped while loading model settings.");
      return await this.startThreadNow(resolved);
    } finally {
      this.pendingStarts--;
    }
  }

  private async startThreadNow(settings: ChatSettings): Promise<CodexThread> {
    const generation = this.taskGeneration;
    const response = await this.client.request<ThreadResponse>(
      "thread/start",
      {
        model: settings.model ?? this.model,
        effort: settings.effort ?? this.reasoningEffort,
        cwd: this.cwd,
        approvalPolicy: this.approvalPolicy,
        sandbox: "danger-full-access",
        serviceName: "CADground",
        // Our thread reader needs full history; the pinned CLI cannot list
        // turns from a newly started paginated thread.
        historyMode: "legacy",
        developerInstructions: CADGROUND_DEVELOPER_INSTRUCTIONS(
          this.workspaceId,
          this.sceneKey,
          this.projectRoot,
        ),
        threadSource: `cadground:${this.workspaceId}:${this.sceneId}`,
      },
    );
    if (generation !== this.taskGeneration) throw new Error("The Pro AI task changed while its conversation was starting.");
    this.resumedThreads.add(response.thread.id);
    this.threadSettings.set(response.thread.id, settings);
    this.newThreads.set(response.thread.id, structuredClone(response.thread));
    return response.thread;
  }

  async readThread(threadId: string): Promise<CodexThread> {
    // Before its first message a legacy thread has no persisted history yet.
    const fresh = this.newThreads.get(threadId);
    if (fresh && this.resumedThreads.has(threadId)) {
      return { ...this.submissions.restore(this.journal.overlay(structuredClone(fresh)), this.activeTurns.get(threadId)), questions: this.questions.all(threadId) };
    }
    try {
      const response = await this.client.request<ThreadResponse>("thread/read", { threadId, includeTurns: true });
      return { ...this.submissions.restore(this.journal.overlay(response.thread), this.activeTurns.get(threadId)), questions: this.questions.all(threadId) };
    } catch (error) {
      const saved = this.submissions.recoverableThreads().find(thread => thread.id === threadId);
      if (!saved || !missingRollout(error)) throw error;
      return { ...this.submissions.restore(saved), questions: this.questions.all(threadId) };
    }
  }

  private async resumeThread(threadId: string, settings: ChatSettings): Promise<void> {
    const generation = this.taskGeneration;
    if (this.resumedThreads.has(threadId)) {
      if (this.newThreads.has(threadId)) await this.injectQuestionInstructions(threadId);
      return;
    }
    await this.client.request<ThreadResponse>(
      "thread/resume",
      {
        threadId,
        model: settings.model ?? this.model,
        effort: settings.effort ?? this.reasoningEffort,
        cwd: this.cwd,
        approvalPolicy: this.approvalPolicy,
        sandbox: "danger-full-access",
        developerInstructions: CADGROUND_DEVELOPER_INSTRUCTIONS(
          this.workspaceId,
          this.sceneKey,
          this.projectRoot,
        ),
      },
    );
    if (generation !== this.taskGeneration) throw new Error("The Pro AI task changed while its conversation was resuming.");
    await this.client.request("thread/inject_items", {
      threadId,
      items: [
        {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: CADGROUND_DEVELOPER_INSTRUCTIONS(
                this.workspaceId,
                this.sceneKey,
                this.projectRoot,
              ) + "\n\n" + chatQuestionInstructions(`${this.provider}:${threadId}`),
            },
          ],
        },
      ],
    });
    if (generation !== this.taskGeneration) throw new Error("The Pro AI task changed while its conversation was resuming.");
    this.resumedThreads.add(threadId);
  }

  private async injectQuestionInstructions(threadId: string): Promise<void> {
    await this.client.request("thread/inject_items", { threadId, items: [{ type: "message", role: "developer",
      content: [{ type: "input_text", text: CADGROUND_DEVELOPER_INSTRUCTIONS(this.workspaceId, this.sceneKey, this.projectRoot) +
        "\n\n" + chatQuestionInstructions(`${this.provider}:${threadId}`) }] }] });
  }

  askQuestion(threadId: string, input: unknown): { questionId: string; status: "pending"; message: string } {
    const turnId = this.activeTurns.get(threadId);
    if (!turnId) throw new Error("ask_question requires the conversation_id of an active CADground chat task.");
    const question = this.questions.create(threadId, turnId, input);
    this.publish(this.questionEvent(question));
    return { questionId: question.id, status: "pending", message: "Question displayed. No answer has been given. Continue independent work; the answer will arrive as a user message in this conversation." };
  }

  private questionEvent(question: ChatQuestion): CodexStreamEvent {
    return { kind: "notification", method: "cadground/question", params: { threadId: question.threadId, question } };
  }

  questionDelivered(id: string): ChatQuestion {
    const previous = this.questions.get(id);
    if (!previous) throw new Error("Question not found.");
    const question = this.questions.save({ ...previous, delivery: "delivered", error: undefined });
    this.publish(this.questionEvent(question));
    return question;
  }

  questionFailed(id: string, error: unknown): void {
    const previous = this.questions.get(id);
    if (!previous) throw new Error("Question not found.");
    if (previous.delivery === "delivered") return;
    const question = this.questions.save({ ...previous, delivery: "failed", error: error instanceof Error ? error.message : String(error) });
    this.publish(this.questionEvent(question));
  }

  async answerQuestion(id: string, answer: unknown): Promise<{ question: ChatQuestion; needsTurn: boolean }> {
    this.assertBrowserReady();
    const question = this.questions.answer(id, answer);
    const pending = this.answeringQuestions.get(id);
    if (pending) return pending;
    if (question.delivery === "delivered") return { question, needsTurn: false };
    const sending = this.deliverQuestionAnswer(question);
    this.answeringQuestions.set(id, sending);
    try { return await sending; }
    finally { this.answeringQuestions.delete(id); }
  }

  private async deliverQuestionAnswer(question: ChatQuestion): Promise<{ question: ChatQuestion; needsTurn: boolean }> {
    const message = this.questions.message(question.id, question.threadId);
    try {
      if (question.delivery === "failed") {
        const history = await this.readThread(question.threadId);
        if (history.turns.some(turn => turn.items.some(item => item.type === "userMessage" && Array.isArray(item.content) &&
          item.content.some(part => typeof part !== "string" && part.type === "text" && part.text === message)))) {
          return { question: this.questionDelivered(question.id), needsTurn: false };
        }
      }
      const turnId = this.activeTurns.get(question.threadId);
      if (!turnId || this.provider !== "codex") {
        question = this.questions.save({ ...question, delivery: "queued", error: undefined });
        this.publish(this.questionEvent(question));
        return { question, needsTurn: !turnId };
      }
      question = this.questions.save({ ...question, delivery: "sending", error: undefined });
      this.publish(this.questionEvent(question));
      try {
        await this.client.request("turn/steer", { threadId: question.threadId, expectedTurnId: turnId,
          input: [{ type: "text", text: message, text_elements: [] }] });
      } catch (error) {
        // A successful completion can race the user's click. A rejected steer
        // never starts a fresh task without the normal task authorization path.
        if (error instanceof Error && /no active turn|not active|not in progress|turn.*(?:mismatch|does not match)/i.test(error.message)) {
          question = this.questions.save({ ...question, delivery: "queued" });
          this.publish(this.questionEvent(question));
          return { question, needsTurn: true };
        }
        throw error;
      }
      return { question: this.questionDelivered(question.id), needsTurn: false };
    } catch (error) {
      const failed = this.questions.save({ ...question, delivery: "failed", error: error instanceof Error ? error.message : String(error) });
      this.publish(this.questionEvent(failed));
      throw error;
    }
  }

  private async drainQuestionAnswers(threadId: string): Promise<void> {
    // ACP v1 has no portable mid-turn steer. Queue in the same native session;
    // never cancel a running task just to deliver its clarification answer.
    if (this.provider === "codex" || this.drainingAnswers.has(threadId) || this.startingThreads.has(threadId) || this.activeTurns.has(threadId)) return;
    const question = this.questions.all(threadId).find(item => item.delivery === "queued");
    if (!question) return;
    this.drainingAnswers.add(threadId);
    try {
      await this.submissions.run(question.id, threadId, this.questions.message(question.id, threadId), [], id => this.readThread(id), async persist => {
        const turn = await this.startTurn(threadId, this.questions.message(question.id, threadId), [], persist, this.threadSettings.get(threadId));
        return { turn };
      });
      this.questionDelivered(question.id);
    } catch (error) {
      console.error("[CADground AI] Could not deliver queued answer", error);
      this.questionFailed(question.id, error);
    } finally {
      this.drainingAnswers.delete(threadId);
      if (!this.activeTurns.has(threadId) && this.completedTurns.get(threadId)?.status === "completed") {
        queueMicrotask(() => { void this.drainQuestionAnswers(threadId); });
      }
    }
  }

  async startTurn(
    threadId: string,
    message: string | undefined,
    imagePaths: string[] = [],
    beforeDispatch?: (threadId: string, input: CodexTurnInput[]) => void,
    settings: ChatSettings = {},
  ): Promise<CodexTurn> {
    this.assertBrowserReady();
    const generation = this.taskGeneration;
    if (this.stoppingThreads.has(threadId)) {
      throw new Error("This conversation is still stopping its running commands. Wait before sending another message.");
    }
    if (!this.managed && (this.startingThreads.has(threadId) || this.activeTurns.has(threadId))) {
      throw new Error("This conversation already has an active AI task.");
    }
    this.startingThreads.add(threadId);
    this.pendingStarts++;
    try {
      const resolved = await this.resolveSettings(settings, threadId);
      if (generation !== this.taskGeneration) throw new Error("The AI task stopped while loading model settings.");
      if (this.local && this.provider === "codex" && resolved.modelMode === "auto") {
        return await this.startAutomaticTurn(threadId, message, imagePaths, beforeDispatch, resolved);
      }
      return await this.startTurnNow(threadId, message, imagePaths, beforeDispatch, resolved);
    } finally {
      this.pendingStarts--;
      this.startingThreads.delete(threadId);
      this.stopAutomaticTurns.delete(threadId);
      if (!this.activeTurns.has(threadId) && this.completedTurns.get(threadId)?.status === "completed") void this.drainQuestionAnswers(threadId);
    }
  }

  private async startAutomaticTurn(threadId: string, message: string | undefined, imagePaths: string[],
    beforeDispatch: ((threadId: string, input: CodexTurnInput[]) => void) | undefined, settings: ChatSettings): Promise<CodexTurn> {
    const generation = this.taskGeneration;
    let cancelled = false;
    let finishCurrent: (() => void) | undefined;
    this.stopAutomaticTurns.set(threadId, () => { cancelled = true; finishCurrent?.(); });
    for (let attempt = 0; attempt < 2; attempt++) {
      if (cancelled || generation !== this.taskGeneration) throw new Error("The AI task stopped before its model retry.");
      let turnId: string | undefined;
      let dispatched = false;
      let didWork = false;
      const buffered: CodexStreamEvent[] = [];
      let finish!: (turn?: CodexTurn) => void;
      const firstResponse = new Promise<CodexTurn | undefined>(resolve => { finish = resolve; });
      finishCurrent = () => finish();
      const observe = (event: CodexStreamEvent): void => {
        if (dispatched && event.kind === "status" && (event.status === "error" || event.status === "stopped")) {
          finish();
          return;
        }
        if (event.kind === "status" || event.params.threadId !== threadId) return;
        if (!turnId) { buffered.push(event); return; }
        if (event.kind === "request") { didWork = true; finish(); return; }
        const turn = event.params.turn as CodexTurn | undefined;
        if ((event.params.turnId ?? turn?.id) !== turnId) return;
        if (event.method === "turn/completed") { finish(turn); return; }
        const item = event.params.item as { type: string; text?: string } | undefined;
        // The first model output or tool request ends automatic retry eligibility.
        if ((item && item.type !== "userMessage") ||
            (typeof event.params.delta === "string" && event.params.delta.length > 0)) {
          didWork = true;
          finish();
        }
      };
      // Subscribe before dispatch: a rejected first turn can finish before its RPC response.
      const unsubscribe = this.subscribe(observe);
      let turn: CodexTurn | undefined;
      let failure: unknown;
      try {
        if (attempt === 0) {
          this.publish({ kind: "notification", method: "cadground/modelSelected", params: { threadId, model: settings.model, message: "" } });
        }
        dispatched = true;
        turn = await this.startTurnNow(threadId, message, imagePaths, beforeDispatch, settings);
        turnId = turn.id;
        for (const event of buffered) observe(event);
        if (turn.status !== "inProgress") finish(turn);
        const observed = await firstResponse;
        const latest = this.completedTurns.get(threadId);
        const completed = observed ?? (latest?.id === turn.id ? latest : undefined);
        if (cancelled || generation !== this.taskGeneration) throw new Error("The AI task stopped before its first response.");
        if (completed) turn = { ...turn, ...completed, items: completed.items.length ? completed.items : turn.items };
        if (turn.status !== "failed" || !modelUnavailable(turn.error) || didWork ||
            turn.items.some(item => item.type !== "userMessage")) return turn;
        failure = turn.error;
      } catch (error) {
        if (!modelUnavailable(error) || didWork) throw error;
        failure = error;
      } finally {
        unsubscribe();
      }
      // The same message is retried only for an explicit model rejection before any work.
      this.unavailableModels.add(settings.model!);
      if (attempt > 0 || cancelled || generation !== this.taskGeneration || this.stoppingThreads.has(threadId)) {
        if (turn) return turn;
        throw failure;
      }
      const previousModel = settings.model;
      settings = await this.resolveSettings({ modelMode: "auto" }, threadId);
      if (cancelled || generation !== this.taskGeneration) throw new Error("The AI task stopped before its model retry.");
      this.publish({ kind: "notification", method: "cadground/modelSelected", params: { threadId, model: settings.model,
        message: `${previousModel} is unavailable for this login. Retrying with ${settings.model}.` } });
    }
    throw new Error("Automatic model selection did not start a turn.");
  }

  private async startTurnNow(threadId: string, message: string | undefined, imagePaths: string[],
    beforeDispatch?: (threadId: string, input: CodexTurnInput[]) => void, settings: ChatSettings = {}): Promise<CodexTurn> {
    const generation = this.taskGeneration;
    await this.resumeThread(threadId, settings);
    if (generation !== this.taskGeneration) throw new Error("The Pro AI task changed before its next turn could start.");
    const input: CodexTurnInput[] = [];
    if (message) {
      input.push({
        type: "text",
        text: message,
        text_elements: [],
      });
    }
    for (const path of imagePaths) {
      input.push({ type: "localImage", path });
    }
    if (input.length === 0) {
      throw new Error("A Codex turn requires text or an image.");
    }
    this.completedTurns.delete(threadId);
    if (!this.managed) {
      const baseline = await this.readThread(threadId);
      if (generation !== this.taskGeneration) throw new Error("The Free AI task changed before its next turn could start.");
      const intent = this.journal.begin(threadId, input, baseline.turns.map((turn) => turn.id));
      this.pendingIntents.set(threadId, intent);
    } else {
      this.journal.discardUnresolved(threadId);
    }
    beforeDispatch?.(threadId, input);
    const response = await this.client.request<TurnResponse>("turn/start", {
      threadId,
      input,
      cwd: this.cwd,
      approvalPolicy: this.approvalPolicy,
      model: settings.model ?? this.model,
      effort: settings.effort ?? this.reasoningEffort,
      ...(this.provider !== "codex" ? { modelMode: settings.modelMode } : {}),
    });
    this.threadSettings.set(threadId, settings);
    this.newThreads.delete(threadId);
    const intent = this.pendingIntents.get(threadId);
    if (intent) {
      this.journal.bind(intent, response.turn.id);
    }
    this.pendingIntents.delete(threadId);
    if (generation !== this.taskGeneration) throw new Error("The AI task changed while its turn was starting.");
    if (response.turn.status === "inProgress" && this.completedTurns.get(threadId)?.id !== response.turn.id) {
      this.activeTurns.set(threadId, response.turn.id);
    }
    const completed = this.completedTurns.get(threadId);
    if (completed?.id === response.turn.id) {
      const snapshot = await this.readThread(threadId);
      const terminal = snapshot.turns.find((turn) => turn.id === response.turn.id && turn.status !== "inProgress");
      return terminal ?? { ...response.turn, ...completed, items: response.turn.items };
    }
    return response.turn;
  }

  private assertBrowserReady(): void {
    if (this.taskStateFailure) {
      throw this.taskStateFailure;
    }
    if (this.browserStopping) {
      throw new Error("The Free AI task is stopping. Wait before sending another message.");
    }
  }

  async stopForBrowserDisconnect(): Promise<void> {
    if (this.managed) {
      throw new Error("Browser disconnection stopping is only available for Free tasks.");
    }
    if (this.browserStopping) {
      return this.browserStopping;
    }
    this.taskGeneration++;
    const stopping = this.stopDisconnectedTask();
    this.browserStopping = stopping;
    try {
      await stopping;
    } finally {
      if (this.browserStopping === stopping) {
        this.browserStopping = undefined;
      }
    }
  }

  private async stopDisconnectedTask(): Promise<void> {
    const turns = [...this.activeTurns];
    let journalFailure: unknown;
    let cleanupFailure: Error | undefined;
    try {
      this.journal.interrupt(BROWSER_DISCONNECT_REASON);
    } catch (error) {
      journalFailure = error;
    }
    try {
      await this.cleanTaskCommands(turns);
    } catch (error) {
      cleanupFailure = error as Error;
    } finally {
      await this.client.stopAfterBrowserDisconnect();
      this.activeTurns.clear();
      this.pendingIntents.clear();
      this.resumedThreads.clear();
      this.newThreads.clear();
    }
    if (cleanupFailure) {
      this.taskStateFailure = cleanupFailure;
      console.error("[CADground AI] Free command cleanup failed.", cleanupFailure);
      throw cleanupFailure;
    }
    if (journalFailure) {
      throw journalFailure;
    }
    for (const [threadId, turnId] of turns) {
      if (this.completedTurns.get(threadId)?.id === turnId) {
        continue;
      }
      this.publish({
        kind: "notification", method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId, status: "interrupted", items: [], error: null, startedAt: null,
            completedAt: Date.now() / 1000, durationMs: null, interruptionReason: BROWSER_DISCONNECT_REASON,
          },
        },
      });
    }
  }

  private async cleanTaskCommands(turns: Array<[string, string]>): Promise<void> {
    const cleanup = turns.map(([threadId, turnId]) => this.interruptTurn(threadId, turnId));
    if (this.client instanceof CodexAppServerClient) {
      for (const threadId of this.pendingIntents.keys()) {
        if (!this.activeTurns.has(threadId)) {
          cleanup.push(this.stopThreadCommands(threadId));
        }
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.allSettled(cleanup),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("CADground could not confirm that all task commands stopped. The editor service needs attention before another task can start.")), 1500);
        }),
      ]);
      const failures = result.filter(outcome => outcome.status === "rejected");
      if (failures.length > 0) {
        throw new AggregateError(failures.map(outcome => outcome.reason), "CADground could not stop all task commands.");
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    if (this.stoppingThreads.has(threadId)) {
      throw new Error("This conversation is already stopping its running commands.");
    }
    this.stopAutomaticTurns.get(threadId)?.();
    this.stoppingThreads.add(threadId);
    let markCompleted!: () => void;
    const completed = new Promise<void>((resolve) => { markCompleted = resolve; });
    if (this.activeTurns.get(threadId) !== turnId) markCompleted();
    const unsubscribe = this.subscribe((event) => {
      if (event.kind === "notification" && event.method === "turn/completed" &&
          event.params.threadId === threadId && (event.params.turn as CodexTurn | undefined)?.id === turnId) {
        markCompleted();
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.client.request("turn/interrupt", { threadId, turnId });
      if (this.client instanceof CodexAppServerClient) {
        // The interrupt response can precede tool cancellation. Wait until
        // the turn has stopped starting commands before terminating its terminals.
        await Promise.race([
          completed,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("CADground could not confirm that the AI turn stopped.")), 1500);
          }),
        ]);
        await this.stopThreadCommands(threadId);
      }
    } finally {
      if (timer) clearTimeout(timer);
      unsubscribe();
      this.stoppingThreads.delete(threadId);
    }
  }

  private async stopThreadCommands(threadId: string): Promise<void> {
    // Codex 0.153.4 can acknowledge backgroundTerminals/clean while a command
    // keeps running. Terminate each actual session and confirm the list is empty.
    const processIds: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: Array<{ processId: string }>; nextCursor: string | null } =
        await this.client.request("thread/backgroundTerminals/list", { threadId, cursor, limit: 100 });
      processIds.push(...page.data.map(terminal => terminal.processId));
      cursor = page.nextCursor;
    } while (cursor !== null);
    await Promise.all(processIds.map(processId =>
      this.client.request("thread/backgroundTerminals/terminate", { threadId, processId })));
    const remaining = await this.client.request<{ data: Array<{ processId: string }> }>(
      "thread/backgroundTerminals/list", { threadId, limit: 1 },
    );
    if (remaining.data.length > 0) {
      throw new Error("CADground could not confirm that this conversation's commands stopped.");
    }
  }

  async archiveThread(threadId: string): Promise<void> {
    try {
      await this.client.request("thread/archive", { threadId });
    } catch (error) {
      if (!missingRollout(error) || !this.submissions.recoverableThreads().some(thread => thread.id === threadId)) throw error;
    }
    this.submissions.forgetListing(threadId);
    this.resumedThreads.delete(threadId);
    this.newThreads.delete(threadId);
  }

  async respondToRequest(
    requestId: CodexRequestId,
    result: unknown,
  ): Promise<void> {
    await this.client.respond(requestId, result);
  }

  async stop(): Promise<void> {
    this.taskGeneration++;
    const interruptionFailures: Error[] = [];
    for (const [threadId, turnId] of this.activeTurns) {
      try {
        await this.client.request("turn/interrupt", { threadId, turnId });
      } catch (error) {
        const failure = new Error(
          `Could not interrupt active Codex turn ${turnId} before shutdown.`,
          { cause: error },
        );
        console.error(failure);
        interruptionFailures.push(failure);
      }
    }
    this.activeTurns.clear();
    this.resumedThreads.clear();
    await this.client.stop();
    if (interruptionFailures.length > 0) {
      throw new AggregateError(
        interruptionFailures,
        "CADground stopped after failing to interrupt active Codex turns.",
      );
    }
  }

  async stopForAccessLoss(message: string): Promise<void> {
    this.taskGeneration++;
    try {
      await this.cleanTaskCommands([...this.activeTurns]);
    } catch (error) {
      this.taskStateFailure = error as Error;
      console.error("[CADground AI] Command cleanup after access loss failed.", error);
      throw error;
    } finally {
      this.activeTurns.clear();
      this.pendingIntents.clear();
      this.resumedThreads.clear();
      await this.client.stop(true);
      this.publish({ kind: "status", status: "error", message });
    }
  }

  async beginAuthorizedTask(token: string): Promise<void> {
    this.taskGeneration++;
    this.activeTurns.clear();
    this.resumedThreads.clear();
    await this.client.beginAuthorizedTask(token);
  }

  async finishAuthorizedTask(): Promise<void> {
    this.taskGeneration++;
    this.activeTurns.clear();
    this.resumedThreads.clear();
    await this.client.stop(true);
  }

  private handleClientEvent(event: CodexStreamEvent): void {
    try {
      this.publish(event);
    } catch (error) {
      const failure = new Error("CADground AI could not save its task state. Please contact support.", { cause: error });
      this.taskStateFailure = failure;
      this.taskGeneration++;
      console.error("[CADground AI] Task state persistence failed; stopping the private worker.", error);
      this.publish({ kind: "status", status: "error", message: failure.message });
      void this.client.stopAfterBrowserDisconnect().catch((stopError: unknown) => {
        console.error("[CADground AI] Could not stop the worker after its task state failed.", stopError);
      });
    }
  }

  private publish(event: CodexStreamEvent): void {
    if (event.kind === "status") {
      this.statusEvent = event;
      if (event.status === "stopped" || event.status === "error") {
        if (event.status === "error") this.taskGeneration++;
        this.activeTurns.clear();
        this.resumedThreads.clear();
      }
    }
    if (event.kind === "notification") {
      const threadId = event.params.threadId;
      const turn = event.params.turn as CodexTurn | undefined;
      if (event.method === "turn/completed" && typeof threadId === "string" && typeof turn?.id === "string") {
        this.completedTurns.set(threadId, { ...turn, items: [] });
        const reason = this.journal.reason(threadId, turn.id);
        if (turn.status === "interrupted" && reason) {
          event = { ...event, params: { ...event.params, turn: { ...turn, interruptionReason: reason } } };
        }
      }
      if (
        event.method === "turn/started" &&
        typeof threadId === "string" &&
        typeof turn?.id === "string"
      ) {
        const intent = this.pendingIntents.get(threadId);
        if (intent) {
          this.journal.bind(intent, turn.id);
        }
        this.activeTurns.set(threadId, turn.id);
      }
      if (
        event.method === "turn/completed" &&
        typeof threadId === "string" &&
        typeof turn?.id === "string" &&
        this.activeTurns.get(threadId) === turn.id
      ) {
        this.activeTurns.delete(threadId);
        this.journal.complete(threadId, turn as CodexTurn);
        this.pendingIntents.delete(threadId);
        if (turn.status === "completed") queueMicrotask(() => { void this.drainQuestionAnswers(threadId); });
      }
    }
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }
}
