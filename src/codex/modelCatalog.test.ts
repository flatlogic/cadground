import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

// The deployed Codex 0.153.4 catalog predates gpt-6.1-sol. The catalog must
// describe the selected model, not relabel another model or hide the warning.
describe("CADground Codex model metadata", () => {
  it("ships actual Sol metadata and keeps the other runtime models available", async () => {
    const catalog = JSON.parse(await readFile(new URL("./models.json", import.meta.url), "utf8"));
    const sol = catalog.models.find((model: { slug: string }) => model.slug === "gpt-6.1-sol");
    expect(sol).toMatchObject({ slug: "gpt-6.1-sol", context_window: 272000,
      max_context_window: 872000, input_modalities: ["text", "image"],
      default_reasoning_level: "low", supports_image_detail_original: true });
    expect(sol.model_messages.instructions_template).toContain("You are Codex, an agent based on GPT-6.");
    expect(sol.prefer_websockets).toBe(false);
    expect(sol.supported_reasoning_levels.map((level: { effort: string }) => level.effort))
      .toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(sol.model_messages.instructions_template.length).toBeGreaterThan(10000);
    expect(catalog.models.map((model: { slug: string }) => model.slug)).toEqual(
      expect.arrayContaining(["gpt-6-astra", "gpt-5.6-sol"]));
  });
});
