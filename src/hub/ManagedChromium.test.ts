import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManagedChromium } from "./ManagedChromium";

const { launch } = vi.hoisted(() => ({ launch: vi.fn() }));
vi.mock("playwright", () => ({ chromium: { launch } }));

const editorUrl = "http://127.0.0.1:8804/cadground/?workspace=test-project";

function browserFixture() {
  const browser = new EventEmitter();
  let connected = true;
  const page = {
    on: vi.fn(),
    isClosed: vi.fn(() => false),
    goto: vi.fn(async () => {}),
    waitForFunction: vi.fn(async () => {}),
  };
  const context = {
    route: vi.fn(async () => {}),
    routeWebSocket: vi.fn(async () => {}),
    addInitScript: vi.fn(async () => {}),
    newPage: vi.fn(async () => page),
  };
  const close = vi.fn(async () => {
    connected = false;
    browser.emit("disconnected");
  });
  Object.assign(browser, {
    isConnected: () => connected,
    newContext: vi.fn(async () => context),
    close,
  });
  return { browser, context, page, close };
}

describe("ManagedChromium", () => {
  const managers: ManagedChromium[] = [];

  function manager(options: Partial<ConstructorParameters<typeof ManagedChromium>[0]> = {}) {
    const renderer = new ManagedChromium({ url: editorUrl, ...options });
    managers.push(renderer);
    return renderer;
  }

  beforeEach(() => {
    launch.mockReset();
  });

  afterEach(async () => {
    for (const renderer of managers.splice(0)) {
      await renderer.stop();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    "https://example.com/cadground/",
    "http://example.com/cadground/",
    "http://127.0.0.1.example.com/cadground/",
    "http://user:password@127.0.0.1/cadground/",
    "file:///cadground/index.html",
  ])("rejects an untrusted editor URL: %s", (url) => {
    expect(() => manager({ url })).toThrow("HTTP loopback editor URL");
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([NaN, Infinity, -1, 0, 1.5])("rejects an invalid idle timeout: %s", (idleTimeoutMs) => {
    expect(() => manager({ idleTimeoutMs })).toThrow("positive integer");
  });

  it("coalesces concurrent startup and binds a fresh credential to the scene", async () => {
    const fixture = browserFixture();
    let resolveLaunch!: (value: unknown) => void;
    launch.mockImplementation(() => new Promise((resolve) => { resolveLaunch = resolve; }));
    const renderer = manager();
    const first = renderer.ensure("starter-stool");
    const second = renderer.ensure("starter-stool");
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(renderer.status).toBe("starting");
    resolveLaunch(fixture.browser);
    await Promise.all([first, second]);
    const init = fixture.context.addInitScript.mock.calls[0] as unknown as [unknown, { token: string; sceneId: string }];
    const credentials = init[1];
    expect(credentials.token).toMatch(/^[a-f0-9]{64}$/);
    expect(renderer.authenticates(credentials.token, "starter-stool")).toBe(true);
    expect(renderer.authenticates(credentials.token, "another-project-scene")).toBe(false);
    expect(renderer.authenticates("incorrect", "starter-stool")).toBe(false);
    expect(renderer.authenticates(null, "starter-stool")).toBe(false);
    expect(fixture.page.goto).toHaveBeenCalledWith(
      `${editorUrl}&scene=starter-stool`, expect.any(Object),
    );
    expect(fixture.page.goto.mock.calls.flat().join(" ")).not.toContain(credentials.token);
    expect(renderer.status).toBe("ready");
    await renderer.stop();
    expect(renderer.authenticates(credentials.token, "starter-stool")).toBe(false);
    expect(renderer.status).toBe("stopped");
  });

  it("retains the sandbox and only enables CPU WebGL when configured", async () => {
    launch.mockResolvedValueOnce(browserFixture().browser);
    await manager().ensure("first");
    expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({
      channel: "chromium", headless: true, chromiumSandbox: true, args: [],
    }));
    launch.mockResolvedValueOnce(browserFixture().browser);
    await manager({ softwareWebgl: true }).ensure("second");
    const args = launch.mock.calls[1]?.[0].args as string[];
    expect(args).toContain("--use-angle=swiftshader");
    expect(args).not.toContain("--no-sandbox");
    expect(args.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
  });

  it("allows local HTTP and WebSocket traffic but blocks other origins", async () => {
    const fixture = browserFixture();
    launch.mockResolvedValue(fixture.browser);
    await manager().ensure("scene");
    const route = fixture.context.route.mock.calls[0] as unknown as [string, (route: unknown) => Promise<void>];
    for (const [url, allowed] of [
      ["http://127.0.0.1:8804/cadground/hub/health", true],
      ["http://127.0.0.1:5174/ws", false],
      ["https://example.com/model.glb", false],
    ] as const) {
      const request = { request: () => ({ url: () => url }), continue: vi.fn(), abort: vi.fn() };
      await route[1](request);
      expect(request.continue).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(request.abort).toHaveBeenCalledTimes(allowed ? 0 : 1);
    }
    const wsRoute = fixture.context.routeWebSocket.mock.calls[0] as unknown as [string, (socket: unknown) => void];
    for (const [url, allowed] of [
      ["ws://127.0.0.1:8804/cadground/hub/ws", true],
      ["ws://127.0.0.1:5174/ws", false],
      ["wss://example.com/ws", false],
    ] as const) {
      const socket = { url: () => url, connectToServer: vi.fn(), close: vi.fn() };
      wsRoute[1](socket);
      expect(socket.connectToServer).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(socket.close).toHaveBeenCalledTimes(allowed ? 0 : 1);
    }
  });

  it("protects busy jobs from idle cleanup and closes the browser when idle", async () => {
    vi.useFakeTimers();
    let busy = true;
    const fixture = browserFixture();
    launch.mockResolvedValue(fixture.browser);
    const renderer = manager({ idleTimeoutMs: 100, isBusy: () => busy });
    await renderer.ensure("scene");
    await vi.advanceTimersByTimeAsync(300);
    expect(fixture.close).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(renderer.status).toBe("stopped");
  });

  it("rejects scene switches during work and replaces the browser once idle", async () => {
    let busy = true;
    const first = browserFixture();
    const second = browserFixture();
    launch.mockResolvedValueOnce(first.browser).mockResolvedValueOnce(second.browser);
    const renderer = manager({ isBusy: () => busy });
    await renderer.ensure("first");
    await renderer.ensure("first");
    await expect(renderer.ensure("second")).rejects.toThrow("while a task is running");
    expect(first.close).not.toHaveBeenCalled();
    busy = false;
    await renderer.ensure("second");
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(renderer.sceneId).toBe("second");
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("cancels readiness waiting promptly and cleans up without a fabricated handshake", async () => {
    const fixture = browserFixture();
    fixture.page.waitForFunction.mockImplementation(() => new Promise<void>(() => {}));
    launch.mockResolvedValue(fixture.browser);
    const renderer = manager();
    const opening = renderer.ensure("scene");
    const rejected = expect(opening).rejects.toThrow("startup was stopped");
    await vi.waitFor(() => expect(fixture.page.waitForFunction).toHaveBeenCalled());
    const stopping = renderer.stop();
    const init = fixture.context.addInitScript.mock.calls[0] as unknown as [unknown, { token: string }];
    expect(renderer.authenticates(init[1].token, "scene")).toBe(false);
    await Promise.all([rejected, stopping]);
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(renderer.status).toBe("stopped");
    expect(renderer.lastError).toBeNull();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("stops during a delayed browser launch and disposes its eventual result", async () => {
    const fixture = browserFixture();
    let resolveLaunch!: (value: unknown) => void;
    launch.mockImplementation(() => new Promise((resolve) => { resolveLaunch = resolve; }));
    const renderer = manager();
    const opening = renderer.ensure("scene");
    const rejected = expect(opening).rejects.toThrow("startup was stopped");
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    await renderer.stop();
    await rejected;
    expect(renderer.status).toBe("stopped");
    expect(fixture.close).not.toHaveBeenCalled();
    resolveLaunch(fixture.browser);
    await vi.waitFor(() => expect(fixture.close).toHaveBeenCalledTimes(1));
    expect(fixture.context.newPage).not.toHaveBeenCalled();
    expect(renderer.status).toBe("stopped");
    expect(renderer.sceneId).toBeNull();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("does not let a canceled launch replace or close a newer explicit startup", async () => {
    const old = browserFixture();
    const current = browserFixture();
    let resolveLaunch!: (value: unknown) => void;
    launch.mockImplementationOnce(() => new Promise((resolve) => { resolveLaunch = resolve; }))
      .mockResolvedValueOnce(current.browser);
    const renderer = manager();
    const opening = renderer.ensure("old");
    const rejected = expect(opening).rejects.toThrow("startup was stopped");
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    await renderer.stop();
    await rejected;
    await renderer.ensure("current");
    resolveLaunch(old.browser);
    await vi.waitFor(() => expect(old.close).toHaveBeenCalledTimes(1));
    expect(current.close).not.toHaveBeenCalled();
    expect(renderer.sceneId).toBe("current");
    expect(renderer.status).toBe("ready");
    expect(renderer.lastError).toBeNull();
  });

  it("reports startup failure, cleans up, and permits a later retry", async () => {
    const first = browserFixture();
    first.page.waitForFunction.mockRejectedValue(new Error("Renderer bridge never became ready"));
    launch.mockResolvedValueOnce(first.browser).mockResolvedValueOnce(browserFixture().browser);
    const renderer = manager();
    await expect(renderer.ensure("scene")).rejects.toThrow("never became ready");
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(renderer.status).toBe("failed");
    expect(renderer.lastError?.message).toContain("never became ready");
    await renderer.ensure("scene");
    expect(renderer.status).toBe("ready");
    expect(renderer.lastError).toBeNull();
  });

  it("fails loudly on cleanup failure and revokes the credential immediately", async () => {
    const fixture = browserFixture();
    launch.mockResolvedValue(fixture.browser);
    const renderer = manager();
    await renderer.ensure("scene");
    const init = fixture.context.addInitScript.mock.calls[0] as unknown as [unknown, { token: string }];
    fixture.close.mockRejectedValueOnce(new Error(`Close failed for ${init[1].token}`));
    await expect(renderer.stop()).rejects.toThrow("Close failed");
    expect(renderer.authenticates(init[1].token, "scene")).toBe(false);
    expect(renderer.lastError?.message).not.toContain(init[1].token);
    expect(renderer.lastError?.message).toContain("[redacted]");
    await renderer.stop();
    expect(fixture.close).toHaveBeenCalledTimes(2);
  });

  it("reports unexpected browser loss and revokes its credentials", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fixture = browserFixture();
    launch.mockResolvedValue(fixture.browser);
    const renderer = manager();
    await renderer.ensure("scene");
    const init = fixture.context.addInitScript.mock.calls[0] as unknown as [unknown, { token: string }];
    fixture.browser.emit("disconnected");
    expect(renderer.status).toBe("failed");
    expect(renderer.authenticates(init[1].token, "scene")).toBe(false);
    expect(log).toHaveBeenCalledWith("Managed Chromium disconnected unexpectedly.");
  });

  it.each(["close", "crash"])("revokes auth and cleans up when the renderer page emits %s", async (event) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fixture = browserFixture();
    launch.mockResolvedValue(fixture.browser);
    const renderer = manager();
    await renderer.ensure("scene");
    const init = fixture.context.addInitScript.mock.calls[0] as unknown as [unknown, { token: string }];
    const handler = fixture.page.on.mock.calls.find(([name]) => name === event)?.[1] as () => void;
    handler();
    expect(renderer.authenticates(init[1].token, "scene")).toBe(false);
    expect(renderer.status).toBe("failed");
    await renderer.stop();
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("ignores a late disconnected event from a replaced browser", async () => {
    const first = browserFixture();
    const second = browserFixture();
    launch.mockResolvedValueOnce(first.browser).mockResolvedValueOnce(second.browser);
    const renderer = manager();
    await renderer.ensure("first");
    await renderer.ensure("second");
    first.browser.emit("disconnected");
    expect(renderer.sceneId).toBe("second");
    expect(renderer.status).toBe("ready");
    expect(renderer.lastError).toBeNull();
  });
});
