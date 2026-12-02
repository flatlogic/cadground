import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";

class ElementStub {
  hidden = false;
  disabled = false;
  value = "";
  maxLength = 64_000;
  textContent = "";
  title = "";
  focus = vi.fn();
  remove = vi.fn();
  setAttribute = vi.fn();
  replaceChildren = vi.fn();
  append = vi.fn();
  addEventListener = vi.fn();
  querySelectorAll = vi.fn(() => []);
  contains = vi.fn(() => false);
  classList = { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() };
}

class RecorderStub {
  static instances: RecorderStub[] = [];
  static isTypeSupported = vi.fn((mime: string) => mime === "audio/webm;codecs=opus");
  state = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_stream: MediaStream, options: MediaRecorderOptions) {
    this.mimeType = options.mimeType!;
    RecorderStub.instances.push(this);
  }
  start = vi.fn(() => { this.state = "recording"; });
  stop = vi.fn(() => {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio"], { type: this.mimeType }) });
    this.onstop?.();
  });
}

type VoiceChat = {
  startVoice(): Promise<void>;
  finishVoice(): void;
  cancelVoice(): void;
  renderNewThread(): void;
  selectThread(id: string): Promise<void>;
  sendMessage(): Promise<void>;
  refreshSceneBinding(): void;
  voice?: { controller: AbortController };
};

const makeChat = () => {
  vi.useFakeTimers();
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("MediaRecorder", RecorderStub);
  vi.stubGlobal("window", {
    location: new URL("https://cadground.example/?workspace=project-1&scene=upload:scan-1"),
    setInterval, clearInterval, clearTimeout, removeEventListener: vi.fn(),
  });
  const elements = new Map<string, ElementStub>();
  for (const id of ["connection", "progress", "progress-label", "input", "suggestions", "send", "attach", "stop", "voice", "voice-finish", "voice-cancel", "voice-status", "hint", "archive", "messages", "title", "subtitle"]) {
    elements.set(`#codex-chat-${id}`, new ElementStub());
  }
  const shell = new ElementStub();
  Object.assign(shell, { querySelector: (selector: string) => elements.get(selector) });
  const chat = Object.create(CodexChat.prototype) as VoiceChat & Pick<CodexChat, "close" | "dispose">;
  const images = [{ id: "image-1", name: "shot.png", status: "ready", path: "files/shot.png" }];
  Object.assign(chat, {
    workspaceId: "project-1", shell, launcher: new ElementStub(), panelHost: new ElementStub(),
    streamRevision: 0, threadLoadId: 0, itemRevisions: new Map(), turnUpdates: new Map(),
    disposed: false, uploadingPointCloud: false, startingTurn: false, chatImages: images, itemElements: new Map(), itemTimestamps: new Map(), turnElements: new Map(), openDetails: new Set(),
    renderChatImages: vi.fn(), renderRequests: vi.fn(), renderThreads: vi.fn(),
    emptyMessage: vi.fn(), clearChatImages: vi.fn(), renderThread: vi.fn(),
    loadModelOptions: vi.fn().mockResolvedValue(undefined),
  });
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  return { chat, elements, track, stream, getUserMedia, fetchMock, images };
};
const flush = async () => { for (let i = 0; i < 12; i += 1) { await Promise.resolve(); } };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  RecorderStub.instances = [];
  RecorderStub.isTypeSupported.mockImplementation((mime: string) => mime === "audio/webm;codecs=opus");
});

