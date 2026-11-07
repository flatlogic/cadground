import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, expect, it } from "vitest";
import builtInCatalog from "./demoCatalog.json" with { type: "json" };

const directory = mkdtempSync(join(tmpdir(), "cadground-catalog-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function loadCatalog(path?: string) {
  const env = { ...process.env };
  delete env.CADGROUND_DEMO_CATALOG;
  if (path) {
    env.CADGROUND_DEMO_CATALOG = path;
  }
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    'import { DEMO_SCENES, demoSceneById } from "./src/demoScenes.ts"; console.log(JSON.stringify({ scenes: DEMO_SCENES, selected: demoSceneById("custom-scene") }));',
  ], { cwd: process.cwd(), env, encoding: "utf8" });
}

it("uses the included examples without external configuration", () => {
  const result = loadCatalog();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).scenes).toEqual(builtInCatalog.featured);
});

it("uses the configured catalog for both gallery entries and server lookup", () => {
  const scene = { id: "custom-scene", title: "Configured example", name: "Configured", format: "GLB", description: "Example", previewUrl: "/example.webp", url: "/scenes/example.glb" };
  const path = join(directory, "catalog.json");
  writeFileSync(path, JSON.stringify({ featured: [scene], additional: [], legacy: [] }));
  const result = loadCatalog(path);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ scenes: [scene], selected: scene });
});

it("fails visibly for missing or malformed catalog files", () => {
  const missing = loadCatalog(join(directory, "missing.json"));
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).toContain("ENOENT");
  const path = join(directory, "broken.json");
  writeFileSync(path, "{broken");
  const broken = loadCatalog(path);
  expect(broken.status).not.toBe(0);
  expect(broken.stderr).toContain("SyntaxError");
});
