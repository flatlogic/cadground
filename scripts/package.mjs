// Build the reviewed local distribution, then pack the files users will install.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(root, "dist/npm");
const policyRoot = resolve(root, "release/open-source");
const privateSource = existsSync(resolve(policyRoot, "files.json"));
const policy = privateSource ? JSON.parse(await readFile(resolve(policyRoot, "files.json"), "utf8")) : null;
const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
assert(process.env.npm_execpath, "Run npm run package.");
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

// These are the same five approved examples as the source export. Never bundle
// the private gallery or copy entire asset/source directories into the package.
const catalog = JSON.parse(await readFile(resolve(root, "src/demoCatalog.json"), "utf8"));
const scenes = Object.fromEntries(Object.values(catalog).flat().map((scene) => [scene.id, scene]));
const tower = { ...scenes["transmission-tower-22"],
  format: "Optional download · GLB + 52.29M survey points",
  downloadArchive: "cadground-transmission-tower-22-v1.zip",
  progressivePointCloud: { kind: "las", path: scenes["transmission-tower-22"].previewSourceUrl.replace(/^\//, ""),
    sourcePointCount: scenes["transmission-tower-22"].progressivePointCloud.sourcePointCount,
    sourceOrigin: scenes["transmission-tower-22"].progressivePointCloud.sourceOrigin },
};
const publicCatalog = { featured: [scenes["drone-roof-inspection"], scenes["scaniverse-room"], tower],
  additional: [], legacy: [scenes.demo, scenes["gabled-building"]] };
assert(Object.values(publicCatalog).flat().every(Boolean), "An approved example is missing.");
const catalogPath = resolve(root, "dist/package-catalog.json");
await writeFile(catalogPath, JSON.stringify(publicCatalog));

const dependencies = Object.keys(manifest.dependencies);
const bundle = await rolldown({
  cwd: root,
  input: ["src/local/cli.ts", "src/mcp/server.ts", "scripts/setup-poisson.ts", "scripts/setup-reconstruction.ts"],
  platform: "node",
  external: (id) => id.startsWith("node:") || dependencies.some((name) => id === name || id.startsWith(`${name}/`)),
  plugins: [{ name: "approved-demo-catalog", load(id) {
    if (resolve(id) === resolve(root, "src/demoCatalog.json")) return { code: JSON.stringify(publicCatalog), moduleType: "json" };
  } }],
});
try {
  await bundle.write({ dir: output, format: "esm", preserveModules: true, preserveModulesRoot: root,
    entryFileNames: "[name].js", chunkFileNames: "[name].js", sourcemap: false });
} finally {
  await bundle.close();
}

Object.assign(process.env, { CADGROUND_LOCAL_MODE: "1", CADGROUND_CLOUD_LOCAL: "", CADGROUND_BASE_PATH: "/",
  CADGROUND_DEMO_CATALOG: catalogPath, CADGROUND_LOCAL_AI_PROVIDER: "codex" });
const { build } = await import("vite");
await build({ root, publicDir: false, build: { outDir: resolve(output, "ui"), emptyOutDir: false } });

async function include(path, destination = path) {
  const replacement = policy?.distributionFiles[path];
  const source = replacement ? resolve(policyRoot, replacement) : resolve(root, path);
  const target = resolve(output, destination);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  const data = await readFile(target);
  assert(!data.subarray(0, 80).toString().startsWith("version https://git-lfs.github.com/spec/v1"), `Fetch the actual example asset before packaging: ${path}`);
}
const files = [
  "README.md", "AGENTS.md", "LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md", "CHANGELOG.md", "CONTRIBUTING.md",
  "llms-read-this.md", ".agents/skills/cadground/SKILL.md", ".agents/skills/cadground/agents/openai.yaml",
  "requirements-poisson.txt", "requirements-reconstruction.txt", "src/codex/models.json",
  "third-party/openai-codex/LICENSE", "third-party/openai-codex/NOTICE", "src/design-system/assets/Inter-LICENSE.txt",
  "docs/local-development.md", "docs/repository-development.md", "docs/first-measurement.md", "docs/npm-package.md",
  "docs/graphics-troubleshooting.md",
  "docs/examples/first-measurement.json", "docs/media/roof-inspection.png", "docs/media/measurement-view.png",
  "docs/media/first-measurement.gif", "docs/media/first-measurement.mp4",
  "docs/media/e1-scan-to-cad.gif",
  "scripts/bspline-surface-fit.py", "scripts/fixed-topology-fit.py", "scripts/minimum-obb.py",
  "scripts/poisson-reconstruct.py", "scripts/polyfit-reconstruct.py", "scripts/polyfit-reconstruct.cpp", "scripts/reconstruction_common.py",
  "scenes/10_gabled_building/gabled-building.ply", "scenes/10_gabled_building/ground-truth.json",
  "scenes/14_scaniverse_room/LICENSE.txt", "scenes/14_scaniverse_room/scaniverse-model 62.ply",
  "scenes/25_public_scans/drone-roof-inspection/LICENSE.txt", "scenes/25_public_scans/drone-roof-inspection/mesh.glb",
  "scenes/26_optelos_demos/NOTICE.txt", "scenes/26_optelos_demos/transmission-tower-22/manifest.json",
];
for (const file of files) await include(file);
for (const file of ["favicon.svg", "demo-previews/demo.webp", "demo-previews/gabled-building.webp",
  "demo-previews/drone-roof-inspection.webp", "demo-previews/scaniverse-room.webp", "demo-previews/transmission-tower-22.webp"]) {
  await include(`public/${file}`, `ui/${file}`);
}
const packageJson = {
  name: "cadground", version: manifest.version,
  description: "Open-source 3D agent harness for real-world scans. Give AI agents a virtual drone and tools to inspect, measure, and reconstruct editable CAD.",
  license: "GPL-3.0-only", author: "Optelos and Flatlogic", type: "module", engines: manifest.engines,
  bin: { cadground: "src/local/cli.js" },
  files: ["src", "scripts", "ui", "scenes", ".agents", "docs", "third-party", "requirements-*.txt", "llms-read-this.md", "AGENTS.md", "NOTICE", "THIRD_PARTY_NOTICES.md", "CHANGELOG.md", "CONTRIBUTING.md"],
  repository: { type: "git", url: "git+https://github.com/flatlogic/cadground.git" },
  homepage: "https://cadground.ai", bugs: { url: "https://github.com/flatlogic/cadground/issues" },
  keywords: ["ai-agents", "agent-harness", "3d", "spatial-ai", "point-cloud", "scan-to-cad", "cad", "3d-reconstruction", "mcp", "photogrammetry"],
  publishConfig: { access: "public" }, dependencies: manifest.dependencies, overrides: manifest.overrides,
};
await writeFile(resolve(output, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
await chmod(resolve(output, "src/local/cli.js"), 0o755);
const packed = spawnSync(process.execPath, [process.env.npm_execpath, "pack", "--json", "--pack-destination", resolve(root, "dist")], { cwd: output, encoding: "utf8" });
assert.equal(packed.status, 0, `npm pack failed:\n${packed.stderr}`);
const [result] = JSON.parse(packed.stdout);
await writeFile(resolve(root, "dist/npm-package.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(`Package: dist/${result.filename}\nSize: ${(result.size / 1e6).toFixed(1)} MB; ${result.files.length} files\nIntegrity: ${result.integrity}`);
