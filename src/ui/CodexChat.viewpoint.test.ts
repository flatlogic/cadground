// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { CodexChat } from "./CodexChat";

const makeChat = (activeThreadId?: string) => {
  const input = { value: "Describe this view", focus: vi.fn() };
  const snapshot = { sceneKey: "builtin:stool", viewpoint: { camera: { position: [1, 2, 3] } } };
  const captureTaskViewpoint = vi.fn(() => structuredClone(snapshot));
  const fetchJson = vi.fn().mockResolvedValue({ thread: { id: "thread", turns: [] }, turn: { id: "turn", items: [] } });
  const chat = Object.create(CodexChat.prototype) as CodexChat;
  const appendSystemMessage = vi.fn();
  Object.assign(chat, {
    input: () => input, chatImages: [], activeThreadId, captureTaskViewpoint, fetchJson,
    removeEmptyMessage: vi.fn(), appendOptimisticUserMessage: vi.fn(), setComposerBusy: vi.fn(),
    upsertItem: vi.fn(), setText: vi.fn(), threadTitle: () => "title", element: () => ({}),
    clearChatImages: vi.fn(), renderRunningState: vi.fn(), scheduleThreadRefresh: vi.fn(), appendSystemMessage,
    modelOptions: {}, selectedSettings: () => ({ modelMode: "auto" }), saveSettings: vi.fn(),
  });
  const send = () => (chat as unknown as { sendMessage(): Promise<void> }).sendMessage();
  return { chat, snapshot, captureTaskViewpoint, fetchJson, send, input, appendSystemMessage };
};

describe("chat task camera snapshot", () => {
  it.each([undefined, "existing-thread"])("captures the current camera when sending a new task (thread: %s)", async (thread) => {
    const { snapshot, captureTaskViewpoint, fetchJson, send } = makeChat(thread);
    await send();
    expect(captureTaskViewpoint).toHaveBeenCalledOnce();
    expect(captureTaskViewpoint.mock.invocationCallOrder[0]).toBeLessThan(fetchJson.mock.invocationCallOrder[0]!);
    const [url, init] = fetchJson.mock.calls[0]!;
    expect(url).toBe(thread ? `/codex/threads/${thread}/turns` : "/codex/threads");
    expect(JSON.parse(init.body)).toEqual({ message: "Describe this view", imagePaths: [], taskViewpoint: snapshot, modelMode: "auto" });
  });

  it("does not start a task when obtaining the camera fails and preserves the draft", async () => {
    const { captureTaskViewpoint, fetchJson, send, input, appendSystemMessage } = makeChat();
    captureTaskViewpoint.mockImplementation(() => { throw new Error("Scene is changing"); });
    await send();
    expect(fetchJson).not.toHaveBeenCalled();
    expect(input.value).toBe("Describe this view");
    expect(appendSystemMessage).toHaveBeenCalledWith("Scene is changing", true);
  });
});