describe("CodexChat voice dictation", () => {
  it("posts audio for the bound workspace, preserves the current draft and attachments, and never sends a turn", async () => {
    const { chat, elements, track, fetchMock, images } = makeChat();
    elements.get("#codex-chat-input")!.value = "Existing draft";
    fetchMock.mockResolvedValue(response({ ok: true, text: "Привет, CADground." }));
    await chat.startVoice();
    expect(elements.get("#codex-chat-send")!.disabled).toBe(true);
    expect(elements.get("#codex-chat-input")!.disabled).toBe(false);
    await chat.sendMessage();
    expect(fetchMock).not.toHaveBeenCalled();
    chat.finishVoice();
    await flush();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(new URL(url).pathname).toBe("/hub/voice/transcriptions");
    expect(new URL(url).searchParams.get("workspace")).toBe("project-1");
    expect(init.headers).toEqual({ "Content-Type": "audio/webm;codecs=opus" });
    expect(init.body).toBeInstanceOf(Blob);
    expect(await init.body.text()).toBe("audio");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(elements.get("#codex-chat-input")!.value).toBe("Existing draft\nПривет, CADground.");
    expect((chat as unknown as { chatImages: unknown }).chatImages).toBe(images);
    expect(track.stop).toHaveBeenCalled();
    expect(elements.get("#codex-chat-send")!.disabled).toBe(false);
  });

  it("uses Safari MP4 when WebM is unsupported", async () => {
    const { chat } = makeChat();
    RecorderStub.isTypeSupported.mockImplementation((mime: string) => mime === "audio/mp4");
    await chat.startVoice();
    expect(RecorderStub.instances[0]!.mimeType).toBe("audio/mp4");
    chat.cancelVoice();
  });

  it("releases tracks obtained after permission was cancelled and does not record", async () => {
    const { chat, stream, track, getUserMedia } = makeChat();
    let grant!: (stream: unknown) => void;
    getUserMedia.mockImplementation(() => new Promise((resolve) => { grant = resolve; }));
    const pending = chat.startVoice();
    chat.cancelVoice();
    grant(stream);
    await pending;
    expect(track.stop).toHaveBeenCalledOnce();
    expect(RecorderStub.instances).toHaveLength(0);
  });

  it("abort and late-result protection preserve a draft edited during transcription", async () => {
    const { chat, elements, fetchMock } = makeChat();
    let respond!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { respond = resolve; }));
    await chat.startVoice();
    chat.finishVoice();
    const signal = fetchMock.mock.calls[0]![1].signal as AbortSignal;
    elements.get("#codex-chat-input")!.value = "Edited while waiting";
    chat.cancelVoice();
    expect(signal.aborted).toBe(true);
    respond(response({ ok: true, text: "Late words" }));
    await flush();
    expect(elements.get("#codex-chat-input")!.value).toBe("Edited while waiting");
  });

  it.each(["close", "dispose", "new", "switch"])("%s cancels recording and prevents transcription", async (action) => {
    const { chat, track, fetchMock } = makeChat();
    await chat.startVoice();
    if (action === "close") { chat.close(); }
    if (action === "dispose") { chat.dispose(); }
    if (action === "new") { chat.renderNewThread(); }
    if (action === "switch") {
      fetchMock.mockResolvedValue(response({ ok: true, thread: { id: "other" } }));
      await chat.selectThread("other");
    }
    expect(track.stop).toHaveBeenCalled();
    expect(RecorderStub.instances[0]!.state).toBe("inactive");
    expect(fetchMock.mock.calls.every(([url]) => !url.includes("voice/transcriptions"))).toBe(true);
    expect(chat.voice).toBeUndefined();
  });

  it("finishes automatically at two minutes, clears its timer, and releases the microphone", async () => {
    const { chat, elements, fetchMock, track } = makeChat();
    fetchMock.mockResolvedValue(response({ ok: true, text: "Two minutes" }));
    await chat.startVoice();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(elements.get("#codex-chat-input")!.value).toBe("Two minutes");
  });

  it("rejects audio over the byte limit without sending it", async () => {
    const { chat, elements, fetchMock, track } = makeChat();
    await chat.startVoice();
    RecorderStub.instances[0]!.ondataavailable!({ data: new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]) });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
    expect(elements.get("#codex-chat-voice-status")!.textContent).toContain("exceeds 10 MiB");
  });

  it("shows denied microphone access and retains the draft", async () => {
    const { chat, elements, getUserMedia } = makeChat();
    const error = new Error("denied"); error.name = "NotAllowedError";
    getUserMedia.mockRejectedValue(error);
    elements.get("#codex-chat-input")!.value = "Keep me";
    await chat.startVoice();
    expect(elements.get("#codex-chat-voice-status")!.textContent).toContain("access was denied");
    expect(elements.get("#codex-chat-input")!.value).toBe("Keep me");
    expect(elements.get("#codex-chat-send")!.disabled).toBe(false);
  });

  it("shows the backend credit error without losing draft or screenshots", async () => {
    const { chat, elements, fetchMock, images } = makeChat();
    elements.get("#codex-chat-input")!.value = "Keep me";
    fetchMock.mockResolvedValue(response({ ok: false, error: "Insufficient credits." }, 402));
    await chat.startVoice(); chat.finishVoice(); await flush();
    expect(elements.get("#codex-chat-voice-status")!.textContent).toBe("Insufficient credits.");
    expect(elements.get("#codex-chat-input")!.value).toBe("Keep me");
    expect((chat as unknown as { chatImages: unknown }).chatImages).toBe(images);
  });


  it("does not offer dictation when a browser supports only Ogg", async () => {
    const { chat, getUserMedia, elements } = makeChat();
    RecorderStub.isTypeSupported.mockImplementation((mime: string) => mime === "audio/ogg;codecs=opus");
    await chat.startVoice();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(elements.get("#codex-chat-voice-status")!.textContent).toContain("unavailable in this browser");
  });

  it("cancels pending transcription when the scene binding changes", async () => {
    const { chat, elements, fetchMock } = makeChat();
    let respond!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { respond = resolve; }));
    Object.assign(chat, { events: { url: "https://cadground.example/hub/codex/events?workspace=project-1&scene=upload%3Ascan-1", close: vi.fn() } });
    vi.stubGlobal("EventSource", class { addEventListener = vi.fn(); });
    await chat.startVoice();
    chat.finishVoice();
    const signal = fetchMock.mock.calls[0]![1].signal as AbortSignal;
    elements.get("#codex-chat-input")!.value = "Different scene";
    Object.assign(window, { location: new URL("https://cadground.example/?workspace=project-1&scene=upload:scan-2") });
    chat.refreshSceneBinding();
    expect(signal.aborted).toBe(true);
    respond(response({ ok: true, text: "Old scene dictation" }));
    await flush();
    expect(elements.get("#codex-chat-input")!.value).toBe("Different scene");
  });


  it("bounds transcription to 75 seconds and unlocks the draft after timeout", async () => {
    const { chat, elements, fetchMock } = makeChat();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    elements.get("#codex-chat-input")!.value = "Keep this draft";
    fetchMock.mockRejectedValue(new DOMException("Timed out", "TimeoutError"));
    await chat.startVoice();
    chat.finishVoice();
    await flush();
    expect(timeout).toHaveBeenCalledWith(75_000);
    expect(elements.get("#codex-chat-voice-status")!.textContent).toContain("timed out");
    expect(elements.get("#codex-chat-send")!.disabled).toBe(false);
    expect(elements.get("#codex-chat-input")!.value).toBe("Keep this draft");
    timeout.mockRestore();
  });

  it("stops recording on pagehide and removes the listener on dispose", async () => {
    const { track, fetchMock } = makeChat();
    const events = new Map<string, () => void>();
    const addEventListener = vi.fn((event: string, callback: () => void) => { events.set(event, callback); });
    const removeEventListener = vi.fn((event: string, callback: () => void) => {
      expect(callback).toBe(events.get(event));
      events.delete(event);
    });
    Object.assign(window, { addEventListener, removeEventListener });
    const elements = new Map<string, ElementStub>();
    vi.stubGlobal("document", {
      createElement: () => {
        const element = new ElementStub();
        Object.assign(element, { querySelector: (selector: string) => elements.get(selector) });
        Object.defineProperty(element, "innerHTML", {
          set: (html: string) => {
            for (const match of html.matchAll(/id="([^" ]+)"/g)) {
              elements.set(`#${match[1]}`, new ElementStub());
            }
          },
        });
        return element;
      },
    });
    vi.stubGlobal("EventSource", class { close = vi.fn(); addEventListener = vi.fn(); });
    const chat = new CodexChat({
      workspaceId: "project-1", launcherHost: new ElementStub() as unknown as HTMLElement,
      panelHost: new ElementStub() as unknown as HTMLElement, onOpen: vi.fn(), uploadPointCloud: vi.fn(),
    }) as unknown as VoiceChat & Pick<CodexChat, "dispose">;
    await chat.startVoice();
    expect(RecorderStub.instances).toHaveLength(1);
    events.get("pagehide")!();
    expect(track.stop).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(chat.voice).toBeUndefined();
    chat.dispose();
    expect(removeEventListener).toHaveBeenCalledTimes(3);
  });

  it("does not request permission in an unsupported browser", async () => {
    const { chat, getUserMedia, elements } = makeChat();
    vi.stubGlobal("MediaRecorder", undefined);
    await chat.startVoice();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(elements.get("#codex-chat-voice-status")!.textContent).toContain("unavailable in this browser");
  });
});
