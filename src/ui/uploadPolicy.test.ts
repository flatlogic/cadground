// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUploadAccept, loadUploadPolicy } from "./uploadPolicy";

afterEach(() => vi.unstubAllGlobals());

describe("trusted upload policy loading", () => {
  it("loads the current server policy and restricts the file chooser", async () => {
    const policy = { tier: "free", sceneExtensions: [".glb", ".ply"], fileExtensions: [".glb", ".ply", ".pdf"], remoteConversion: false };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, policy })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await loadUploadPolicy("https://example.test/hub/upload-policy?workspace=current")).toEqual(policy);
    expect(fetchMock).toHaveBeenCalledWith("https://example.test/hub/upload-policy?workspace=current");
    const input = document.createElement("input");
    applyUploadAccept(input, policy.fileExtensions);
    expect(input.accept).toBe(".glb,.ply,.pdf");
    applyUploadAccept(input, null);
    expect(input.hasAttribute("accept")).toBe(false);
  });

  it.each([
    { ok: false, error: "Access unavailable" },
    { ok: true },
    { ok: true, policy: { tier: "pro", sceneExtensions: [], remoteConversion: true } },
    { ok: true, policy: { tier: "free", sceneExtensions: [], fileExtensions: [null], remoteConversion: false } },
  ])("blocks upload on an unavailable or invalid policy: %j", async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
    await expect(loadUploadPolicy("https://example.test/upload-policy")).rejects.toThrow();
  });
});
