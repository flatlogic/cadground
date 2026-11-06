import { request as httpRequest } from "node:http";

/** A gateway capability identifies the task owner, independently of viewer cookies. */
export class BackgroundTaskAccess {
  private active?: { token: string; expiresAt: number; confirmedAt: number; owner: string; retrying: boolean };
  private timer?: ReturnType<typeof setInterval>;
  private checking = false;
  private starting = false;
  private revoking = false;
  private stopped = false;

  constructor(private readonly options: {
    origin: string;
    isBusy: () => boolean;
    onRevoke: (error: Error) => Promise<void>;
    onFinish?: () => Promise<void>;
    fetchRequest?: typeof fetch;
    checkMs?: number;
  }) {
    const origin = new URL(options.origin);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" ||
      origin.origin !== options.origin || origin.username || origin.password) {
      throw new Error("Task authorization requires a direct HTTP 127.0.0.1 gateway origin.");
    }
  }

  async begin(token: unknown, busy = this.options.isBusy()): Promise<void> {
    if (this.stopped || this.revoking) throw new Error("Task authorization is stopping.");
    if (this.starting) throw new Error("A Pro AI task is already being authorized.");
    if (busy) throw new Error("Wait for the current Pro AI task to finish.");
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) {
      throw new Error("Start Pro AI tasks through CADground Cloud.");
    }
    this.starting = true;
    try {
      await this.release();
      // Reserve before awaiting the SaaS check: another request cannot replace its owner.
      const task = { token, expiresAt: 0, confirmedAt: 0, owner: "", retrying: false };
      this.active = task;
      await this.check(task);
      this.assertActive();
      this.timer = setInterval(() => { void this.refresh(); }, this.options.checkMs ?? 15_000);
      this.timer.unref();
    } catch (error) {
      await this.release();
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async finishIdle(): Promise<void> {
    if (this.stopped || this.revoking || this.starting || this.options.isBusy()) {
      throw new Error("Wait for the current Pro AI task and its cleanup to finish.");
    }
    this.revoking = true;
    // Remove the old grant synchronously before awaiting any process cleanup.
    // An in-flight access check can no longer revoke another owner's renderer.
    const released = this.release();
    try {
      await this.options.onFinish?.();
      await released;
    } finally { this.revoking = false; }
  }

  assertActive(): object {
    if (this.stopped || this.revoking || !this.active || this.active.expiresAt <= Date.now() ||
      Date.now() - this.active.confirmedAt >= 120_000) {
      throw new Error("Pro AI task authorization is missing or expired. Send the task again from CADground Cloud.");
    }
    return this.active;
  }

  private async check(task: NonNullable<BackgroundTaskAccess["active"]>): Promise<void> {
    const response = await this.request(task.token);
    if (!response.ok) {
      throw Object.assign(new Error(`Pro AI task access check failed (HTTP ${response.status}).`), { status: response.status });
    }
    const data = await response.json();
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (data.allowed !== true || ![data.organizationId, data.projectId, data.userId, data.vmId].every((id) => typeof id === "string" && uuid.test(id)) ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now() || data.expiresAt > Date.now() + 3_600_000) {
      throw new Error("SaaS did not authorize this Pro AI task.");
    }
    if (this.active !== task || this.stopped) throw new Error("Task authorization was cancelled during its access check.");
    const owner = JSON.stringify([data.organizationId, data.projectId, data.userId, data.vmId]);
    if (task.owner && (owner !== task.owner || data.expiresAt < task.expiresAt)) {
      throw new Error("The Pro AI task grant changed during its access check.");
    }
    if (task.retrying) {
      console.info("CADground Pro task access recovered. The running task was preserved.");
    }
    task.owner = owner;
    task.expiresAt = data.expiresAt;
    task.confirmedAt = Date.now();
    task.retrying = false;
  }

  private request(token: string, method = "GET"): Promise<Response> {
    const url = `${this.options.origin}/_cadground/tasks/${token}`;
    const signal = AbortSignal.timeout(5000);
    if (this.options.fetchRequest) return this.options.fetchRequest(url, { method, redirect: "error", signal });
    // Undici fetch adds Sec-Fetch-Mode. The private gateway deliberately refuses
    // browser fetch headers; a direct HTTP request carries only its capability.
    return new Promise((resolve, reject) => {
      const request = httpRequest(url, { method, signal }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 16_384) response.destroy(new Error("Task authorization response is too large."));
        });
        response.on("end", () => resolve(new Response(body, { status: response.statusCode })));
        response.on("error", reject);
      });
      request.on("error", reject);
      request.end();
    });
  }

  private async refresh(): Promise<void> {
    if (!this.active || this.checking || this.revoking) return;
    this.checking = true;
    const task = this.active;
    try {
      if (!this.options.isBusy()) {
        this.revoking = true;
        await this.options.onFinish?.();
        await this.release();
        this.revoking = false;
        return;
      }
      await this.check(task);
    } catch (cause) {
      if (this.active !== task) return;
      const failure = cause as { status?: number; name?: string; code?: string; cause?: { name?: string; code?: string } };
      const temporary = [502, 503, 504].includes(failure.status ?? 0) ||
        failure.name === "TimeoutError" || failure.cause?.name === "TimeoutError" ||
        ["EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET",
          "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(failure.cause?.code ?? failure.code ?? "");
      // A brief outage does not revoke an already authorized task. New tasks
      // still require a fresh allow, and explicit denials stop work immediately.
      if (temporary && task.expiresAt > Date.now() && Date.now() - task.confirmedAt < 120_000) {
        task.retrying = true;
        console.warn("CADground Pro task access is temporarily unavailable. Retrying while the current grant remains valid:", cause);
        return;
      }
      this.revoking = true;
      const error = new Error("CADground AI stopped because Pro task access could not be confirmed. Reopen the project and try again.", { cause });
      console.error(error);
      try {
        await this.options.onRevoke(error);
        await this.release();
      } catch (stopError) {
        // Keep the task gate closed if its processes could not be stopped.
        this.stopped = true;
        console.error("CADground AI access revocation failed:", stopError);
      } finally {
        this.revoking = false;
      }
    } finally {
      this.revoking = false;
      this.checking = false;
    }
  }

  async release(): Promise<void> {
    const task = this.active;
    this.active = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
    if (!task) return;
    try {
      const response = await this.request(task.token, "DELETE");
      if (!response.ok && response.status !== 403 && response.status !== 404) throw new Error(`Task grant release failed (HTTP ${response.status}).`);
    } catch (error) {
      // Local authority is already removed; the gateway capability has a hard TTL.
      console.error("CADground task grant release failed:", error instanceof Error ? error.message : error);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.release();
  }
}
