import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly close = vi.fn();
  readonly addEventListener = vi.fn();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

const makeChat = (scene: string): CodexChat => {
  vi.stubGlobal("window", {
    location: new URL(`https://cadground.example/?workspace=default&scene=${scene}`),
    clearTimeout: vi.fn(),
  });
  vi.stubGlobal("EventSource", FakeEventSource);
  const chat = Object.create(CodexChat.prototype) as CodexChat;
  Object.assign(chat, { workspaceId: "default", chatActivated: true, disposed: false, setConnection: vi.fn() });
  chat.refreshSceneBinding();
  return chat;
};

describe("CodexChat scene event binding", () => {
  it("reconnects events to the selected upload and closes the previous source", () => {
    const chat = makeChat("demo");
    const previous = FakeEventSource.instances[0]!;
    const location = new URL("https://cadground.example/?workspace=default&scene=upload%3Ascan-1");
    vi.stubGlobal("window", { location, clearTimeout: vi.fn() });

    chat.refreshSceneBinding();

    expect(previous.close).toHaveBeenCalledOnce();
    expect(FakeEventSource.instances).toHaveLength(2);
    const current = new URL(FakeEventSource.instances[1]!.url);
    expect(current.searchParams.get("workspace")).toBe("default");
    expect(current.searchParams.get("scene")).toBe("upload:scan-1");
  });

  it("keeps the same event stream for repeated model changes in the same scene", () => {
    const chat = makeChat("upload%3Ascan-1");
    for (let update = 0; update < 20; update += 1) {
      chat.refreshSceneBinding();
    }
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]!.close).not.toHaveBeenCalled();
  });

  it("does not reconnect a disposed chat", () => {
    const chat = makeChat("demo");
    Object.assign(chat, { disposed: true });
    vi.stubGlobal("window", {
      location: new URL("https://cadground.example/?workspace=default&scene=other"),
    });
    chat.refreshSceneBinding();
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
