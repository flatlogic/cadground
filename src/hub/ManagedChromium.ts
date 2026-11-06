import { randomBytes, timingSafeEqual } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright";

export interface ManagedChromiumOptions {
  url: string;
  softwareWebgl?: boolean;
  idleTimeoutMs?: number;
  executablePath?: string;
  isBusy?: () => boolean;
}

/** A project-scoped renderer. It never exposes a remote debugging listener. */
export class ManagedChromium {
  private readonly url: URL;
  private browser: Browser | null = null;
  private page: Page | null = null;
  private credential: string | null = null;
  private activeScene: string | null = null;
  private pending: Promise<void> | null = null;
  private pendingScene: string | null = null;
  private startup: AbortController | null = null;
  private stopping: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private expectedClose = false;
  private failure: Error | null = null;

  constructor(private readonly options: ManagedChromiumOptions) {
    this.url = new URL(options.url);
    if (
      this.url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(this.url.hostname) ||
      this.url.username || this.url.password
    ) {
      throw new Error("Managed Chromium requires an HTTP loopback editor URL without credentials.");
    }
    if (options.idleTimeoutMs !== undefined && (!Number.isSafeInteger(options.idleTimeoutMs) || options.idleTimeoutMs <= 0)) {
      throw new Error("Managed Chromium idle timeout must be a positive integer.");
    }
  }

  get sceneId(): string | null {
    return this.activeScene;
  }

  get lastError(): Error | null {
    return this.failure;
  }

  get status(): "stopped" | "starting" | "ready" | "failed" {
    if (this.pending) {
      return "starting";
    }
    if (this.page && this.browser?.isConnected()) {
      return "ready";
    }
    return this.failure ? "failed" : "stopped";
  }

