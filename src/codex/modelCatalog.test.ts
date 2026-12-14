import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { hostedChatModels } from "./chatProviders";

describe("CADground Codex model metadata", () => {
  it("provides model metadata for every hosted selection", async () => {
    const { models } = JSON.parse(await readFile(new URL("./models.json", import.meta.url), "utf8"));
    for (const { value } of hostedChatModels({}).models) {
      const entries = models.filter((entry: { slug: string }) => entry.slug === value);
      expect(entries).toHaveLength(1);
      expect(entries[0].input_modalities).toEqual(expect.arrayContaining(["text", "image"]));
      expect(entries[0].model_messages.instructions_template).toBeTruthy();
      if (value !== "gpt-6-astra") expect(entries[0].prefer_websockets).toBe(false);
    }
  });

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
