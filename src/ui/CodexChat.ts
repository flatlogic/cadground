import { documentationLink } from "./documentationLink";
import { uploadRejection, MAX_PROJECT_FILE_BYTES, MAX_CHAT_ATTACHMENTS, MAX_CHAT_IMAGE_BYTES } from "../uploadPolicy";
import { MAX_POINT_CLOUD_UPLOAD_BYTES } from "../conversion/types";
import { allowanceFailure } from "../codex/allowanceFailure";
import { applyUploadAccept, loadUploadPolicy } from "./uploadPolicy";
import { appendChatFileReferences } from "../chatAttachments";
import { chatProviders, isChatProvider, modelUnavailable, type ChatProvider, type ChatSettings, type ChatModelOptions } from "../codex/chatProviders";
import { MathUtils } from "three";
import type { TaskViewpoint } from "../core/types";
import type {
  CodexRequestId,
  CodexStreamEvent,
  CodexThread,
  CodexThreadItem,
  CodexTurn,
  CodexUserInput,
} from "../codex/types";
import { sessionHubUrl } from "../runtimeUrls";
import { urlForWorkspace } from "../workspaces";
import type {
  PointCloudUploadProgress,
  PointCloudUploadResult,
} from "./CadgroundApp";
import { renderMarkdown } from "./markdown";
import { chatQuestionCard } from "./ChatQuestionCard";
import type { ChatQuestion } from "../codex/ChatQuestions";
import "./voice-recording.scss";
import "./chat-details.scss";
import "./chat-image-preview.scss";
import "./chat-provider.scss";
import "./chat-progress.scss";

interface CodexChatOptions {
  captureTaskViewpoint?: () => TaskViewpoint;
  workspaceId: string;
  launcherHost: HTMLElement;
  panelHost: HTMLElement;
  onOpen: () => void;
  uploadPointCloud: (
    file: File,
    onProgress: (progress: PointCloudUploadProgress) => void,
  ) => Promise<PointCloudUploadResult>;
}

interface JsonResponse {
  ok: boolean;
  error?: string;
}

interface ThreadListResponse extends JsonResponse {
  data: CodexThread[];
  nextCursor: string | null;
}

interface ThreadResponse extends JsonResponse {
  thread: CodexThread;
}

interface StartThreadResponse extends ThreadResponse {
  turn?: CodexTurn;
}

interface TurnResponse extends JsonResponse {
  turn: CodexTurn;
}

interface ProjectFileUploadResponse extends JsonResponse {
  file: {
    name: string;
    path: string;
    byteLength: number;
  };
}

interface ChatImageAttachment {
  id: string;
  name: string;
  previewUrl?: string;
  isFile?: boolean;
  status: "uploading" | "ready" | "failed";
  path?: string;
  error?: string;
}

interface ChatMessageImage {
  name: string;
  path: string;
}

const MAX_VOICE_SECONDS = 120;
const MAX_VOICE_BYTES = 10 * 1024 * 1024;
const VOICE_MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"];

interface VoiceRecording {
  state: "requesting" | "recording" | "transcribing";
  stream?: MediaStream;
  recorder?: MediaRecorder;
  timer?: number;
  startedAt?: number;
  controller: AbortController;
  chunks: Blob[];
  bytes: number;
}

