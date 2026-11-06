import { describe, expect, it, vi } from "vitest";
import { extractObjectSurface } from "./objectSurfaceExtraction";

describe("Claude image segmentation boundary", () => {
  it.each(["claude", "kimi", "opencode", "hermes"] as const)("never silently launches the Codex image editor for a %s task", async provider => {
    const color = vi.fn();
    await expect(extractObjectSurface({ aiProvider: provider, objectId: "test", objectDescription: "test",
      pictures: [], outputDirectory: "unused" }, color)).rejects.toThrow("unavailable with");
    expect(color).not.toHaveBeenCalled();
  });
});
