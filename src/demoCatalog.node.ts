import { readFileSync } from "node:fs";
import builtInCatalog from "./demoCatalog.json" with { type: "json" };

export function readDemoCatalog(path = process.env.CADGROUND_DEMO_CATALOG): typeof builtInCatalog {
  if (path) {
    return JSON.parse(readFileSync(path, "utf8"));
  }
  return builtInCatalog;
}

export default readDemoCatalog();