const THREAD_REFRESH_DELAY_MS = 250;
const PROMPT_SUGGESTIONS = [
  {
    label: "Calculate floor area (IPMS 4.2)",
    prompt: "Calculate the floor area covered by this scan using the IPMS 4.2 measurement basis in IPMS: All Buildings (2023). Measure to finished wall surfaces, excluding walls and columns. Show the measurement boundaries and a room-by-room area schedule with a total in m² and ft². State inclusions, exclusions, assumptions and gaps in scan coverage.",
  },
  {
    label: "Create a floor plan (ISO 7519)",
    prompt: "Create an as-built floor plan from this scan using ISO 7519:2025 drawing presentation conventions. Include wall outlines, doors and windows, room labels, measured dimensions, a scale bar and a legend. Distinguish measured geometry from inferred geometry and mark areas missing from the scan. State any drawing requirements that could not be verified.",
  },
  {
    label: "Prepare a survey report (RICS)",
    prompt: "Draft a measured survey report for this scan using the report guidance in RICS Measured surveys of land, buildings and utilities, 3rd edition, section 8.7. Include scope, source files, available survey metadata, measurement methods and results, annotated views, accuracy evidence and coverage gaps. Identify assumptions and missing information.",
  },
  {
    label: "Reconstruct to CAD",
    prompt: "Reconstruct the scanned site as editable CAD geometry. Preserve the scan's coordinates and units, organize the reconstruction into clearly named objects, and check dimensions and alignment against the original scan from multiple views. Distinguish measured geometry from inferred geometry and identify gaps that need review.",
  },
];
const CHAT_IMAGE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export class CodexChat {
  private readonly captureTaskViewpoint: CodexChatOptions["captureTaskViewpoint"];
  private readonly workspaceId: string;
  private readonly uploadPointCloudFile: CodexChatOptions["uploadPointCloud"];
  private readonly panelHost: HTMLElement;
  private readonly onOpen: CodexChatOptions["onOpen"];
  private readonly shell: HTMLElement;
  private readonly launcher: HTMLButtonElement;
  private readonly itemElements = new Map<string, HTMLElement>();
  private readonly itemTimestamps = new Map<string, number>();
  private readonly turnElements = new Map<string, HTMLElement>();
  private readonly openDetails = new Set<string>();
  private readonly pendingRequests = new Map<string, CodexStreamEvent>();
  private readonly questions = new Map<string, ChatQuestion>();
  private threads: CodexThread[] = [];
  private restoreRecentThread = false;
  private activeThreadId?: string;
  private renderedThreadId?: string;
  private activeTurnId?: string;
  private events?: EventSource;
  private chatActivated = import.meta.env.CADGROUND_LOCAL_MODE !== "1";
  private eventRetryTimer?: number;
  private eventRetryCount = 0;
  private streamConnected = false;
  private connectionUnavailable = true;
  private recoveryTimer?: number;
  private connectionRevision = 0;
  private providerMessage = "Ready when needed";
  private providerError = false;
  private readonly onOffline = () => {
    this.events?.close();
    this.events = undefined;
    this.streamConnected = false;
    window.clearTimeout(this.eventRetryTimer);
    this.connectionFailed();
  };
  private readonly onOnline = () => this.connectEvents();
  private streamRevision = 0;
  private readonly itemRevisions = new Map<string, number>();
  private readonly turnUpdates = new Map<string, { revision: number; turn: CodexTurn }>();
  private threadLoadId = 0;
  private threadListLoadId = 0;
  private imagePreview?: HTMLDialogElement;
  private threadRefreshTimer?: number;
  private searchTimer?: number;
  private optimisticMessage?: HTMLElement;
  private chatImages: ChatImageAttachment[] = [];
  private uploadingPointCloud = false;
  private startingTurn = false;
  private pendingThreadEvents?: CodexStreamEvent[];
  private stoppingTurn?: { threadId: string; turnId: string; requestPending: boolean };
  private disposed = false;
  private provider: ChatProvider = this.initialProvider();
  private modelOptions?: ChatModelOptions;
  private modelLoadId = 0;
  private readonly modelSelections = new Map<string, { model: string; message?: string }>();
  private voice?: VoiceRecording;
  private readonly stopVoiceOnPageHide = () => this.cancelVoice();

  private initialProvider(): ChatProvider {
    if (import.meta.env.CADGROUND_LOCAL_MODE !== "1") return "codex";
    const configured = document.querySelector<HTMLMetaElement>('meta[name="cadground-ai-provider"]')?.content;
    const saved = window.localStorage.getItem("cadground.local.aiProvider") ?? configured ?? import.meta.env.CADGROUND_LOCAL_AI_PROVIDER ?? "codex";
    return isChatProvider(saved) ? saved : "codex";
  }

  constructor(options: CodexChatOptions) {
    this.captureTaskViewpoint = options.captureTaskViewpoint;
    this.workspaceId = options.workspaceId;
    this.uploadPointCloudFile = options.uploadPointCloud;
    this.panelHost = options.panelHost;
    this.onOpen = options.onOpen;
    this.launcher = document.createElement("button");
    this.launcher.id = "toggle-agent-dock";
    this.launcher.className = "tool-rail-button codex-chat-launcher";
    this.launcher.type = "button";
    this.launcher.setAttribute("aria-label", "Chat");
    this.launcher.setAttribute("aria-controls", "codex-chat-shell");
    this.launcher.setAttribute("aria-expanded", "false");
    this.launcher.title = "Chat";
    this.launcher.innerHTML = `
      <span class="codex-chat-launcher-mark" aria-hidden="true">AI</span>
      <span>Chat</span>
    `;

    this.shell = document.createElement("aside");
    this.shell.id = "codex-chat-shell";
    this.shell.className = "codex-chat-shell";
    this.shell.setAttribute("aria-label", "CADground AI conversations");
    this.shell.hidden = true;
    this.shell.innerHTML = this.template();
    this.panelHost.hidden = true;
    options.launcherHost.append(this.launcher);
    this.panelHost.append(this.shell);
    this.bind();
    window.addEventListener("pagehide", this.stopVoiceOnPageHide);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("online", this.onOnline);
    this.connectEvents();
    this.renderNewThread(true);
  }

  dispose(): void {
    window.removeEventListener("pagehide", this.stopVoiceOnPageHide);
    window.removeEventListener("offline", this.onOffline);
    window.removeEventListener("online", this.onOnline);
    window.clearTimeout(this.recoveryTimer);
    this.connectionRevision++;
    this.cancelVoice();
    this.disposed = true;
    this.events?.close();
    this.events = undefined;
    window.clearTimeout(this.eventRetryTimer);
    if (this.threadRefreshTimer) {
      window.clearTimeout(this.threadRefreshTimer);
    }
    if (this.searchTimer) {
      window.clearTimeout(this.searchTimer);
    }
    this.clearChatImages();
    this.imagePreview?.close();
    this.launcher.remove();
    this.shell.remove();
    this.panelHost.hidden = true;
  }

  private template(): string {
    return `
      <header class="codex-chat-header">
        <div>
          <strong>CADground AI</strong> ${documentationLink("chat.html", "Work with CADground AI")}
        </div>
        <div class="codex-chat-header-actions">
          <span id="codex-chat-connection" class="codex-chat-connection" role="status" aria-live="polite">Connecting…</span>
          <button id="codex-chat-close" class="codex-chat-icon-button" type="button" aria-label="Close CADground AI">×</button>
        </div>
      </header>
      <div class="codex-chat-layout">
        <nav class="codex-chat-sidebar" aria-label="CADground AI conversations">
          <div class="codex-chat-provider">
            ${import.meta.env.CADGROUND_LOCAL_MODE === "1" ? `
            <label for="codex-chat-provider">Harness</label>
            <select id="codex-chat-provider" aria-label="AI provider">
              ${Object.entries(chatProviders).map(([value, name]) => `<option value="${value}" ${this.provider === value ? "selected" : ""}>${name}</option>`).join("")}
            </select>` : ""}
            <label for="codex-chat-model">Model</label>
            <select id="codex-chat-model" aria-label="Model"><option value="">Automatic (recommended)</option></select>
            <div id="codex-chat-custom-model-settings" hidden>
              <label for="codex-chat-custom-model">Custom model ID (advanced)</label>
              <input id="codex-chat-custom-model" aria-label="Custom model ID" autocomplete="off" />
            </div>
            <label id="codex-chat-effort-label" for="codex-chat-effort" hidden>Thinking effort</label>
            <select id="codex-chat-effort" aria-label="Thinking effort" hidden></select>
            <small id="codex-chat-model-status" role="status"></small>
          </div>
          <button id="codex-chat-new" class="codex-chat-new" type="button">+ New conversation</button>
          <label class="codex-chat-search">
            <span class="visually-hidden">Search conversations</span>
            <input id="codex-chat-search" type="search" placeholder="Search conversations" autocomplete="off" />
          </label>
          <div class="codex-chat-task-heading">
            <span>Recent</span>
            <button id="codex-chat-refresh" class="codex-chat-icon-button" type="button" aria-label="Refresh conversations">↻</button>
          </div>
          <div id="codex-chat-tasks" class="codex-chat-tasks">
            <p class="codex-chat-empty">Loading conversations…</p>
          </div>
        </nav>
        <section class="codex-chat-conversation">
          <header class="codex-chat-thread-header">
            <div>
              <h2 id="codex-chat-title">New conversation</h2>
              <p id="codex-chat-subtitle">Connected to the current CADground scene.</p>
            </div>
            <button id="codex-chat-archive" class="codex-chat-icon-button" type="button" title="Archive this conversation" aria-label="Archive this conversation" hidden>Archive</button>
          </header>
          <div id="codex-chat-messages" class="codex-chat-messages" aria-live="polite"></div>
          <div id="codex-chat-progress" class="codex-chat-progress" role="status" hidden>
            <span class="codex-chat-progress-spinner" aria-hidden="true"></span>
            <span id="codex-chat-progress-label"></span>
          </div>
          <div id="codex-chat-requests" class="codex-chat-requests"></div>
          <form id="codex-chat-composer" class="codex-chat-composer">
            <div id="codex-chat-suggestions" class="codex-chat-suggestions" role="group" aria-label="Suggested prompts">
              ${PROMPT_SUGGESTIONS.map((suggestion, index) => `<button type="button" data-codex-prompt="${index}">${suggestion.label}</button>`).join("")}
            </div>
            <div id="codex-chat-images" class="codex-chat-composer-images" aria-label="Files attached to this message" hidden></div>
            <textarea
              id="codex-chat-input"
              rows="3"
              maxlength="64000"
              placeholder="Ask about the scene or describe what you need…"
              aria-label="Message CADground AI"
            ></textarea>
            <div class="codex-chat-composer-footer">
              <div class="codex-chat-composer-tools">
                <button
                  id="codex-chat-attach"
                  class="codex-chat-attach"
                  type="button"
                  title="Attach a file and save it in this project"
                >Attach file</button>
                ${documentationLink("upload.html#references", "Attach reference files")}
                <input
                  id="codex-chat-file"
                  type="file"
                  hidden
                />
                <span id="codex-chat-hint">Paste screenshots with Ctrl+V · Enter to send</span>
              </div>
              <div class="codex-chat-voice-actions">
                <button id="codex-chat-voice" class="codex-chat-attach" type="button" aria-label="Dictate a message" title="Dictate a message">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg>
                </button>
                <button id="codex-chat-voice-finish" class="codex-chat-attach" type="button" hidden>Finish</button>
                <button id="codex-chat-voice-cancel" class="codex-chat-attach" type="button" hidden>Cancel</button>
                <button id="codex-chat-stop" class="codex-chat-stop" type="button" hidden>Stop</button>
                <button id="codex-chat-send" class="codex-chat-send" type="submit">Send</button>
              </div>
            </div>
            <p id="codex-chat-voice-status" class="codex-chat-voice-status" role="status" aria-live="polite" hidden></p>
          </form>
        </section>
      </div>
    `;
  }

  private bind(): void {
    this.shell.querySelector<HTMLSelectElement>("#codex-chat-provider")?.addEventListener("change", (event) => {
      const select = event.target as HTMLSelectElement;
      if (this.startingTurn || this.activeTurnId || this.threads.some((thread) => thread.status.type === "active")) {
        select.value = this.provider;
        return;
      }
      this.provider = select.value as ChatProvider;
      window.localStorage.setItem("cadground.local.aiProvider", this.provider);
      window.clearTimeout(this.threadRefreshTimer);
      this.threadLoadId++;
      this.threadListLoadId++;
      this.threads = [];
      this.pendingRequests.clear();
      this.questions.clear();
      this.renderNewThread(true);
      this.setConnection("Connecting…");
      this.connectEvents();
      void this.loadThreads();
    });
    this.shell.querySelector<HTMLSelectElement>("#codex-chat-model")?.addEventListener("change", () => {
      this.element("#codex-chat-custom-model-settings").hidden = this.element<HTMLSelectElement>("#codex-chat-model").value !== "__custom__";
      this.renderEfforts();
      this.saveSettings();
      this.renderModelStatus();
    });
    this.shell.querySelector<HTMLInputElement>("#codex-chat-custom-model")?.addEventListener("change", () => this.saveSettings());
    this.shell.querySelector<HTMLSelectElement>("#codex-chat-effort")?.addEventListener("change", () => this.saveSettings());
    this.launcher.addEventListener("click", () => {
      if (this.shell.hidden) {
        this.open();
      } else {
        this.close();
      }
    });
    this.element("#codex-chat-close").addEventListener("click", () => {
      this.close();
    });
    this.element("#codex-chat-new").addEventListener("click", () => {
      this.renderNewThread();
      this.input().focus();
    });
    this.shell.querySelectorAll<HTMLButtonElement>("[data-codex-prompt]").forEach((button) => {
      button.addEventListener("click", () => {
        this.input().value = PROMPT_SUGGESTIONS[Number(button.dataset.codexPrompt)]!.prompt;
        this.input().focus();
      });
    });
    this.element("#codex-chat-refresh").addEventListener("click", () => {
      void this.loadThreads();
    });
    this.element<HTMLInputElement>("#codex-chat-search").addEventListener(
      "input",
      () => {
        if (this.searchTimer) {
          window.clearTimeout(this.searchTimer);
        }
        this.searchTimer = window.setTimeout(() => {
          this.searchTimer = undefined;
          void this.loadThreads();
        }, THREAD_REFRESH_DELAY_MS);
      },
    );
    this.element("#codex-chat-composer").addEventListener(
      "submit",
      (event) => {
        event.preventDefault();
        void this.sendMessage();
      },
    );
    this.element("#codex-chat-composer").addEventListener(
      "paste",
      (event) => this.handlePaste(event),
    );
    this.input().addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.sendMessage();
      }
    });
    this.element("#codex-chat-voice").addEventListener("click", () => {
      void this.startVoice();
    });
    this.element("#codex-chat-voice-finish").addEventListener("click", () => {
      this.finishVoice();
    });
    this.element("#codex-chat-voice-cancel").addEventListener("click", () => {
      this.cancelVoice();
      this.input().focus();
    });
    this.element("#codex-chat-stop").addEventListener("click", () => {
      void this.stopTurn();
    });
    this.element("#codex-chat-attach").addEventListener("click", () => {
      void this.chooseAttachment();
    });
    this.element<HTMLInputElement>("#codex-chat-file").addEventListener(
      "change",
      (event) => {
        const input = event.currentTarget as HTMLInputElement;
        const file = input.files?.[0];
        input.value = "";
        if (file) {
          void this.attachFile(file);
        }
      },
    );
    this.element("#codex-chat-archive").addEventListener("click", () => {
      void this.archiveThread();
    });
    this.element("#codex-chat-tasks").addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        "[data-codex-thread]",
      );
      if (button?.dataset.codexThread) {
        void this.selectThread(button.dataset.codexThread);
      }
    });
    this.shell.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !this.shell.hidden) {
        this.close();
      }
    });
  }

  open(focusInput = true): void {
    this.onOpen();
    this.panelHost.hidden = false;
    this.shell.hidden = false;
    this.chatActivated = true;
    if (!this.events) {
      this.connectEvents();
    }
    this.launcher.setAttribute("aria-expanded", "true");
    this.launcher.classList.add("is-open");
    void this.loadThreads();
    void this.loadModelOptions();
    if (focusInput) {
      window.setTimeout(() => this.input().focus(), 0);
    }
  }

  close(restoreFocus = true): void {
    this.cancelVoice();
    this.shell.hidden = true;
    this.panelHost.hidden = true;
    this.launcher.setAttribute("aria-expanded", "false");
    this.launcher.classList.remove("is-open");
    if (restoreFocus) {
      this.launcher.focus();
    }
  }

  refreshSceneBinding(): void {
    if (this.disposed) {
      return;
    }
    if (this.events?.url !== this.apiUrl("/codex/events")) {
      this.cancelVoice();
      this.connectEvents();
    }
  }

  private connectEvents(resetRetries = true): void {
    if (!this.chatActivated) {
      return;
    }
    window.clearTimeout(this.eventRetryTimer);
    this.eventRetryTimer = undefined;
    if (resetRetries) this.eventRetryCount = 0;
    window.clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.connectionRevision++;
    this.streamConnected = false;
    this.connectionUnavailable = true;
    this.providerMessage = "Ready when needed";
    this.providerError = false;
    this.setConnection(navigator.onLine ? "Connecting…" : "Offline", true);
    this.events?.close();
    const events = new EventSource(this.apiUrl("/codex/events"));
    this.events = events;
    const current = () => !this.disposed && this.events === events;
    events.addEventListener("open", () => {
      if (!current()) return;
      this.eventRetryCount = 0;
      this.streamConnected = true;
      void this.recoverConnection();
    });
    events.addEventListener("message", (message) => {
      if (!current()) return;
      try {
        this.handleEvent(JSON.parse(message.data) as CodexStreamEvent);
      } catch (error) {
        console.error("Could not read an agent event.", error);
        this.connectionFailed();
      }
    });
    events.addEventListener("error", () => {
      if (current()) {
        this.streamConnected = false;
        this.connectionFailed();
        // A closed EventSource never retries itself (for example after an HTTP 503).
        if (events.readyState === EventSource.CLOSED && !this.eventRetryTimer) {
          const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.eventRetryCount++, 5));
          this.eventRetryTimer = window.setTimeout(() => {
            this.eventRetryTimer = undefined;
            if (current()) this.connectEvents(false);
          }, delay);
        }
      }
    });
  }

  private handleEvent(event: CodexStreamEvent): void {
    if (event.kind === "status") {
      this.providerError = event.status === "error";
      if (event.status === "ready") {
        this.providerMessage = "CADground AI ready";
      } else if (event.status === "connecting") {
        this.providerMessage = "Starting CADground AI…";
      } else if (event.status === "error") {
        this.providerMessage = event.message ?? "CADground AI stopped";
      } else {
        this.providerMessage = "Ready when needed";
      }
      if ((event.status === "error" || event.status === "stopped") && this.activeTurnId) {
        this.connectionFailed();
      }
      this.renderConnection();
      return;
    }
    if (event.kind === "request") {
      this.pendingRequests.set(String(event.requestId), event);
      this.renderRequests();
      return;
    }

    const threadId = this.eventThreadId(event.params);
    if (event.method === "cadground/question") {
      this.updateQuestion(event.params.question as ChatQuestion);
      this.renderRequests();
      return;
    }
    if (event.method === "cadground/modelSelected" && threadId && typeof event.params.model === "string") {
      const previous = this.modelSelections.get(threadId);
      this.modelSelections.set(threadId, { model: event.params.model,
        message: typeof event.params.message === "string" ? event.params.message || undefined : previous?.message });
      if (threadId === this.activeThreadId) this.showModelSelection(threadId);
      return;
    }
    if (
      event.method === "thread/started" ||
      event.method === "thread/status/changed" ||
      event.method === "thread/name/updated" ||
      event.method === "thread/archived"
    ) {
      this.scheduleThreadRefresh();
    }
    if (event.method === "serverRequest/resolved") {
      const requestId = event.params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        this.pendingRequests.delete(String(requestId));
        this.renderRequests();
      }
    }
    if (event.method === "turn/completed" && threadId) {
      const turn = this.recordValue<CodexTurn>(event.params.turn);
      if (turn?.status === "interrupted") {
        this.clearInterruptedRequests(threadId, turn.id);
      }
    }
    // A native harness may finish before the HTTP response gives a new chat its ID.
    // Retain that result so applyTurnResponse cannot revive an already finished turn.
    if (event.method === "turn/started" || event.method === "turn/completed") {
      const turn = this.recordValue<CodexTurn>(event.params.turn);
      if (turn) this.turnUpdates.set(turn.id, { revision: ++this.streamRevision, turn });
    }
    if (!threadId || threadId !== this.activeThreadId) {
      if (threadId && !this.activeThreadId && this.pendingThreadEvents) this.pendingThreadEvents.push(event);
      return;
    }

    this.streamRevision += 1;
    const itemId = typeof event.params.itemId === "string"
      ? event.params.itemId : this.recordValue<CodexThreadItem>(event.params.item)?.id;
    if (itemId) this.itemRevisions.set(itemId, this.streamRevision);
    if (event.method === "turn/started") {
      const turn = this.recordValue<CodexTurn>(event.params.turn);
      if (turn) {
        this.activeTurnId = turn.id;
        for (const item of turn.items) {
          this.upsertItem(
            item,
            true,
            this.messageTimestamp(item, turn) ?? this.eventTimestamp(event),
            turn.id,
          );
        }
      }
      this.renderRunningState();
      return;
    }
    if (event.method === "turn/completed") {
      const turn = this.recordValue<CodexTurn>(event.params.turn);
      if (turn) {
        this.renderTurnStatus(turn, true);
      }
      if (!turn || turn.id === this.activeTurnId) {
        this.activeTurnId = undefined;
      }
      this.renderRunningState();
      this.scheduleThreadRefresh();
      return;
    }
    if (event.method === "item/started" || event.method === "item/completed") {
      const item = this.recordValue<CodexThreadItem>(event.params.item);
      if (item) {
        this.upsertItem(
          item, true, this.messageTimestamp(item) ?? this.eventTimestamp(event), this.eventTurnId(event.params),
        );
      }
      return;
    }
    if (
      event.method === "item/agentMessage/delta" ||
      event.method === "item/plan/delta" ||
      event.method === "item/reasoning/summaryTextDelta"
    ) {
      this.appendDelta(
        event.params, "content", this.eventTimestamp(event), event.method.split("/")[1]!,
      );
      return;
    }
    if (
      event.method === "item/commandExecution/outputDelta" ||
      event.method === "item/fileChange/outputDelta"
    ) {
      this.appendDelta(event.params, "output", undefined, event.method.split("/")[1]!);
      return;
    }
    if (event.method === "error" || event.method === "warning") {
      const allowance = allowanceFailure(event.params.error ?? event.params);
      if (allowance) {
        this.renderAllowancePause(this.eventTurnId(event.params) ?? this.activeTurnId ?? "pending", allowance);
        return;
      }
      this.appendSystemMessage(
        this.eventMessage(event.params) || event.method,
        event.method === "error",
      );
    }
  }

  private async loadThreads(): Promise<boolean> {
    const loadId = ++this.threadListLoadId;
    const binding = this.apiUrl("/codex/events");
    const current = () => !this.disposed && loadId === this.threadListLoadId &&
      binding === this.apiUrl("/codex/events");
    const taskList = this.element("#codex-chat-tasks");
    taskList.setAttribute("aria-busy", "true");
    try {
      const search = this.element<HTMLInputElement>(
        "#codex-chat-search",
      ).value.trim();
      const query = search
        ? `?search=${encodeURIComponent(search)}`
        : "";
      const body = await this.fetchJson<ThreadListResponse>(
        `/codex/threads${query}`,
      );
      if (!current()) return false;
      this.threads = body.data;
      this.renderThreads();
      if (this.restoreRecentThread && !search) {
        this.restoreRecentThread = false;
        // The API lists conversations by most recently updated first. Read the
        // latest history once, without replacing a new draft or starting a turn.
        const recent = this.threads[0];
        if (recent && !this.input().value.trim() && this.chatImages.length === 0 &&
            !this.voice && !this.uploadingPointCloud) {
          return await this.selectThread(recent.id);
        }
      }
      return true;
    } catch (error) {
      if (!current()) return false;
      taskList.replaceChildren(
        this.emptyMessage(this.errorMessage(error), true),
      );
      return false;
    } finally {
      if (current()) taskList.removeAttribute("aria-busy");
    }
  }

  private renderThreads(): void {
    const providerSelect = this.shell.querySelector<HTMLSelectElement>("#codex-chat-provider");
    if (providerSelect) {
      providerSelect.disabled = this.startingTurn || Boolean(this.activeTurnId) || this.uploadingPointCloud || Boolean(this.voice) ||
        this.threads.some((thread) => thread.status.type === "active");
    }
    const list = this.element("#codex-chat-tasks");
    list.replaceChildren();
    if (this.threads.length === 0) {
      list.append(this.emptyMessage("No conversations yet."));
      return;
    }
    for (const thread of this.threads) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "codex-chat-task";
      button.dataset.codexThread = thread.id;
      button.classList.toggle(
        "is-active",
        thread.id === this.activeThreadId,
      );
      const title = document.createElement("strong");
      title.textContent = this.threadTitle(thread);
      const meta = document.createElement("span");
      const active = thread.status.type === "active";
      meta.textContent = `${active ? "Running · " : ""}${this.formatTime(thread.updatedAt)}`;
      button.append(title, meta);
      list.append(button);
    }
  }

  private async selectThread(
    threadId: string,
    showLoading = true,
  ): Promise<boolean> {
    this.restoreRecentThread = false;
    const loadId = ++this.threadLoadId;
    const revision = this.streamRevision;
    const binding = this.apiUrl("/codex/events");
    const source = this.events;
    const current = () => !this.disposed && loadId === this.threadLoadId &&
      this.activeThreadId === threadId && this.events === source &&
      binding === this.apiUrl("/codex/events");
    const sameThread = this.activeThreadId === threadId;
    this.activeThreadId = threadId;
    if (!sameThread) {
      this.cancelVoice();
      this.activeTurnId = undefined;
      this.itemRevisions.clear();
      this.turnUpdates.clear();
    }
    this.renderThreads();
    this.element("#codex-chat-archive").hidden = false;
    this.element("#codex-chat-suggestions").hidden = true;
    if (showLoading) {
      this.element("#codex-chat-messages").replaceChildren(
        this.emptyMessage("Loading conversation…"),
      );
    }
    try {
      const body = await this.fetchJson<ThreadResponse>(
        `/codex/threads/${encodeURIComponent(threadId)}`,
      );
      if (!current()) return false;
      this.renderThread(body.thread, revision);
      if (!sameThread) void this.loadModelOptions();
      return true;
    } catch (error) {
      if (current()) {
        if (showLoading) {
          this.element("#codex-chat-messages").replaceChildren(
            this.emptyMessage(this.errorMessage(error), true),
          );
        } else {
          this.appendSystemMessage(this.errorMessage(error), true);
        }
      }
      return false;
    }
  }

  private renderThread(thread: CodexThread, requestedAtRevision = this.streamRevision): void {
    for (const question of thread.questions ?? []) this.updateQuestion(question);
    const preserveLiveItems = this.renderedThreadId === thread.id;
    const messages = this.element("#codex-chat-messages");
    const follow = !preserveLiveItems || this.isAtBottom();
    const scrollTop = messages.scrollTop;
    if (!preserveLiveItems) {
      this.openDetails.clear();
    } else {
      for (const [turnId, turn] of this.turnElements) {
        if (turn.querySelector<HTMLDetailsElement>(".codex-chat-details")?.open) {
          this.openDetails.add(turnId);
        } else {
          this.openDetails.delete(turnId);
        }
      }
    }
    const liveItems = preserveLiveItems
      ? new Map(this.itemElements)
      : new Map<string, HTMLElement>();
    const liveTimestamps = preserveLiveItems
      ? new Map(this.itemTimestamps)
      : new Map<string, number>();
    const liveTurnId = preserveLiveItems
      ? this.activeTurnId
      : undefined;

    this.setText("#codex-chat-title", this.threadTitle(thread));
    this.setText(
      "#codex-chat-subtitle",
      `Updated ${this.formatTime(thread.updatedAt)}`,
    );
    this.itemElements.clear();
    this.itemTimestamps.clear();
    this.turnElements.clear();
    this.optimisticMessage = undefined;
    messages.replaceChildren();
    const turns = thread.turns.map((turn) => {
      const update = this.turnUpdates.get(turn.id);
      return update && update.revision > requestedAtRevision
        ? {
            ...turn, status: update.turn.status, error: update.turn.error,
            interruptionReason: update.turn.interruptionReason,
          } : turn;
    });
    for (const turn of turns) {
      this.turnElement(turn.id);
      for (const item of turn.items) {
        const newerLiveItem = liveItems.get(item.id ?? "");
        if (newerLiveItem && (this.itemRevisions.get(item.id!) ?? 0) > requestedAtRevision) {
          this.appendTurnItem(newerLiveItem, newerLiveItem.dataset.codexTurnId);
          this.itemElements.set(item.id!, newerLiveItem);
          const timestamp = liveTimestamps.get(item.id!);
          if (timestamp !== undefined) this.itemTimestamps.set(item.id!, timestamp);
        } else {
          this.upsertItem(item, false, this.messageTimestamp(item, turn) ?? liveTimestamps.get(item.id ?? ""), turn.id);
        }
        const old = item.id ? liveItems.get(item.id) : undefined;
        const current = item.id ? this.itemElements.get(item.id) : undefined;
        if (old instanceof HTMLDetailsElement && current instanceof HTMLDetailsElement) {
          current.open = old.open;
        }
      }
      this.renderTurnStatus(turn);
    }
    // History can replace streamed assistant IDs. Match each saved message once
    // within its turn, while retaining unsaved content and newer stream events.
    const restoredAssistantItems = [...this.itemElements.entries()].filter(
      ([id, element]) => !liveItems.has(id) && element.classList.contains("is-assistant"),
    );
    for (const [itemId, element] of liveItems) {
      if (this.itemElements.has(itemId)) {
        continue;
      }
      // Codex can assign a new item ID when it saves the same user input.
      if (element.classList.contains("is-user") &&
          [...this.turnElements.get(element.dataset.codexTurnId!)?.querySelectorAll<HTMLElement>(".codex-chat-message.is-user") ?? []]
            .some(saved => saved.dataset.codexUserInput === element.dataset.codexUserInput)) {
        continue;
      }
      if (element.classList.contains("is-assistant") &&
          (this.itemRevisions.get(itemId) ?? 0) <= requestedAtRevision) {
        const text = element.querySelector<HTMLElement>(".codex-chat-message-content")!.dataset.codexMarkdown?.trim();
        const match = restoredAssistantItems.findIndex(([, saved]) =>
          saved.dataset.codexTurnId === element.dataset.codexTurnId &&
          saved.querySelector<HTMLElement>(".codex-chat-message-content")!.dataset.codexMarkdown?.trim() === text,
        );
        if (match !== -1) {
          restoredAssistantItems.splice(match, 1);
          continue;
        }
      }
      this.appendTurnItem(element, element.dataset.codexTurnId);
      this.itemElements.set(itemId, element);
      const timestamp = liveTimestamps.get(itemId);
      if (timestamp !== undefined) {
        this.itemTimestamps.set(itemId, timestamp);
      }
    }
    this.renderedThreadId = thread.id;
    const running = [...turns].reverse().find((turn) => turn.status === "inProgress");
    const liveTurn = turns.find((turn) => turn.id === liveTurnId);
    this.activeTurnId = liveTurnId && !liveTurn ? liveTurnId : running?.id;
    if (!messages.querySelector(".codex-chat-message, .codex-chat-details")) {
      messages.append(
        this.emptyMessage(
          "This conversation is empty. Send a message to begin in the current CADground scene.",
        ),
      );
    }
    this.renderRunningState();
    this.renderRequests();
    if (follow) {
      this.scrollToBottom();
    } else {
      messages.scrollTop = scrollTop;
    }
  }

  private renderNewThread(restoreRecentThread = false): void {
    this.restoreRecentThread = restoreRecentThread;
    this.cancelVoice();
    this.activeThreadId = undefined;
    this.renderedThreadId = undefined;
    this.activeTurnId = undefined;
    this.itemRevisions.clear();
    this.turnUpdates.clear();
    this.itemElements.clear();
    this.itemTimestamps.clear();
    this.turnElements.clear();
    this.openDetails.clear();
    this.optimisticMessage = undefined;
    this.setText("#codex-chat-title", "New conversation");
    this.setText(
      "#codex-chat-subtitle",
      "Connected to the current CADground scene.",
    );
    this.element("#codex-chat-archive").hidden = true;
    this.element("#codex-chat-messages").replaceChildren(
      this.emptyMessage(
        "Ask about the scene or describe what you need.",
      ),
    );
    this.renderRunningState();
    this.renderRequests();
    this.renderThreads();
    if (!this.shell.hidden) void this.loadModelOptions();
  }

  private settingsKey(): string {
    const scope = new URL(this.apiUrl("/codex/models"));
    scope.searchParams.delete("editorSession");
    return "cadground.chatSettings:" + JSON.stringify([scope.href, this.activeThreadId ?? "new"]);
  }

  private selectedSettings(): ChatSettings {
    const selected = this.element<HTMLSelectElement>("#codex-chat-model").value;
    const custom = selected === "__custom__";
    const model = custom ? this.element<HTMLInputElement>("#codex-chat-custom-model").value.trim() : selected;
    const effort = this.element<HTMLSelectElement>("#codex-chat-effort");
    return { ...(model ? { model } : {}), ...(custom ? { modelMode: "custom" as const } : !model ? { modelMode: "auto" as const } : {}),
      ...(!effort.hidden && effort.value ? { effort: effort.value } : {}) };
  }

  private saveSettings(): void {
    window.localStorage.setItem(this.settingsKey(), JSON.stringify(this.selectedSettings()));
  }

  private async loadModelOptions(): Promise<void> {
    if (this.shell.hidden) return;
    const loadId = ++this.modelLoadId;
    const key = this.settingsKey();
    const current = () => !this.disposed && loadId === this.modelLoadId && key === this.settingsKey();
    const saved = window.localStorage.getItem(key);
    const settings = saved ? JSON.parse(saved) as ChatSettings : {};
    this.modelOptions = undefined;
    this.element<HTMLSelectElement>("#codex-chat-model").replaceChildren(new Option("Automatic (recommended)", ""));
    this.element("#codex-chat-custom-model-settings").hidden = true;
    this.renderEfforts();
    this.setText("#codex-chat-model-status", "Loading models…");
    try {
      const options = await this.fetchJson<ChatModelOptions & { ok: boolean }>(`/codex/models${this.activeThreadId ? `?threadId=${encodeURIComponent(this.activeThreadId)}` : ""}`);
      if (!current()) return;
      this.modelOptions = options;
      const latest = window.localStorage.getItem(key);
      const preference = latest ? JSON.parse(latest) as ChatSettings : settings;
      const select = this.element<HTMLSelectElement>("#codex-chat-model");
      select.replaceChildren(new Option("Automatic (recommended)", ""),
        ...options.models.map(model => {
          const option = new Option(model.disabledReason ? `${model.name} — ${model.disabledReason}` : model.name, model.value);
          option.disabled = Boolean(model.disabledReason);
          return option;
        }),
        ...(import.meta.env.CADGROUND_LOCAL_MODE === "1" ? [new Option("Advanced: custom model…", "__custom__")] : []));
      const custom = import.meta.env.CADGROUND_LOCAL_MODE === "1" && preference.modelMode === "custom";
      const available = options.models.some(model => model.value === preference.model && !model.disabledReason);
      const stale = preference.modelMode !== "auto" && preference.model && !custom && !available;
      select.value = custom ? "__custom__" : preference.modelMode !== "auto" && available ? preference.model! : "";
      this.element<HTMLInputElement>("#codex-chat-custom-model").value = custom ? preference.model ?? "" : "";
      this.element("#codex-chat-custom-model-settings").hidden = !custom;
      this.renderEfforts(stale ? "" : preference.effort);
      this.saveSettings();
      this.renderModelStatus(stale ? `Saved model ${preference.model} is unavailable. Switched to Automatic.` : options.warning);
    } catch (error) {
      if (current()) this.setText("#codex-chat-model-status", this.errorMessage(error));
    }
  }

  private renderModelStatus(message?: string): void {
    const settings = this.selectedSettings();
    const model = settings.modelMode === "auto" ? this.modelOptions?.defaultModel : settings.model;
    const name = this.modelOptions?.models.find(item => item.value === model)?.name ?? model;
    this.setText("#codex-chat-model-status", message ?? (settings.modelMode === "auto"
      ? name ? `Automatic uses ${name}.` : "Automatic uses the harness default." : ""));
  }

  private showModelSelection(threadId: string): void {
    if (import.meta.env.CADGROUND_LOCAL_MODE !== "1" || this.selectedSettings().modelMode !== "auto") return;
    const selected = this.modelSelections.get(threadId);
    if (!selected) return;
    if (this.modelOptions) this.modelOptions.defaultModel = selected.model;
    this.renderModelStatus(selected.message);
  }

  private renderEfforts(selected = ""): void {
    const input = this.shell.querySelector<HTMLSelectElement>("#codex-chat-model");
    if (!input) return;
    const model = input.value || this.modelOptions?.defaultModel;
    const efforts = this.modelOptions?.models.find(item => item.value === model)?.efforts ?? (input.value ? [] : this.modelOptions?.efforts) ?? [];
    const select = this.element<HTMLSelectElement>("#codex-chat-effort");
    select.replaceChildren(new Option("Harness default", ""), ...efforts.map(value => new Option(value, value)));
    select.value = efforts.includes(selected) ? selected : "";
    select.hidden = efforts.length === 0;
    this.element("#codex-chat-effort-label").hidden = select.hidden;
  }

  private async chooseAttachment(): Promise<void> {
    try {
      const policy = await loadUploadPolicy(urlForWorkspace(sessionHubUrl("/upload-policy"), this.workspaceId));
      const input = this.element<HTMLInputElement>("#codex-chat-file");
      applyUploadAccept(input, policy.fileExtensions);
      input.click();
    } catch (error) {
      this.appendSystemMessage(this.errorMessage(error), true);
    }
  }

  private async attachFile(file: File): Promise<void> {
    if (this.activeTurnId || this.startingTurn || this.voice || this.uploadingPointCloud) return;
    if (this.chatImages.length >= MAX_CHAT_ATTACHMENTS) {
      this.appendSystemMessage(`A message can contain up to ${MAX_CHAT_ATTACHMENTS} files.`, true);
      return;
    }
    const scene = /\.(pcd|ply|e57|las|laz|glb)$/i.test(file.name);
    if (scene && (file.size === 0 || file.size > MAX_POINT_CLOUD_UPLOAD_BYTES)) {
      this.appendSystemMessage(`${file.name}: Point-cloud attachments must be between 1 byte and 1 GiB.`, true);
      return;
    }
    const image = /\.(png|jpe?g|webp)$/i.test(file.name);
    if (image && file.size > MAX_CHAT_IMAGE_BYTES) {
      this.appendSystemMessage("Image attachments cannot exceed 20 MiB each.", true);
      return;
    }
    if (file.size > MAX_PROJECT_FILE_BYTES) {
      this.appendSystemMessage("Project files cannot exceed 8 GiB each.", true);
      return;
    }
    const attachment: ChatImageAttachment = {
      id: MathUtils.generateUUID(), name: file.name, status: "uploading", isFile: !image,
      ...(image ? { previewUrl: URL.createObjectURL(file) } : {}),
    };
    this.chatImages.push(attachment);
    this.renderRunningState();
    await this.uploadChatImage(attachment, file);
    if (attachment.status === "ready" && scene) {
      await this.uploadPointCloud(file, attachment);
    }
  }

  private async uploadPointCloud(file: File, attachment: ChatImageAttachment): Promise<void> {
    if (this.uploadingPointCloud || this.activeTurnId) {
      return;
    }
    this.uploadingPointCloud = true;
    attachment.status = "uploading";
    this.renderRunningState();
    try {
      const result = await this.uploadPointCloudFile(
        file,
        (progress) => this.renderUploadProgress(progress),
      );
      attachment.status = "ready";
      this.appendSystemMessage(
        result.sampled
          ? `${result.name} is loaded in the current scene (${result.pointCount.toLocaleString()} preview points). It is ready for reconstruction.`
          : `${result.name} is loaded in the current scene (${result.pointCount.toLocaleString()} source points). It is ready for reconstruction.`,
      );
    } catch (error) {
      console.error(`Could not upload ${file.name} from the agent chat.`, error);
      attachment.status = "failed";
      attachment.error = `Saved in project, but could not open as a scene: ${this.errorMessage(error)}`;
      this.appendSystemMessage(attachment.error, true);
    } finally {
      this.uploadingPointCloud = false;
      this.renderRunningState();
      this.input().focus();
    }
  }

  private renderUploadProgress(progress: PointCloudUploadProgress): void {
    this.setText("#codex-chat-hint", progress.message);
  }

  private handlePaste(event: ClipboardEvent): void {
    const clipboard = event.clipboardData;
    if (!clipboard) {
      return;
    }
    const images = Array.from(clipboard.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (images.length === 0) {
      return;
    }
    event.preventDefault();
    this.addPastedImages(images);
  }

  private addPastedImages(files: File[]): void {
    const availableSlots = MAX_CHAT_ATTACHMENTS - this.chatImages.length;
    if (availableSlots <= 0) {
      this.appendSystemMessage(
        `A message can contain up to ${MAX_CHAT_ATTACHMENTS} screenshots.`,
        true,
      );
      return;
    }
    if (files.length > availableSlots) {
      this.appendSystemMessage(
        `Only ${availableSlots} more screenshot${availableSlots === 1 ? "" : "s"} can be attached to this message.`,
        true,
      );
    }

    for (const source of files.slice(0, availableSlots)) {
      const extension = CHAT_IMAGE_EXTENSIONS[source.type];
      if (!extension) {
        this.appendSystemMessage(
          "Screenshots must be PNG, JPEG, or WebP images.",
          true,
        );
        continue;
      }
      if (source.size > MAX_CHAT_IMAGE_BYTES) {
        this.appendSystemMessage(
          "Screenshot attachments cannot exceed 20 MiB each.",
          true,
        );
        continue;
      }
      const id = MathUtils.generateUUID();
      const timestamp = new Date().toISOString().replaceAll(":", "-");
      const name = `chat-screenshot-${timestamp}-${id.slice(0, 8)}.${extension}`;
      const file = new File([source], name, {
        type: source.type,
        lastModified: Date.now(),
      });
      const attachment: ChatImageAttachment = {
        id,
        name,
        previewUrl: URL.createObjectURL(file),
        status: "uploading",
      };
      this.chatImages.push(attachment);
      this.renderRunningState();
      void this.uploadChatImage(attachment, file);
    }
  }

  private async uploadChatImage(
    attachment: ChatImageAttachment,
    file: File,
  ): Promise<void> {
    try {
      const policy = await loadUploadPolicy(urlForWorkspace(sessionHubUrl("/upload-policy"), this.workspaceId));
      const rejection = uploadRejection(policy, file.name);
      if (rejection) throw new Error(rejection);
      const body = await this.fetchJson<ProjectFileUploadResponse>(
        "/project-files",
        {
          method: "POST",
          headers: {
            "X-CADground-Filename": encodeURIComponent(file.name),
          },
          body: file,
        },
      );
      attachment.name = body.file.name;
      attachment.path = body.file.path;
      attachment.status = "ready";
    } catch (error) {
      console.error(`Could not save attached file ${file.name}.`, error);
      attachment.status = "failed";
      attachment.error = this.errorMessage(error);
    }
    if (this.disposed) {
      return;
    }
    this.renderRunningState();
  }

  private renderChatImages(): void {
    const container = this.element("#codex-chat-images");
    container.replaceChildren();
    container.hidden = this.chatImages.length === 0;
    const locked = this.startingTurn || Boolean(this.activeTurnId);
    for (const attachment of this.chatImages) {
      const item = document.createElement("article");
      item.className = `codex-chat-composer-image is-${attachment.status}`;
      const image = document.createElement(attachment.previewUrl ? "img" : "span");
      if (image instanceof HTMLImageElement && attachment.previewUrl) {
        image.src = attachment.previewUrl;
        image.alt = attachment.name;
      } else {
        image.textContent = "File";
      }
      const detail = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = attachment.name;
      const status = document.createElement("span");
      status.textContent = attachment.status === "uploading"
        ? "Saving in project…"
        : attachment.status === "ready"
          ? "Ready for agent"
          : attachment.error ?? "Upload failed";
      detail.append(name, status);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.title = `Remove ${attachment.name}`;
      remove.setAttribute("aria-label", `Remove ${attachment.name}`);
      remove.disabled = attachment.status === "uploading" || locked;
      remove.addEventListener("click", () => {
        this.removeChatImage(attachment.id);
      });
      item.append(image, detail, remove);
      container.append(item);
    }
  }

  private removeChatImage(id: string): void {
    const index = this.chatImages.findIndex(
      (attachment) => attachment.id === id,
    );
    if (index === -1) {
      throw new Error(`Could not find chat screenshot ${id}.`);
    }
    const [attachment] = this.chatImages.splice(index, 1);
    if (attachment!.previewUrl) URL.revokeObjectURL(attachment!.previewUrl);
    this.renderRunningState();
    this.input().focus();
  }

  private clearChatImages(): void {
    for (const attachment of this.chatImages) {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    }
    this.chatImages = [];
    this.renderChatImages();
  }

  private async sendMessage(): Promise<void> {
    const input = this.input();
    const message = input.value.trim();
    const unavailableImage = this.chatImages.some(
      (attachment) => attachment.status !== "ready",
    );
    if (
      this.connectionUnavailable || (this.providerError && import.meta.env.CADGROUND_LOCAL_MODE !== "1") ||
      (!message && this.chatImages.length === 0) ||
      this.uploadingPointCloud ||
      this.activeTurnId ||
      (this.stoppingTurn && this.stoppingTurn.threadId === this.activeThreadId) ||
      this.startingTurn ||
      this.voice ||
      unavailableImage
    ) {
      return;
    }
    this.restoreRecentThread = false;
    const messageImages: ChatMessageImage[] = this.chatImages.filter(attachment => !attachment.isFile).map(
      (attachment) => {
        if (!attachment.path) {
          throw new Error(`Screenshot ${attachment.name} has no project path.`);
        }
        return { name: attachment.name, path: attachment.path };
      },
    );
    const imagePaths = messageImages.map((image) => image.path);
    const filePaths = this.chatImages.filter(attachment => attachment.isFile).map(attachment => {
      if (!attachment.path) throw new Error(`File ${attachment.name} has no project path.`);
      return attachment.path;
    });
    input.value = "";
    this.removeEmptyMessage();
    this.appendOptimisticUserMessage(appendChatFileReferences(message, filePaths), messageImages);
    this.setComposerBusy(true);
    const requestRevision = this.streamRevision;
    try {
      const taskViewpoint = this.captureTaskViewpoint?.();
      const threadId = this.activeThreadId;
      const endpoint = threadId ? `/codex/threads/${encodeURIComponent(threadId)}/turns` : "/codex/threads";
      const scope = new URL(this.apiUrl(endpoint));
      scope.searchParams.delete("editorSession");
      const key = "cadground.pendingChat:" + JSON.stringify([scope.href, taskViewpoint?.sceneKey]);
      if (!this.modelOptions) await this.loadModelOptions();
      const settings = this.selectedSettings();
      this.saveSettings();
      const signature = JSON.stringify([message, imagePaths, filePaths, settings]);
      const saved = sessionStorage.getItem(key);
      const previous = saved && JSON.parse(saved) as { signature: string; id: string };
      const requestId = previous && previous.signature === signature ? previous.id : crypto.randomUUID();
      sessionStorage.setItem(key, JSON.stringify({ signature, id: requestId }));
      const payload = JSON.stringify({ message, imagePaths, ...(filePaths.length ? { filePaths } : {}), taskViewpoint, ...settings });
      const headers = { "Content-Type": "application/json", "Idempotency-Key": requestId };
      if (!threadId) {
        this.pendingThreadEvents = [];
        const body = await this.fetchJson<StartThreadResponse>(
          "/codex/threads",
          {
            method: "POST",
            headers,
            body: payload,
          },
        );
        this.activeThreadId = body.thread.id;
        this.showModelSelection(body.thread.id);
        this.saveSettings();
        this.renderedThreadId = body.thread.id;
        if (body.turn) {
          this.applyTurnResponse(body.turn, requestRevision);
          if (body.turn.status === "failed" && !input.value.trim()) input.value = message;
        }
        const pending = this.pendingThreadEvents;
        this.pendingThreadEvents = undefined;
        for (const event of pending) this.handleEvent(event);
        this.renderRequests();
        this.setText("#codex-chat-title", this.threadTitle(body.thread));
        this.element("#codex-chat-archive").hidden = false;
      } else {
        const body = await this.fetchJson<TurnResponse>(
          endpoint,
          {
            method: "POST",
            headers,
            body: payload,
          },
        );
        this.applyTurnResponse(body.turn, requestRevision);
        if (body.turn.status === "failed" && !input.value.trim()) input.value = message;
      }
      sessionStorage.removeItem(key);
      this.clearChatImages();
      this.renderRunningState();
      this.scheduleThreadRefresh();
    } catch (error) {
      this.activeTurnId = undefined;
      this.optimisticMessage?.remove();
      this.optimisticMessage = undefined;
      input.value = message;
      this.appendSystemMessage(this.errorMessage(error), true);
      this.renderRunningState();
    } finally {
      this.pendingThreadEvents = undefined;
      this.setComposerBusy(false);
      input.focus();
    }
  }

  private applyTurnResponse(turn: CodexTurn, requestedAtRevision: number): void {
    const update = this.turnUpdates.get(turn.id);
    const current = turn.status === "inProgress" && update && update.revision > requestedAtRevision
      ? update.turn : turn;
    for (const item of current.items) {
      if ((this.itemRevisions.get(item.id ?? "") ?? 0) <= requestedAtRevision) {
        this.upsertItem(item, true, this.messageTimestamp(item, current), current.id);
      }
    }
    this.renderTurnStatus(current, true);
    this.activeTurnId = current.status === "inProgress" ? current.id : undefined;
  }

  private async stopTurn(): Promise<void> {
    if (!this.activeThreadId || !this.activeTurnId || this.stoppingTurn) {
      return;
    }
    const stopping = { threadId: this.activeThreadId, turnId: this.activeTurnId, requestPending: true };
    const source = this.events;
    const binding = this.apiUrl("/codex/events");
    this.stoppingTurn = stopping;
    this.renderRunningState();
    try {
      await this.fetchJson<JsonResponse>(
        `/codex/threads/${encodeURIComponent(stopping.threadId)}/interrupt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ turnId: stopping.turnId }),
        },
      );
      stopping.requestPending = false;
      if (this.disposed || this.events !== source || this.apiUrl("/codex/events") !== binding ||
          this.activeThreadId !== stopping.threadId) {
        return;
      }
      // The interrupt response confirms command cleanup. Read the saved status as
      // well, because its completion event may be delayed or lost.
      await this.selectThread(stopping.threadId, false);
      this.scheduleThreadRefresh();
      if (this.stoppingTurn === stopping) {
        this.scheduleConnectionRecovery();
      }
    } catch (error) {
      stopping.requestPending = false;
      console.error("Could not stop CADground AI turn.", error);
      if (this.stoppingTurn === stopping) {
        this.stoppingTurn = undefined;
        this.appendSystemMessage(this.errorMessage(error), true);
      }
    } finally {
      this.renderRunningState();
    }
  }

  private async archiveThread(): Promise<void> {
    const threadId = this.activeThreadId;
    if (!threadId || !window.confirm("Archive this conversation?")) {
      return;
    }
    try {
      await this.fetchJson<JsonResponse>(
        `/codex/threads/${encodeURIComponent(threadId)}/archive`,
        { method: "POST" },
      );
      this.renderNewThread();
      await this.loadThreads();
    } catch (error) {
      this.appendSystemMessage(this.errorMessage(error), true);
    }
  }

  private upsertItem(
    item: CodexThreadItem,
    scroll = true,
    timestamp?: number,
    turnId?: string,
  ): void {
    const follow = scroll && this.isAtBottom();
    if (item.type === "userMessage" && this.optimisticMessage) {
      this.optimisticMessage.remove();
      this.optimisticMessage = undefined;
    }
    const id = item.id;
    if (id && timestamp !== undefined && !this.itemTimestamps.has(id)) {
      this.itemTimestamps.set(id, timestamp);
    }
    const replacement = this.renderItem(
      item,
      id ? this.itemTimestamps.get(id) : timestamp,
    );
    replacement.dataset.codexProgress = this.itemProgress(item);
    replacement.dataset.codexActivityRunning = String(item.status === "inProgress" &&
      ["commandExecution", "mcpToolCall", "fileChange"].includes(item.type));
    const existing = (id ? this.itemElements.get(id) : undefined) ??
      (item.type === "userMessage" && turnId
        ? [...this.turnElements.get(turnId)?.querySelectorAll<HTMLElement>(".codex-chat-message.is-user") ?? []]
          .find(previous => previous.dataset.codexUserInput === replacement.dataset.codexUserInput)
        : undefined);
    const previousId = existing?.dataset.codexItemId;
    if (previousId && previousId !== id) {
      this.itemElements.delete(previousId);
      this.itemTimestamps.delete(previousId);
    }
    replacement.dataset.codexTurnId =
      turnId ?? existing?.dataset.codexTurnId ?? this.activeTurnId ?? "pending";
    const failed =
      item.status === "failed" || item.error != null ||
      (typeof item.exitCode === "number" && item.exitCode !== 0);
    if (item.type === "turnError") {
      replacement.dataset.codexTaskFailed = "true";
    }
    if (failed && replacement.classList.contains("codex-chat-activity")) {
      replacement.dataset.codexActivityFailed = "true";
      replacement.querySelector("summary")!.textContent += " (failed)";
    }
    if (existing) {
      if (existing instanceof HTMLDetailsElement && replacement instanceof HTMLDetailsElement) {
        replacement.open = existing.open;
      }
      if (existing.dataset.codexTurnId !== replacement.dataset.codexTurnId) {
        const previousTurn = this.turnElements.get(existing.dataset.codexTurnId!);
        const previousDetails = previousTurn?.querySelector<HTMLDetailsElement>(
          ".codex-chat-details",
        );
        const nextDetails = this.turnElements.get(replacement.dataset.codexTurnId!)
          ?.querySelector(".codex-chat-details");
        if (previousDetails?.open && !nextDetails) {
          this.openDetails.add(replacement.dataset.codexTurnId!);
        }
        Array.from(previousTurn!.querySelectorAll<HTMLElement>("[data-codex-failed-item]"))
          .find((notice) => notice.dataset.codexFailedItem === existing.dataset.codexItemId)?.remove();
        existing.remove();
        this.appendTurnItem(replacement, replacement.dataset.codexTurnId);
        if (previousDetails?.querySelector(".codex-chat-details-content")!.childElementCount === 0) {
          previousDetails.remove();
        }
        if (previousTurn?.childElementCount === 0) {
          previousTurn.remove();
          this.turnElements.delete(existing.dataset.codexTurnId!);
          this.openDetails.delete(existing.dataset.codexTurnId!);
        }
      } else {
        existing.replaceWith(replacement);
        if (replacement.classList.contains("codex-chat-activity")) {
          this.renderActivityFailure(replacement);
        }
      }
    } else {
      this.removeEmptyMessage();
      this.appendTurnItem(replacement, replacement.dataset.codexTurnId);
    }
    if (id) {
      this.itemElements.set(id, replacement);
    }
    this.renderProgress();
    if (follow) {
      this.scrollToBottom();
    }
  }

  private turnElement(turnId: string): HTMLElement {
    let turn = this.turnElements.get(turnId);
    if (!turn) {
      turn = document.createElement("section");
      turn.dataset.codexTurnId = turnId;
      this.turnElements.set(turnId, turn);
      this.element("#codex-chat-messages").append(turn);
    }
    return turn;
  }

  private appendTurnItem(item: HTMLElement, turnId = "pending"): void {
    const turn = this.turnElement(turnId);
    if (!item.classList.contains("codex-chat-activity")) {
      turn.append(item);
      return;
    }
    let details = turn.querySelector<HTMLDetailsElement>(".codex-chat-details");
    if (!details) {
      details = document.createElement("details");
      details.className = "codex-chat-details";
      details.open = this.openDetails.has(turnId);
      const summary = document.createElement("summary");
      summary.textContent = "Details";
      const content = document.createElement("div");
      content.className = "codex-chat-details-content";
      details.append(summary, content);
      const disclosure = details;
      details.addEventListener("toggle", () => {
        if (disclosure.isConnected) {
          if (disclosure.open) {
            this.openDetails.add(turnId);
          } else {
            this.openDetails.delete(turnId);
          }
        }
      });
      turn.append(details);
    }
    details.querySelector(".codex-chat-details-content")!.append(item);
    this.renderActivityFailure(item);
  }

  private renderActivityFailure(item: HTMLElement): void {
    const turn = this.turnElements.get(item.dataset.codexTurnId!);
    const existing = Array.from(turn!.querySelectorAll<HTMLElement>("[data-codex-failed-item]"))
      .find((notice) => notice.dataset.codexFailedItem === item.dataset.codexItemId);
    existing?.remove();
    if (item.dataset.codexTaskFailed === "true" && turn!.dataset.codexTurnStatus === "failed" && turn!.dataset.codexAllowancePaused !== "true") {
      const notice = document.createElement("p");
      notice.className = "codex-chat-system is-error";
      notice.setAttribute("role", "alert");
      notice.dataset.codexFailedItem = item.dataset.codexItemId ?? "";
      notice.textContent = turn!.dataset.codexFailureMessage || "CADground AI could not complete this task. Open Details for more information.";
      turn!.append(notice);
    }
  }

  private clearInterruptedRequests(threadId: string, turnId: string): void {
    for (const [id, event] of this.pendingRequests) {
      if (event.kind === "request" && this.eventThreadId(event.params) === threadId &&
          (event.params.turnId === turnId ||
            (event.params.turnId === undefined && this.activeThreadId === threadId && this.activeTurnId === turnId))) {
        this.pendingRequests.delete(id);
      }
    }
    this.renderRequests();
  }

  private renderTurnStatus(turn: CodexTurn, scroll = false): void {
    if (turn.status === "interrupted" && this.activeThreadId) {
      this.clearInterruptedRequests(this.activeThreadId, turn.id);
    }
    const section = this.turnElement(turn.id);
    section.dataset.codexTurnStatus = turn.status;
    const failure = modelUnavailable(turn.error)
      ? "This model is unavailable with your current login. Choose Automatic or another listed model. The provider's error is available in Details."
      : this.recordValue<{ message?: string }>(turn.error)?.message;
    section.dataset.codexFailureMessage = import.meta.env.CADGROUND_LOCAL_MODE === "1" ? failure ?? "" : "";
    if (scroll && turn.status === "failed" && import.meta.env.CADGROUND_LOCAL_MODE === "1" && !this.input().value.trim() &&
        !(this.startingTurn && this.selectedSettings().modelMode === "auto" && modelUnavailable(turn.error))) {
      const message = turn.items.find(item => item.type === "userMessage");
      if (message) this.input().value = this.userInputText(message.content);
    }
    const allowance = turn.status === "failed" ? allowanceFailure(turn.error) : undefined;
    section.dataset.codexAllowancePaused = String(Boolean(allowance));
    section.querySelector("[data-codex-allowance]")?.remove();
    if (allowance) {
      this.clearInterruptedRequests(this.activeThreadId!, turn.id);
      this.renderAllowancePause(turn.id, allowance);
    }
    section.querySelector("[data-codex-interruption]")?.remove();
    if (turn.status === "interrupted") {
      const notice = document.createElement("p");
      notice.className = "codex-chat-system";
      notice.dataset.codexInterruption = turn.id;
      notice.setAttribute("role", "status");
      notice.textContent = turn.interruptionReason ?? "This task was interrupted before it finished. Saved work is still available. Send a message to continue.";
      section.append(notice);
      if (scroll && this.isAtBottom()) {
        this.scrollToBottom();
      }
    }
    if (turn.status === "completed") {
      // A failed probe can be recovered by a later step. Keep its diagnostic in
      // Details without presenting the successfully completed task as failed.
      section.querySelectorAll("[data-codex-failed-item]").forEach((notice) => notice.remove());
    }
    if (turn.status === "failed" && !allowance) {
      this.upsertItem({
        type: "turnError", id: `${turn.id}:error`, status: "failed", error: turn.error,
      }, scroll, undefined, turn.id);
    }
  }

  private renderAllowancePause(turnId: string, message: string): void {
    const section = this.turnElement(turnId);
    section.dataset.codexAllowancePaused = "true";
    section.querySelectorAll("[data-codex-allowance], [data-codex-failed-item]").forEach(notice => notice.remove());
    const notice = document.createElement("p");
    notice.className = "codex-chat-system";
    notice.dataset.codexAllowance = turnId;
    notice.setAttribute("role", "status");
    notice.textContent = message;
    section.append(notice);
  }

  private renderItem(
    item: CodexThreadItem,
    timestamp?: number,
  ): HTMLElement {
    if (item.type === "userMessage") {
      return this.messageItem(
        "user",
        this.userInputText(item.content),
        item.id,
        this.userInputImages(item.content),
        timestamp,
      );
    }
    if (item.type === "agentMessage") {
      return this.messageItem(
        "assistant",
        item.text ?? "",
        item.id,
        [],
        timestamp,
      );
    }
    if (item.type === "plan") {
      return this.activityItem("Plan", item.text ?? "", item.id);
    }
    if (item.type === "reasoning") {
      return this.activityItem(
        "Working notes",
        item.summary?.join("\n") ?? "",
        item.id,
      );
    }
    if (item.type === "commandExecution") {
      const article = this.activityItem(
        item.status === "inProgress" ? "Running command" : "Command",
        item.command ?? "",
        item.id,
      );
      const output = document.createElement("pre");
      output.dataset.codexItemPart = "output";
      output.textContent = item.aggregatedOutput ?? "";
      if (typeof item.exitCode === "number" && item.exitCode !== 0) {
        output.textContent += `\nExit code: ${item.exitCode}`;
      }
      if (output.textContent) {
        article.append(output);
      }
      return article;
    }
    if (item.type === "fileChange") {
      return this.activityItem(
        `${item.status === "inProgress" ? "Editing" : "Changed"} ${item.changes?.length ?? 0} file${item.changes?.length === 1 ? "" : "s"}`,
        this.pretty(item.changes),
        item.id,
      );
    }
    if (item.type === "mcpToolCall") {
      const label = this.humanize(item.tool ?? "Scene activity");
      const detail = [
        item.arguments === undefined
          ? ""
          : `Arguments\n${this.pretty(item.arguments)}`,
        item.result === null || item.result === undefined
          ? ""
          : `Result\n${this.pretty(item.result)}`,
        item.error === null || item.error === undefined
          ? ""
          : `Error\n${this.pretty(item.error)}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      return this.activityItem(label, detail, item.id);
    }
    return this.activityItem(
      this.humanize(item.type),
      this.pretty(item),
      item.id,
    );
  }

  private itemProgress(item: CodexThreadItem): string {
    if (item.type === "userMessage" || item.type === "turnError") {
      return "";
    }
    if (item.type === "reasoning") {
      return "Thinking…";
    }
    if (item.type === "agentMessage") {
      return "Writing a reply…";
    }
    if (item.type === "commandExecution") {
      return item.status === "inProgress" ? "Running a command…" : "Last step: command finished";
    }
    if (item.type === "mcpToolCall") {
      const tool = this.humanize(item.tool ?? "Scene tool");
      return item.status === "inProgress" ? `Running: ${tool}` : `Last tool: ${tool}`;
    }
    if (item.type === "fileChange") {
      return item.status === "inProgress" ? "Editing project files…" : "Last step: file changes";
    }
    if (item.type === "webSearch") {
      return "Searching the web…";
    }
    if (item.type === "plan") {
      return "Updating the plan…";
    }
    return `Working: ${this.humanize(item.type)}`;
  }

  private messageItem(
    role: "user" | "assistant",
    text: string,
    id?: string,
    images: ChatMessageImage[] = [],
    timestamp?: number,
  ): HTMLElement {
    const article = document.createElement("article");
    article.className = `codex-chat-message is-${role}`;
    if (role === "user") {
      article.dataset.codexUserInput = JSON.stringify([text, images.map(image => image.path)]);
    }
    if (id) {
      article.dataset.codexItemId = id;
    }
    const label = document.createElement("span");
    label.className = "codex-chat-message-label";
    label.textContent = role === "user" ? "You" : "CADground AI";
    const meta = document.createElement("div");
    meta.className = "codex-chat-message-meta";
    meta.append(label);
    if (timestamp !== undefined) {
      const instant = new Date(timestamp * 1_000);
      const time = document.createElement("time");
      time.className = "codex-chat-message-time";
      time.dateTime = instant.toISOString();
      time.textContent = this.formatTime(timestamp);
      meta.append(time);
    }
    const content = document.createElement("div");
    content.className = "codex-chat-message-content";
    content.dataset.codexItemPart = "content";
    renderMarkdown(content, text, {
      projectFileUrl: (path) => this.projectFileUrl(path),
      openProjectImage: (url, name, opener) => this.openProjectImage(url, name, opener),
    });
    if (images.length > 0) {
      const gallery = document.createElement("div");
      gallery.className = "codex-chat-message-images";
      for (const messageImage of images) {
        const link = document.createElement("a");
        link.className = "codex-chat-message-image";
        link.href = this.projectFileUrl(messageImage.path);
        link.addEventListener("click", (event) => {
          event.preventDefault();
          this.openProjectImage(link.href, messageImage.name, link);
        });
        const image = document.createElement("img");
        image.src = link.href;
        image.alt = messageImage.name;
        image.loading = "lazy";
        const name = document.createElement("span");
        name.textContent = messageImage.name;
        link.append(image, name);
        gallery.append(link);
      }
      content.append(gallery);
    }
    article.append(meta, content);
    return article;
  }

  private activityItem(
    title: string,
    detail: string,
    id?: string,
  ): HTMLElement {
    const details = document.createElement("details");
    details.className = "codex-chat-activity";
    if (id) {
      details.dataset.codexItemId = id;
    }
    const summary = document.createElement("summary");
    summary.textContent = title;
    const content = document.createElement("pre");
    content.dataset.codexItemPart = "content";
    content.textContent = detail;
    details.append(summary, content);
    return details;
  }

  private appendDelta(
    params: Record<string, unknown>,
    part: "content" | "output",
    timestamp?: number,
    type = "agentMessage",
  ): void {
    const follow = this.isAtBottom();
    const itemId = params.itemId;
    const delta = params.delta;
    if (typeof itemId !== "string" || typeof delta !== "string") {
      return;
    }
    let item = this.itemElements.get(itemId);
    if (!item) {
      this.upsertItem({ type, id: itemId, text: "", status: "inProgress" }, false, timestamp, this.eventTurnId(params));
      item = this.itemElements.get(itemId)!;
    }
    let target = item.querySelector<HTMLElement>(
      `[data-codex-item-part="${part}"]`,
    );
    if (!target) {
      target = document.createElement("pre");
      target.dataset.codexItemPart = part;
      item.append(target);
    }
    if (target.classList.contains("codex-chat-message-content")) {
      renderMarkdown(
        target,
        `${target.dataset.codexMarkdown ?? ""}${delta}`,
        {
          projectFileUrl: (path) => this.projectFileUrl(path),
          openProjectImage: (url, name, opener) => this.openProjectImage(url, name, opener),
        },
      );
    } else {
      target.textContent = `${target.textContent ?? ""}${delta}`;
    }
    if (follow) {
      this.scrollToBottom();
    }
  }

  private eventTurnId(params: Record<string, unknown>): string | undefined {
    return typeof params.turnId === "string" ? params.turnId : this.activeTurnId;
  }

  private appendOptimisticUserMessage(
    message: string,
    images: ChatMessageImage[],
  ): void {
    const item = this.messageItem(
      "user",
      message,
      undefined,
      images,
      Date.now() / 1_000,
    );
    item.classList.add("is-optimistic");
    this.optimisticMessage = item;
    this.element("#codex-chat-messages").append(item);
    this.scrollToBottom();
  }

  private appendSystemMessage(message: string, error = false): void {
    this.removeEmptyMessage();
    const previous = this.element("#codex-chat-messages").lastElementChild;
    // Recovery may retry the same failed history request for a long outage.
    if (error && previous?.classList.contains("codex-chat-system") &&
        previous.classList.contains("is-error") && previous.textContent === message) return;
    const article = document.createElement("article");
    article.className = `codex-chat-system${error ? " is-error" : ""}`;
    article.textContent = message;
    this.element("#codex-chat-messages").append(article);
    this.scrollToBottom();
  }

  private renderRequests(): void {
    const container = this.element("#codex-chat-requests");
    const focused = container.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const previousQuestions = new Map(Array.from(container.querySelectorAll<HTMLElement>("[data-question-id]"))
      .map(card => [card.dataset.questionId, card]));
    const expanded = new Set(
      Array.from(container.querySelectorAll<HTMLElement>("[data-codex-request-id]"))
        .filter((card) => card.querySelector<HTMLDetailsElement>("details")?.open)
        .map((card) => card.dataset.codexRequestId),
    );
    container.replaceChildren();
    const questions = [...this.questions.values()].filter(question => question.threadId === this.activeThreadId);
    questions.sort((a, b) => Number(a.delivery === "delivered") - Number(b.delivery === "delivered") || a.createdAt - b.createdAt);
    for (const question of questions) {
      const previous = previousQuestions.get(question.id);
      const card = previous?.dataset.questionVersion === String(question.updatedAt) ? previous
        : chatQuestionCard(question, answer => this.answerQuestion(question, answer));
      container.append(card);
    }
    for (const event of this.pendingRequests.values()) {
      if (event.kind !== "request") {
        continue;
      }
      const threadId = this.eventThreadId(event.params);
      if (threadId && threadId !== this.activeThreadId) {
        continue;
      }
      const card = this.requestCard(event);
      const detail = card.querySelector<HTMLDetailsElement>("details");
      if (detail && expanded.has(String(event.requestId))) {
        detail.open = true;
      }
      container.append(card);
    }
    if (focused?.isConnected) focused.focus({ preventScroll: true });
  }

  private updateQuestion(question: ChatQuestion): void {
    const previous = this.questions.get(question.id);
    if (!previous || question.updatedAt > previous.updatedAt) this.questions.set(question.id, question);
  }

  private async answerQuestion(question: ChatQuestion, answer: string | null): Promise<void> {
    if (this.connectionUnavailable) throw new Error("Reconnect before sending your answer. Your draft is kept.");
    const binding = this.events;
    const revision = this.streamRevision;
    const settings = this.selectedSettings();
    const response = await this.fetchJson<JsonResponse & { question: ChatQuestion; needsTurn: boolean }>(
      `/codex/requests/${encodeURIComponent(question.id)}/respond`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result: { answer } }),
      });
    if (binding !== this.events) return;
    this.updateQuestion(response.question);
    this.renderRequests();
    if (response.needsTurn) {
      const result = await this.fetchJson<JsonResponse & { turn?: CodexTurn; question?: ChatQuestion }>(
        `/codex/threads/${encodeURIComponent(question.threadId)}/turns`, {
          method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": question.id },
          body: JSON.stringify({ questionId: question.id, taskViewpoint: this.captureTaskViewpoint?.(), ...settings }),
        });
      if (binding !== this.events) return;
      if (result.question) this.updateQuestion(result.question);
      if (result.turn && this.activeThreadId === question.threadId) this.applyTurnResponse(result.turn, revision);
      this.renderRequests();
    }
    if (this.activeThreadId === question.threadId) {
      this.renderRunningState();
      this.scheduleThreadRefresh();
    }
  }

  private requestCard(
    event: Extract<CodexStreamEvent, { kind: "request" }>,
  ): HTMLElement {
    const card = document.createElement("section");
    card.className = "codex-chat-request";
    card.dataset.codexRequestId = String(event.requestId);
    const title = document.createElement("strong");
    title.textContent = this.requestTitle(event.method);
    const actions = document.createElement("div");
    actions.className = "codex-chat-request-actions";
    card.append(title);
    if (event.method !== "item/tool/requestUserInput") {
      const context = document.createElement("p");
      context.textContent = typeof event.params.reason === "string"
        ? event.params.reason
        : "Review the requested action in Details before allowing it.";
      const detail = this.activityItem("Details", this.pretty(event.params));
      detail.className = "codex-chat-details";
      card.append(context, detail);
    }

    if (
      event.method === "item/commandExecution/requestApproval" ||
      event.method === "item/fileChange/requestApproval"
    ) {
      actions.append(
        this.requestButton("Allow once", () =>
          this.respondToRequest(event.requestId, { decision: "accept" }),
        ),
        this.requestButton("Allow for conversation", () =>
          this.respondToRequest(event.requestId, {
            decision: "acceptForSession",
          }),
        ),
        this.requestButton("Decline", () =>
          this.respondToRequest(event.requestId, { decision: "decline" }),
          true,
        ),
      );
    } else if (event.method === "item/tool/requestApproval") {
      actions.append(
        this.requestButton("Allow once", () => this.respondToRequest(event.requestId, { decision: "accept" })),
        this.requestButton("Decline", () => this.respondToRequest(event.requestId, { decision: "decline" }), true),
      );
    } else if (event.method === "item/tool/requestUserInput") {
      const form = this.userInputRequest(event);
      card.append(form);
      return card;
    } else if (event.method === "item/permissions/requestApproval") {
      const requested = this.recordValue<{
        network?: unknown;
        fileSystem?: unknown;
      }>(event.params.permissions);
      const granted = {
        ...(requested?.network
          ? { network: requested.network }
          : {}),
        ...(requested?.fileSystem
          ? { fileSystem: requested.fileSystem }
          : {}),
      };
      actions.append(
        this.requestButton("Allow once", () =>
          this.respondToRequest(event.requestId, {
            permissions: granted,
            scope: "turn",
          }),
        ),
        this.requestButton("Decline", () =>
          this.respondToRequest(event.requestId, {
            permissions: {},
            scope: "turn",
          }),
          true,
        ),
      );
    } else if (event.method === "mcpServer/elicitation/request") {
      actions.append(
        this.requestButton("Decline", () =>
          this.respondToRequest(event.requestId, {
            action: "decline",
            content: null,
            _meta: null,
          }),
          true,
        ),
      );
    } else {
      const note = document.createElement("p");
      note.textContent =
        "This request is visible, but the interface cannot answer that request type yet.";
      card.append(note);
      return card;
    }
    card.append(actions);
    return card;
  }

  private userInputRequest(
    event: Extract<CodexStreamEvent, { kind: "request" }>,
  ): HTMLFormElement {
    const form = document.createElement("form");
    form.className = "codex-chat-question-form";
    const questions = Array.isArray(event.params.questions)
      ? event.params.questions
      : [];
    for (const value of questions) {
      const question = this.recordValue<{
        id: string;
        question: string;
        options: Array<{ label: string; description: string }> | null;
      }>(value);
      if (!question || typeof question.id !== "string") {
        continue;
      }
      const label = document.createElement("label");
      label.textContent = question.question;
      let control: HTMLInputElement | HTMLSelectElement;
      if (Array.isArray(question.options) && question.options.length > 0) {
        const select = document.createElement("select");
        for (const option of question.options) {
          select.add(new Option(option.label, option.label));
        }
        control = select;
      } else {
        const input = document.createElement("input");
        input.type = "text";
        control = input;
      }
      control.name = question.id;
      control.required = true;
      label.append(control);
      form.append(label);
    }
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = "Answer";
    form.append(submit);
    form.addEventListener("submit", (submitEvent) => {
      submitEvent.preventDefault();
      const answers: Record<string, { answers: string[] }> = {};
      const data = new FormData(form);
      for (const [id, answer] of data.entries()) {
        answers[id] = { answers: [String(answer)] };
      }
      void this.respondToRequest(event.requestId, { answers });
    });
    return form;
  }

  private requestButton(
    label: string,
    action: () => Promise<void>,
    danger = false,
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.classList.toggle("is-danger", danger);
    button.addEventListener("click", () => {
      button.disabled = true;
      void action().finally(() => {
        button.disabled = false;
      });
    });
    return button;
  }

  private async respondToRequest(
    requestId: CodexRequestId,
    result: unknown,
  ): Promise<void> {
    try {
      await this.fetchJson<JsonResponse>(
        `/codex/requests/${encodeURIComponent(String(requestId))}/respond`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ result }),
        },
      );
      this.pendingRequests.delete(String(requestId));
      this.renderRequests();
    } catch (error) {
      this.appendSystemMessage(this.errorMessage(error), true);
    }
  }

  private renderRunningState(): void {
    const running = Boolean(this.activeTurnId);
    const stopping = this.stoppingTurn !== undefined &&
      this.stoppingTurn.threadId === this.activeThreadId &&
      (this.stoppingTurn.requestPending || this.stoppingTurn.turnId === this.activeTurnId);
    if (this.stoppingTurn && !stopping) {
      this.stoppingTurn = undefined;
    }
    this.renderProgress();
    const uploadingImages = this.chatImages.some(
      (attachment) => attachment.status === "uploading",
    );
    const failedImages = this.chatImages.some(
      (attachment) => attachment.status === "failed",
    );
    const blocked = running || stopping || this.uploadingPointCloud || this.startingTurn;
    this.element("#codex-chat-suggestions").hidden = Boolean(this.activeThreadId) || blocked || Boolean(this.voice);
    const providerSelect = this.shell.querySelector<HTMLSelectElement>("#codex-chat-provider");
    if (providerSelect) providerSelect.disabled = blocked || Boolean(this.voice) || this.threads.some((thread) => thread.status.type === "active");
    this.input().disabled = blocked;
    this.element<HTMLButtonElement>("#codex-chat-send").disabled =
      blocked || this.connectionUnavailable || (this.providerError && import.meta.env.CADGROUND_LOCAL_MODE !== "1") || Boolean(this.voice) || uploadingImages || failedImages;
    this.element<HTMLButtonElement>("#codex-chat-attach").disabled =
      blocked || this.connectionUnavailable || Boolean(this.voice) || uploadingImages;
    this.renderVoiceControls(blocked || this.connectionUnavailable);
    this.element("#codex-chat-stop").hidden = !running && !stopping;
    this.element<HTMLButtonElement>("#codex-chat-stop").disabled = stopping;
    this.renderChatImages();
    if (this.connectionUnavailable) {
      this.setText("#codex-chat-hint", "Connection lost. Your draft is kept; history and task status will refresh automatically.");
      return;
    }
    if (this.uploadingPointCloud) {
      return;
    }
    if (running || stopping) {
      this.setText(
        "#codex-chat-hint",
        stopping ? "Stop requested. Waiting for task status…" : "CADground AI is working…",
      );
      return;
    }
    if (this.startingTurn) {
      this.setText("#codex-chat-hint", "Starting CADground AI…");
      return;
    }
    if (uploadingImages) {
      this.setText(
        "#codex-chat-hint",
        "Saving attached file in the project…",
      );
      return;
    }
    if (failedImages) {
      this.setText(
        "#codex-chat-hint",
        "Remove the failed attachment to continue.",
      );
      return;
    }
    if (this.chatImages.length > 0) {
      this.setText(
        "#codex-chat-hint",
        `${this.chatImages.length} file${this.chatImages.length === 1 ? "" : "s"} ready · Enter to send`,
      );
      return;
    }
    this.setText(
      "#codex-chat-hint",
      "Paste screenshots with Ctrl+V · Enter to send",
    );
  }

  private renderProgress(): void {
    const running = Boolean(this.activeTurnId);
    const stopping = this.stoppingTurn?.threadId === this.activeThreadId && Boolean(this.stoppingTurn);
    const busy = running || stopping || this.startingTurn;
    const items = Array.from(this.itemElements.values()).filter((item) =>
      item.dataset.codexTurnId === this.activeTurnId && item.dataset.codexProgress).reverse();
    // Keep a running tool visible even if another tool completes in parallel.
    const latest = items.find((item) => item.dataset.codexActivityRunning === "true") ?? items[0];
    let progressMessage = "";
    if (busy) {
      if (this.connectionUnavailable) {
        progressMessage = navigator.onLine ? "Reconnecting to check your request…" : "Offline. Waiting to reconnect…";
      } else if (this.providerError) {
        progressMessage = this.providerMessage;
      } else if (stopping) {
        progressMessage = "Stopping CADground AI…";
      } else if (running) {
        progressMessage = latest?.dataset.codexProgress || "CADground AI is working…";
      } else {
        progressMessage = "Starting CADground AI…";
      }
    }
    const progress = this.element("#codex-chat-progress");
    progress.hidden = !busy;
    progress.classList.toggle("is-unavailable", this.connectionUnavailable || this.providerError);
    this.setText("#codex-chat-progress-label", progressMessage);
    if (!this.connectionUnavailable && !this.providerError) {
      const message = running && !stopping ? "CADground AI is working…" : progressMessage || this.providerMessage;
      this.setText("#codex-chat-connection", message);
      const connection = this.element("#codex-chat-connection");
      connection.title = message;
      connection.classList.remove("is-error");
    }
    for (const [turnId, turn] of this.turnElements) {
      const details = turn.querySelector<HTMLDetailsElement>(".codex-chat-details");
      if (!details) {
        continue;
      }
      const active = turnId === this.activeTurnId && busy;
      const summary = details.querySelector("summary")!;
      const text = active ? `Details · ${progressMessage}` : "Details";
      if (summary.textContent !== text) {
        summary.textContent = text;
      }
      details.classList.toggle("is-running", active && !this.connectionUnavailable && !this.providerError);
    }
  }

  private voiceMimeType(): string | undefined {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      return undefined;
    }
    return VOICE_MIME_TYPES.find((mime) => MediaRecorder.isTypeSupported(mime));
  }

  private renderVoiceControls(blocked: boolean): void {
    const microphone = this.element<HTMLButtonElement>("#codex-chat-voice");
    const supported = Boolean(this.voiceMimeType());
    microphone.hidden = Boolean(this.voice) || import.meta.env.CADGROUND_LOCAL_MODE === "1";
    microphone.disabled = blocked || !supported;
    microphone.title = supported ? "Dictate a message" : "Voice input is unavailable in this browser. Use Chrome or Safari over HTTPS.";
    microphone.setAttribute("aria-label", microphone.title);
    this.element("#codex-chat-voice-finish").hidden = this.voice?.state !== "recording";
    this.element("#codex-chat-voice-cancel").hidden = !this.voice;
  }

  private voiceStatus(message: string, error = false): void {
    const status = this.element("#codex-chat-voice-status");
    status.hidden = !message;
    if (status.textContent !== message) {
      status.textContent = message;
    }
    status.classList.toggle("is-error", error);
  }

  private async startVoice(): Promise<void> {
    if (this.disposed || this.voice || this.activeTurnId || this.startingTurn || this.uploadingPointCloud) {
      return;
    }
    const mimeType = this.voiceMimeType();
    if (!mimeType) {
      this.voiceStatus("Voice input is unavailable in this browser. Use Chrome or Safari over HTTPS.", true);
      return;
    }
    const recording: VoiceRecording = {
      state: "requesting", controller: new AbortController(), chunks: [], bytes: 0,
    };
    this.voice = recording;
    this.voiceStatus("Allow microphone access to start dictating…");
    this.renderRunningState();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (this.voice !== recording) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      recording.stream = stream;
      const recorder = new MediaRecorder(stream, { mimeType });
      recording.recorder = recorder;
      recorder.ondataavailable = (event) => {
        if (this.voice !== recording || event.data.size === 0) {
          return;
        }
        recording.bytes += event.data.size;
        if (recording.bytes > MAX_VOICE_BYTES) {
          this.failVoice(recording, "Recording exceeds 10 MiB. Try a shorter message.");
          return;
        }
        recording.chunks.push(event.data);
      };
      recorder.onerror = () => this.failVoice(recording, "Microphone recording failed. Please try again.");
      recorder.onstop = () => { void this.transcribeVoice(recording); };
      recorder.start(1_000);
      recording.startedAt = Date.now();
      recording.state = "recording";
      const tick = () => {
        if (this.voice !== recording) {
          return;
        }
        const elapsed = Math.floor((Date.now() - recording.startedAt!) / 1_000);
        if (elapsed >= MAX_VOICE_SECONDS) {
          this.finishVoice();
          return;
        }
        this.voiceStatus(`Recording · ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")} / 2:00`);
      };
      recording.timer = window.setInterval(tick, 250);
      tick();
      this.renderRunningState();
      this.element("#codex-chat-voice-finish").focus();
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      const message = name === "NotAllowedError"
        ? "Microphone access was denied. Allow microphone access in your browser and try again."
        : name === "NotFoundError"
          ? "No microphone was found. Connect a microphone and try again."
          : name === "NotReadableError"
            ? "The microphone is unavailable or in use by another application."
            : "Could not start microphone recording. Please try again.";
      this.failVoice(recording, message);
    }
  }

  private finishVoice(): void {
    const recording = this.voice;
    if (recording?.state !== "recording") {
      return;
    }
    recording.state = "transcribing";
    window.clearInterval(recording.timer);
    this.voiceStatus("Transcribing… You can cancel or continue editing your draft.");
    this.renderRunningState();
    recording.recorder!.stop();
    recording.stream!.getTracks().forEach((track) => track.stop());
  }

  private async transcribeVoice(recording: VoiceRecording): Promise<void> {
    if (this.voice !== recording) {
      return;
    }
    // A device may stop by itself; release its tracks and timer as well.
    recording.state = "transcribing";
    window.clearInterval(recording.timer);
    recording.stream!.getTracks().forEach((track) => track.stop());
    this.voiceStatus("Transcribing… You can cancel or continue editing your draft.");
    this.renderRunningState();
    const audio = new Blob(recording.chunks, { type: recording.recorder!.mimeType });
    if (audio.size === 0) {
      this.failVoice(recording, "No audio was recorded. Please try again.");
      return;
    }
    try {
      const response = await fetch(this.apiUrl("/voice/transcriptions"), {
        method: "POST", headers: { "Content-Type": audio.type }, body: audio,
        signal: AbortSignal.any([recording.controller.signal, AbortSignal.timeout(75_000)]),
      });
      const body = await response.json() as JsonResponse & { text?: string };
      if (this.voice !== recording) {
        return;
      }
      if (!response.ok || !body.ok) {
        throw new Error(body.error ?? `Voice transcription failed (${response.status}). Please try again.`);
      }
      const text = body.text?.trim();
      if (!text) {
        throw new Error("No speech was recognized. Please try again.");
      }
      const input = this.input();
      const separator = input.value && !/\s$/.test(input.value) ? "\n" : "";
      if (input.value.length + separator.length + text.length > input.maxLength) {
        throw new Error("The transcribed text exceeds the message limit. Shorten your draft and try again.");
      }
      input.value += separator + text;
      this.cancelVoice();
      this.voiceStatus("Dictation added to your draft. Review it, then send.");
      input.focus();
    } catch (error) {
      this.failVoice(recording, error instanceof Error && error.name === "TimeoutError"
        ? "Voice transcription timed out. Please try a shorter recording."
        : this.errorMessage(error));
    }
  }

  private failVoice(recording: VoiceRecording, message: string): void {
    if (this.voice !== recording) {
      return;
    }
    this.cancelVoice();
    this.voiceStatus(message, true);
    this.element("#codex-chat-voice").focus();
  }

  private cancelVoice(): void {
    const recording = this.voice;
    if (!recording) {
      return;
    }
    this.voice = undefined;
    recording.controller.abort();
    window.clearInterval(recording.timer);
    if (recording.recorder) {
      recording.recorder.ondataavailable = null;
      recording.recorder.onstop = null;
      recording.recorder.onerror = null;
      if (recording.recorder.state !== "inactive") {
        recording.recorder.stop();
      }
    }
    recording.stream?.getTracks().forEach((track) => track.stop());
    recording.chunks.length = 0;
    this.voiceStatus("");
    this.renderRunningState();
  }

  private setComposerBusy(busy: boolean): void {
    this.startingTurn = busy;
    this.renderRunningState();
  }

  private scheduleThreadRefresh(): void {
    if (this.threadRefreshTimer) {
      window.clearTimeout(this.threadRefreshTimer);
    }
    this.threadRefreshTimer = window.setTimeout(() => {
      this.threadRefreshTimer = undefined;
      if (!this.shell.hidden) {
        void this.loadThreads();
      }
    }, THREAD_REFRESH_DELAY_MS);
  }

  private eventThreadId(params: Record<string, unknown>): string | undefined {
    if (typeof params.threadId === "string") {
      return params.threadId;
    }
    const thread = this.recordValue<{ id?: string }>(params.thread);
    return typeof thread?.id === "string" ? thread.id : undefined;
  }

  private eventMessage(params: Record<string, unknown>): string {
    if (modelUnavailable(params.error ?? params)) return "The selected model is unavailable with your current login.";
    if (typeof params.message === "string") {
      return params.message;
    }
    const error = this.recordValue<{ message?: string }>(params.error);
    return typeof error?.message === "string" ? error.message : "";
  }

  private requestTitle(method: string): string {
    if (method === "item/tool/requestApproval") return "The harness requests permission to use a tool";
    if (method.includes("commandExecution")) {
      return "CADground AI wants to run a command";
    }
    if (method.includes("fileChange")) {
      return "CADground AI wants to change files";
    }
    if (method.includes("requestUserInput")) {
      return "CADground AI needs your answer";
    }
    if (method.includes("permissions")) {
      return "CADground AI requests additional access";
    }
    if (method.includes("elicitation")) {
      return "CADground AI needs additional input";
    }
    return this.humanize(method);
  }

  private userInputText(value: unknown): string {
    if (!Array.isArray(value)) {
      return "";
    }
    return value
      .map((item) => this.recordValue<CodexUserInput>(item))
      .filter((item): item is CodexUserInput => Boolean(item))
      .map((item) => {
        if (item.type === "text") {
          return item.text ?? "";
        }
        if (item.type === "localImage" || item.type === "image") {
          return "";
        }
        return item.path ?? item.url ?? item.name ?? `[${item.type}]`;
      })
      .filter(Boolean)
      .join("\n");
  }

  private userInputImages(value: unknown): ChatMessageImage[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .map((item) => this.recordValue<CodexUserInput>(item))
      .filter(
        (item): item is CodexUserInput & { path: string } =>
          item?.type === "localImage" && typeof item.path === "string",
      )
      .map((item) => ({
        name: item.path.split(/[\\/]/).at(-1) ?? "Screenshot",
        path: item.path,
      }));
  }

  private threadTitle(thread: CodexThread): string {
    const title =
      thread.name?.trim() || thread.preview.trim() || "Untitled conversation";
    if (title.length <= 120) {
      return title;
    }
    return `${title.slice(0, 117).trimEnd()}…`;
  }

  private formatTime(timestamp: number): string {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(timestamp * 1_000));
  }

  private messageTimestamp(
    item: CodexThreadItem,
    turn?: CodexTurn,
  ): number | undefined {
    const timestamp = item.startedAtMs ?? item.completedAtMs;
    if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
      return timestamp / 1_000;
    }
    if (item.type === "userMessage" && turn?.items.find(entry => entry.type === "userMessage") === item) {
      return turn.startedAt ?? undefined;
    }
    return undefined;
  }

  private eventTimestamp(event: CodexStreamEvent): number {
    if (
      event.kind === "notification" &&
      event.emittedAtMs !== undefined &&
      Number.isFinite(event.emittedAtMs)
    ) {
      return event.emittedAtMs / 1_000;
    }
    return Date.now() / 1_000;
  }

  private humanize(value: string): string {
    const part = value.split("/").at(-1) ?? value;
    return part
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replaceAll("_", " ")
      .replace(/^./, (character) => character.toUpperCase());
  }

  private pretty(value: unknown): string {
    if (typeof value === "string") {
      return value;
    }
    return JSON.stringify(value, null, 2) ?? "";
  }

  private recordValue<T>(value: unknown): T | undefined {
    if (value && typeof value === "object") {
      return value as T;
    }
    return undefined;
  }

  private setConnection(message: string, error = false): void {
    const status = this.element("#codex-chat-connection");
    if (status.textContent !== message) {
      status.textContent = message;
    }
    status.classList.toggle("is-error", error);
    status.title = message;
    this.renderRunningState();
  }

  private renderConnection(): void {
    if (this.connectionUnavailable) {
      this.setConnection(navigator.onLine ? "Reconnecting…" : "Offline", true);
    } else {
      this.setConnection(this.providerMessage, this.providerError);
    }
  }

  private connectionFailed(): void {
    this.connectionRevision++;
    this.connectionUnavailable = true;
    this.renderConnection();
    this.scheduleConnectionRecovery();
  }

  private scheduleConnectionRecovery(): void {
    if (this.disposed || !navigator.onLine || !this.streamConnected || this.recoveryTimer) return;
    this.recoveryTimer = window.setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.recoverConnection();
    }, 2000);
  }

  private async recoverConnection(): Promise<void> {
    if (this.disposed || !navigator.onLine || !this.streamConnected) return;
    window.clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    const revision = ++this.connectionRevision;
    this.connectionUnavailable = true;
    this.renderConnection();
    const results = await Promise.all([
      this.loadThreads(),
      this.activeThreadId ? this.selectThread(this.activeThreadId, false) : Promise.resolve(true),
    ]);
    if (this.disposed || revision !== this.connectionRevision) return;
    this.connectionUnavailable = !results.every(Boolean);
    this.renderConnection();
    if (this.connectionUnavailable || this.stoppingTurn) this.scheduleConnectionRecovery();
  }

  private removeEmptyMessage(): void {
    this.element("#codex-chat-messages")
      .querySelectorAll(".codex-chat-empty")
      .forEach((element) => element.remove());
  }

  private emptyMessage(message: string, error = false): HTMLParagraphElement {
    const paragraph = document.createElement("p");
    paragraph.className = `codex-chat-empty${error ? " is-error" : ""}`;
    paragraph.textContent = message;
    return paragraph;
  }

  private scrollToBottom(): void {
    const messages = this.element("#codex-chat-messages");
    messages.scrollTop = messages.scrollHeight;
  }

  private isAtBottom(): boolean {
    const messages = this.element("#codex-chat-messages");
    return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
  }

  private input(): HTMLTextAreaElement {
    return this.element<HTMLTextAreaElement>("#codex-chat-input");
  }

  private apiUrl(path: string): string {
    const url = new URL(urlForWorkspace(
      sessionHubUrl(path),
      this.workspaceId,
    ));
    const sceneId = new URL(window.location.href).searchParams.get("scene");
    if (sceneId) {
      url.searchParams.set("scene", sceneId);
    }
    if (import.meta.env.CADGROUND_LOCAL_MODE === "1" && path.startsWith("/codex")) {
      url.searchParams.set("provider", this.provider);
    }
    return url.toString();
  }

  private projectFileUrl(path: string): string {
    return this.apiUrl(
      `/project-files/content?path=${encodeURIComponent(path)}`,
    );
  }

  private openProjectImage(url: string, name: string, opener: HTMLElement): void {
    this.imagePreview?.close();
    const dialog = document.createElement("dialog");
    dialog.className = "codex-chat-image-preview";
    dialog.setAttribute("aria-label", `Image preview: ${name}`);
    const header = document.createElement("header");
    const title = document.createElement("strong");
    title.textContent = name;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "codex-chat-attach";
    close.textContent = "Close";
    close.setAttribute("aria-label", "Close image preview");
    close.addEventListener("click", () => dialog.close());
    header.append(title, close);
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    status.textContent = "Loading image…";
    const image = document.createElement("img");
    image.alt = name;
    image.addEventListener("load", () => { status.hidden = true; });
    image.addEventListener("error", () => {
      image.hidden = true;
      status.hidden = false;
      status.setAttribute("role", "alert");
      status.textContent = "This image could not be loaded. Close the preview and try again.";
    });
    image.src = url;
    dialog.append(header, status, image);
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (this.imagePreview === dialog) {
        this.imagePreview = undefined;
        opener.focus();
      }
    }, { once: true });
    document.body.append(dialog);
    this.imagePreview = dialog;
    dialog.showModal();
    close.focus();
  }

  private async fetchJson<T extends JsonResponse>(
    path: string,
    init?: RequestInit,
  ): Promise<T> {
    const source = this.events;
    const binding = this.apiUrl(path);
    let response: Response;
    let body: T;
    try {
      // Bound AI requests without imposing a short deadline on large file uploads.
      const timeout = path.startsWith("/codex/") ? AbortSignal.timeout(30_000) : undefined;
      response = await fetch(binding, {
        ...init,
        signal: init?.signal && timeout ? AbortSignal.any([init.signal, timeout]) : init?.signal ?? timeout,
      });
      body = (await response.json()) as T;
      if (response.status === 401 || response.status === 403 || response.status >= 500) {
        throw new Error(body.error ?? `CADground AI request failed (${response.status}).`);
      }
    } catch (error) {
      if (!this.disposed && source === this.events && binding === this.apiUrl(path)) {
        this.connectionFailed();
      }
      throw error;
    }
    if (!response.ok || !body.ok) {
      throw new Error(body.error ?? `CADground AI request failed (${response.status}).`);
    }
    return body;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "CADground AI request failed.";
  }

  private setText(selector: string, text: string): void {
    this.element(selector).textContent = text;
  }

  private element<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.shell.querySelector<T>(selector);
    if (!element) {
      throw new Error(`Missing agent chat element: ${selector}`);
    }
    return element;
  }
}
