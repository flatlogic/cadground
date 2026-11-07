import type builtInCatalog from "./demoCatalog.json";

// Vite supplies the same catalog that the Node server reads at startup.
const catalog = import.meta.env.CADGROUND_DEMO_CATALOG_DATA as typeof builtInCatalog;
export default catalog;
