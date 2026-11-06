import { request as httpRequest } from "node:http";

export interface ExternalMcpContext {
  userId: string;
  organizationId: string;
  projectId: string;
  vmId: string;
  connectionId: string;
  scopes: string[];
  expiresAt: number;
  resource: string;
}

export function parseExternalMcpContext(value: unknown): ExternalMcpContext {
  if (typeof value !== "object" || value === null) throw new Error("External MCP context is missing.");
  const context = value as ExternalMcpContext;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (![context.userId, context.organizationId, context.projectId, context.vmId, context.connectionId].every((id) => typeof id === "string" && uuid.test(id)) ||
    !Array.isArray(context.scopes) || !context.scopes.includes("mcp:read") ||
    context.scopes.some((scope) => !["mcp:read", "mcp:write"].includes(scope)) ||
    new Set(context.scopes).size !== context.scopes.length ||
    !Number.isSafeInteger(context.expiresAt) || context.expiresAt <= Date.now() || context.expiresAt > Date.now() + 3_600_000) {
    throw new Error("External MCP context is invalid or expired.");
  }
  const resource = new URL(context.resource);
  if (!["http:", "https:"].includes(resource.protocol) || resource.username || resource.password || resource.hash || resource.search ||
    resource.pathname !== `/api/mcp/projects/${context.projectId}` ||
    (resource.protocol !== "https:" && (process.env.CADGROUND_MCP_ALLOW_LOCAL_TEST !== "true" || resource.hostname !== "127.0.0.1"))) {
    throw new Error("External MCP resource binding is invalid.");
  }
  return structuredClone(context);
}

export class ExternalMcpAccess {
  readonly context: ExternalMcpContext;
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private checking = false;

  constructor(readonly token: string, context: ExternalMcpContext, private readonly origin: string,
    private readonly fetchRequest?: typeof fetch, private readonly checkMs = 15_000) {
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("External MCP grant is missing.");
    const gateway = new URL(origin);
    if (gateway.protocol !== "http:" || gateway.hostname !== "127.0.0.1" || gateway.origin !== origin || gateway.username || gateway.password) {
      throw new Error("External MCP authorization requires a direct loopback gateway.");
    }
    this.context = parseExternalMcpContext(context);
    this.signal = this.controller.signal;
  }

  async begin(): Promise<void> {
    await this.check();
    this.timer = setInterval(() => { void this.refresh(); }, this.checkMs);
    this.timer.unref();
    this.deadline = setTimeout(() => this.cancel(new Error("External MCP project grant expired.")), this.context.expiresAt - Date.now());
    this.deadline.unref();
  }

  async check(): Promise<void> {
    this.signal.throwIfAborted();
    const response = await this.request("GET");
    if (!response.ok) throw new Error("External MCP project access was revoked or could not be confirmed.");
    const data = await response.json();
    const verified = parseExternalMcpContext(data);
    const fields = ["userId", "organizationId", "projectId", "vmId", "connectionId", "expiresAt", "resource"] as const;
    if (data.allowed !== true || fields.some((field) => verified[field] !== this.context[field]) ||
      [...verified.scopes].sort().join() !== [...this.context.scopes].sort().join()) {
      throw new Error("External MCP grant changed its project binding.");
    }
    this.signal.throwIfAborted();
  }

  cancel(reason = new Error("External MCP request was cancelled.")): void {
    clearInterval(this.timer);
    clearTimeout(this.deadline);
    this.controller.abort(reason);
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    clearTimeout(this.deadline);
    try {
      const response = await this.request("DELETE");
      if (!response.ok && response.status !== 403 && response.status !== 404) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      console.error("External MCP grant release failed:", error instanceof Error ? error.message : error);
    }
  }

  private async refresh(): Promise<void> {
    if (this.checking || this.signal.aborted) return;
    this.checking = true;
    try { await this.check(); }
    catch (error) { this.cancel(error instanceof Error ? error : new Error("External MCP access failed.")); }
    finally { this.checking = false; }
  }

  private request(method: string): Promise<Response> {
    const url = `${this.origin}/_cadground/mcp-grants/${this.token}`;
    const signal = AbortSignal.timeout(5_000);
    if (this.fetchRequest) return this.fetchRequest(url, { method, signal, redirect: "error" });
    return new Promise((resolve, reject) => {
      const request = httpRequest(url, { method, signal }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 16_384) response.destroy(new Error("External MCP access response is too large."));
        });
        response.on("end", () => resolve(new Response(body, { status: response.statusCode })));
        response.on("error", reject);
      });
      request.on("error", reject);
      request.end();
    });
  }
}
