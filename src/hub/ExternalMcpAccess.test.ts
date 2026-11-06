import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ExternalMcpAccess, parseExternalMcpContext, type ExternalMcpContext } from "./ExternalMcpAccess";

function contextFor(): ExternalMcpContext { const projectId = randomUUID(); return { userId: randomUUID(), projectId, organizationId: randomUUID(), vmId: randomUUID(), connectionId: randomUUID(), scopes: ["mcp:read"], expiresAt: Date.now() + 60000, resource: `https://cloud.test/api/mcp/projects/${projectId}` }; }

describe("external MCP capability", () => {
  it("revalidates live binding and scopes, and aborts on revocation", async () => {
    const context = contextFor(); let changed = false;
    const fetchRequest = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify({ allowed: true, ...context, ...(changed ? { scopes: ["mcp:read", "mcp:write"] } : {}) }), { status: 200 })) as unknown as typeof fetch;
    const access = new ExternalMcpAccess("a".repeat(64), context, "http://127.0.0.1:5101", fetchRequest, 20);
    await access.begin(); changed = true;
    await vi.waitFor(() => expect(access.signal.aborted).toBe(true));
    await access.close();
    expect(fetchRequest).toHaveBeenLastCalledWith(expect.stringContaining("/_cadground/mcp-grants/"), expect.objectContaining({ method: "DELETE", redirect: "error" }));
  });

  it("rejects expired, excessive, foreign audience, duplicate scopes and nonloopback authorities", () => {
    const context = contextFor();
    for (const patch of [{ expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 3700000 }, { resource: "https://cloud.test/api/mcp/projects/foreign" }, { scopes: ["mcp:read", "mcp:read"] }, { scopes: ["mcp:read", "admin"] }]) {
      expect(() => parseExternalMcpContext({ ...context, ...patch })).toThrow();
    }
    expect(() => new ExternalMcpAccess("a".repeat(64), context, "http://localhost:5101")).toThrow(/loopback/);
    expect(() => new ExternalMcpAccess("bad", context, "http://127.0.0.1:5101")).toThrow(/grant/);
  });
  it("expires an active capability at its deadline without waiting for the poll", async () => {
    const context = { ...contextFor(), expiresAt: Date.now() + 80 };
    const access = new ExternalMcpAccess("a".repeat(64), context, "http://127.0.0.1:5101", async () => new Response(JSON.stringify({ allowed: true, ...context })));
    await access.begin();
    await vi.waitFor(() => expect(access.signal.aborted).toBe(true));
    expect(access.signal.reason.message).toContain("expired");
    await access.close();
  });

});
