import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const projectRoot = fileURLToPath(new URL("../", import.meta.url));

// The npm build preserves these paths and emits .js instead of .ts.
export function nodeScriptArgs(entry: string, root = projectRoot): string[] {
  if (import.meta.url.endsWith(".js")) {
    return [resolve(root, `${entry}.js`)];
  }
  const require = createRequire(import.meta.url);
  return ["--import", pathToFileURL(require.resolve("tsx/esm")).href, resolve(root, `${entry}.ts`)];
}
