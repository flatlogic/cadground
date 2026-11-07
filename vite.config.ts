import { defineConfig, type ProxyOptions } from "vite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readDemoCatalog } from "./src/demoCatalog.node";

const basePath = process.env.CADGROUND_BASE_PATH ?? "/";
if (!basePath.startsWith("/") || !basePath.endsWith("/")) {
  throw new Error(
    `CADGROUND_BASE_PATH must start and end with a slash: ${basePath}`,
  );
}

// Several CADground instances can share one machine (the hosted Free worker),
// each with its own pair of ports.
const uiPort = Number(process.env.CADGROUND_UI_PORT ?? 5173);
const hubPort = Number(process.env.CADGROUND_HUB_PORT ?? 5174);

// Keep PDF fonts, character maps and image decoders on the same protected origin.
const pdfResources = ["cmaps", "standard_fonts", "wasm"].flatMap((directory) => {
  const root = new URL(`./node_modules/pdfjs-dist/${directory}/`, import.meta.url);
  return readdirSync(root).map((name) => ({
    path: `assets/pdf/${directory}/${name}`,
    file: fileURLToPath(new URL(name, root)),
  }));
});

const hubPrefix = `${basePath}hub`;
const hubProxy: Record<string, ProxyOptions> = {
  [hubPrefix]: {
    target: `http://127.0.0.1:${hubPort}`,
    ws: true,
    rewrite: (path: string) => path.slice(hubPrefix.length) || "/",
    configure: (proxy) => {
      proxy.on("proxyReqWs", (proxyRequest, request) => {
        const origin = request.headers.origin;
        if (origin === `http://${request.headers.host}`) {
          proxyRequest.setHeader("origin", `http://127.0.0.1:${uiPort}`);
        }
      });
    },
  },
};

export default defineConfig({
  base: basePath,
  plugins: [{
    name: "pdf-preview-resources",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const resource = pdfResources.find((item) => `${basePath}${item.path}` === request.url?.split("?")[0]);
        if (!resource) {
          next();
          return;
        }
        response.setHeader("Content-Type", resource.path.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
        response.end(readFileSync(resource.file));
      });
    },
    generateBundle() {
      for (const resource of pdfResources) {
        this.emitFile({ type: "asset", fileName: resource.path, source: readFileSync(resource.file) });
      }
    },
  }],
  define: {
    "import.meta.env.CADGROUND_DEMO_CATALOG_DATA": JSON.stringify(readDemoCatalog()),
    "import.meta.env.CADGROUND_CLOUD_LOCAL": JSON.stringify(process.env.CADGROUND_CLOUD_LOCAL ?? ""),
    "import.meta.env.CADGROUND_LOCAL_MODE": JSON.stringify(process.env.CADGROUND_LOCAL_MODE ?? ""),
    "import.meta.env.CADGROUND_LOCAL_AI_PROVIDER": JSON.stringify(process.env.CADGROUND_LOCAL_AI_PROVIDER ?? "codex"),
  },
  server: {
    host: process.env.CADGROUND_LOCAL_MODE === "1" ? "127.0.0.1" : "0.0.0.0",
    port: uiPort,
    strictPort: process.env.CADGROUND_LOCAL_MODE === "1",
    proxy: hubProxy,
    watch: null,
  },
  preview: {
    host: "127.0.0.1",
    port: uiPort,
    strictPort: true,
    proxy: hubProxy,
  },
});
