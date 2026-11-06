import { fileURLToPath } from "node:url";

// Absolute paths also work for reconstruction runs and image jobs with their
// own working directory. Codex validates the catalog and reports load errors.
export const CODEX_MODEL_CATALOG_ARGS = [
  "--config",
  `model_catalog_json=${JSON.stringify(fileURLToPath(new URL("./models.json", import.meta.url)))}`,
];
