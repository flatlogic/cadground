import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { FreeBrowserPresence } from "./FreeBrowserPresence";

class Socket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  ping = vi.fn();
  terminate = vi.fn(() => { this.readyState = WebSocket.CLOSED; this.emit("close"); });
  close(): void { this.readyState = WebSocket.CLOSED; this.emit("close"); }
}

describe("Free browser presence", () => {
  let presence: FreeBrowserPresence;
  const interrupted = vi.fn(async (_sceneKey: string) => {});
  const socket = (): Socket => new Socket();
  const observe = (viewer: Socket, sceneKey = "builtin:demo"): void => {
    presence.observe(viewer as unknown as WebSocket, sceneKey);
  };

  beforeEach(() => { vi.useFakeTimers(); interrupted.mockClear(); presence = new FreeBrowserPresence(interrupted); });
  afterEach(() => { presence.stop(); vi.useRealTimers(); });

  it("interrupts only after the last scene viewer has been absent for five seconds", async () => {
    const viewer = socket(); observe(viewer); viewer.close();
    await vi.advanceTimersByTimeAsync(4999);
    expect(interrupted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(interrupted).toHaveBeenCalledExactlyOnceWith("builtin:demo");
  });

  it("cancels a pending stop when a replacement connects during reload", async () => {
    const old = socket(); observe(old); old.close();
    await vi.advanceTimersByTimeAsync(4900);
    observe(socket());
    await vi.advanceTimersByTimeAsync(100);
    expect(interrupted).not.toHaveBeenCalled();
    expect(() => presence.assertConnected("builtin:demo")).not.toThrow();
  });

  it("keeps the task while a second same-scene viewer remains", async () => {
    const first = socket(); observe(first); observe(socket()); first.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(interrupted).not.toHaveBeenCalled();
  });

  it("does not count a different scene as a remaining renderer", async () => {
    const first = socket(); observe(first); observe(socket(), "builtin:other"); first.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(interrupted).toHaveBeenCalledExactlyOnceWith("builtin:demo");
  });

  it("treats switching away from a scene as loss of its renderer", async () => {
    const viewer = socket(); observe(viewer); observe(viewer, "builtin:other");
    await vi.advanceTimersByTimeAsync(5000);
    expect(interrupted).toHaveBeenCalledExactlyOnceWith("builtin:demo");
  });

  it("detects a silent network loss with native ping/pong even if close never arrives", async () => {
    const viewer = socket(); observe(viewer);
    await vi.advanceTimersByTimeAsync(10000);
    expect(viewer.ping).toHaveBeenCalledOnce();
    expect(interrupted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10000);
    expect(viewer.terminate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(interrupted).toHaveBeenCalledExactlyOnceWith("builtin:demo");
  });

  it("keeps a hidden editor live through transport pong without requiring UI timers", async () => {
    const viewer = socket(); observe(viewer);
    for (let n = 0; n < 4; n++) {
      await vi.advanceTimersByTimeAsync(10000);
      viewer.emit("pong");
    }
    expect(interrupted).not.toHaveBeenCalled();
    expect(viewer.terminate).not.toHaveBeenCalled();
  });

  it("rejects a new task while the previous task is still stopping", async () => {
    let finish!: () => void;
    interrupted.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const viewer = socket(); observe(viewer); viewer.close();
    await vi.advanceTimersByTimeAsync(5000);
    observe(socket());
    expect(() => presence.assertConnected("builtin:demo")).toThrow("stopping");
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(() => presence.assertConnected("builtin:demo")).not.toThrow();
  });

  it("rejects absent renderers and ignores late messages from a closed socket", () => {
    const viewer = socket(); viewer.close(); observe(viewer);
    expect(() => presence.assertConnected("builtin:demo")).toThrow("editor");
  });

  it("blocks new work and reports an error if previous worker cleanup fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      interrupted.mockRejectedValueOnce(new Error("Could not terminate worker"));
      const viewer = socket(); observe(viewer); viewer.close();
      await vi.advanceTimersByTimeAsync(5000);
      observe(socket());
      expect(() => presence.assertConnected("builtin:demo")).toThrow("could not confirm");
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("Could not stop"), expect.any(Error));
    } finally { logged.mockRestore(); }
  });

  it("rejects an old HTTP start after a disconnect expires and the editor returns", async () => {
    const viewer = socket(); observe(viewer);
    const generation = presence.generation("builtin:demo");
    viewer.close(); await vi.advanceTimersByTimeAsync(5000);
    observe(socket());
    expect(() => presence.assertConnected("builtin:demo", generation)).toThrow("disconnected");
    expect(() => presence.assertConnected("builtin:demo")).not.toThrow();
  });

  it("clears all timers and listeners on hub shutdown", async () => {
    const viewer = socket(); observe(viewer); viewer.close(); presence.stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(interrupted).not.toHaveBeenCalled();
    expect(viewer.listenerCount("close")).toBe(0);
    expect(viewer.listenerCount("pong")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