  authenticates(token: unknown, sceneId: string): boolean {
    if (this.stopping || typeof token !== "string" || !this.credential || token.length !== this.credential.length || sceneId !== this.activeScene) {
      return false;
    }
    const supplied = Buffer.from(token);
    const expected = Buffer.from(this.credential);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  async ensure(sceneId: string): Promise<void> {
    if (!sceneId.trim()) {
      throw new Error("Managed Chromium requires a scene identifier.");
    }
    if (this.stopping) {
      await this.stopping;
    }
    if (this.pending) {
      if (sceneId === this.pendingScene) {
        return this.pending;
      }
      await this.pending;
      return this.ensure(sceneId);
    }
    if (this.activeScene === sceneId && this.page && !this.page.isClosed() && this.browser?.isConnected()) {
      this.resetIdleTimer();
      return;
    }
    if (this.browser && this.options.isBusy?.()) {
      throw new Error("Cannot switch the managed renderer scene while a task is running.");
    }
    this.clearIdleTimer();
    this.pendingScene = sceneId;
    const startup = new AbortController();
    this.startup = startup;
    this.pending = this.launch(sceneId, startup.signal).finally(() => {
      this.pending = null;
      this.pendingScene = null;
      this.startup = null;
    });
    return this.pending;
  }

  async stop(): Promise<void> {
    if (this.stopping) {
      return this.stopping;
    }
    this.clearIdleTimer();
    const startup = this.startup;
    startup?.abort(new Error("Managed Chromium startup was stopped."));
    this.stopping = this.finishStop(startup?.signal).finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private async finishStop(startup?: AbortSignal): Promise<void> {
    let launchError: unknown;
    try {
      await this.pending;
    } catch (error) {
      if (error !== startup?.reason) {
        launchError = error;
      }
    }
    await this.closeBrowser();
    if (launchError) {
      throw launchError;
    }
  }

  private async launch(sceneId: string, signal: AbortSignal): Promise<void> {
    await this.closeBrowser();
    signal.throwIfAborted();
    const credential = randomBytes(32).toString("hex");
    this.credential = credential;
    this.activeScene = sceneId;
    try {
      const launching = chromium.launch({
        channel: "chromium",
        headless: true,
        chromiumSandbox: true,
        executablePath: this.options.executablePath,
        args: this.options.softwareWebgl
          ? ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"]
          : [],
      }).then(async (browser) => {
        if (signal.aborted) {
          // Browser.launch has no cancellation signal. Dispose a late result
          // without assigning it to this manager or touching a newer browser.
          try {
            await browser.close();
          } catch (error) {
            console.error("Managed Chromium canceled-launch cleanup failed:", this.safeError(error, credential));
          }
          throw signal.reason;
        }
        this.browser = browser;
        return browser;
      });
      const browser = await this.abortable(launching, signal);
      signal.throwIfAborted();
      browser.once("disconnected", () => {
        this.rendererFailed(browser, "Managed Chromium disconnected unexpectedly.");
      });
      const context = await this.abortable(browser.newContext({
        viewport: { width: 1440, height: 1000 },
        serviceWorkers: "block",
      }), signal);
      await this.abortable(context.route("**/*", async (route) => {
        if (new URL(route.request().url()).origin === this.url.origin) {
          await route.continue();
        } else {
          await route.abort("blockedbyclient");
        }
      }), signal);
      const websocketOrigin = this.url.origin.replace(/^http:/, "ws:");
      await this.abortable(context.routeWebSocket("**/*", (socket) => {
        if (new URL(socket.url()).origin === websocketOrigin) {
          socket.connectToServer();
        } else {
          socket.close({ code: 1008, reason: "Managed renderer only connects to its local editor." });
        }
      }), signal);
      await this.abortable(context.addInitScript(({ token, sceneId, origin }) => {
        if (window.location.origin !== origin || window !== window.top) {
          return;
        }
        Object.defineProperty(window, "__CADGROUND_MANAGED_RENDERER__", {
          value: Object.freeze({ token, sceneId }),
          configurable: false,
          writable: false,
        });
      }, { token: credential, sceneId, origin: this.url.origin }), signal);
      this.page = await this.abortable(context.newPage(), signal);
      this.page.on("close", () => {
        this.rendererFailed(browser, "Managed Chromium renderer page closed unexpectedly.");
      });
      this.page.on("crash", () => {
        this.rendererFailed(browser, "Managed Chromium renderer page crashed.");
      });
      this.page.on("framenavigated", (frame) => {
        if (frame === this.page?.mainFrame() && new URL(frame.url()).origin !== this.url.origin) {
          this.rendererFailed(browser, "Managed Chromium renderer left its local editor origin.");
        }
      });
      const editorUrl = new URL(this.url);
      editorUrl.searchParams.set("scene", sceneId);
      await this.abortable(this.page.goto(editorUrl.href, { waitUntil: "domcontentloaded", timeout: 60_000 }), signal);
      await this.abortable(this.page.waitForFunction(
        () => document.documentElement.dataset.managedRendererReady === "true",
        undefined,
        { timeout: 60_000 },
      ), signal);
      this.failure = null;
      this.resetIdleTimer();
    } catch (error) {
      if (signal.aborted && error === signal.reason) {
        await this.closeBrowser();
        throw error;
      }
      const launchError = this.safeError(error, credential);
      this.failure = launchError;
      try {
        await this.closeBrowser();
      } catch (closeError) {
        this.failure = new AggregateError([launchError, closeError], "Managed Chromium launch and cleanup failed.");
      }
      throw this.failure;
    }
  }

  private abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      operation.then((result) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) {
          reject(signal.reason);
        } else {
          resolve(result);
        }
      }, (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      });
      if (signal.aborted) {
        abort();
      }
    });
  }

  private rendererFailed(browser: Browser, message: string): void {
    if (this.browser !== browser || this.expectedClose || this.stopping) {
      return;
    }
    this.failure = new Error(message);
    this.credential = null;
    this.activeScene = null;
    this.page = null;
    this.clearIdleTimer();
    console.error(message);
    if (!browser.isConnected()) {
      this.browser = null;
      return;
    }
    void this.stop().catch((error: unknown) => {
      console.error("Managed Chromium failed-renderer cleanup failed:", error);
    });
  }

  private async closeBrowser(): Promise<void> {
    this.clearIdleTimer();
    const credential = this.credential;
    this.credential = null;
    this.activeScene = null;
    this.page = null;
    if (!this.browser) {
      return;
    }
    this.expectedClose = true;
    try {
      await this.browser.close();
      this.browser = null;
    } catch (error) {
      this.failure = this.safeError(error, credential);
      throw this.failure;
    } finally {
      this.expectedClose = false;
    }
  }

  private safeError(error: unknown, credential: string | null): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(credential ? message.split(credential).join("[redacted]") : message);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.options.isBusy?.()) {
        this.resetIdleTimer();
        return;
      }
      void this.stop().catch((error: unknown) => {
        console.error("Managed Chromium idle cleanup failed:", error);
      });
    }, this.options.idleTimeoutMs ?? 5 * 60_000);
    this.idleTimer.unref();
  }
}
