#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { fileURLToPath } from "node:url";
import { convertLasFilesToCopc, discoverPdal, type PdalCopcResult } from "../src/conversion/pdal";
import { createConversionWorker } from "../src/conversion/worker";

// This process must never delegate back to itself through a remote backend.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("CADGROUND_CONVERTER_") && !["CADGROUND_CONVERTER_SIGNING_KEY", "CADGROUND_CONVERTER_ROOT", "CADGROUND_CONVERTER_PORT", "CADGROUND_CONVERTER_HOST", "CADGROUND_CONVERTER_TLS_CERT", "CADGROUND_CONVERTER_TLS_KEY"].includes(name)) {
    delete process.env[name];
  }
}
const backend = await discoverPdal(process.env.CADGROUND_PDAL ?? "/usr/local/bin/pdal");
if (!backend) { throw new Error("The conversion worker requires local PDAL."); }
if (process.argv[2] === "--convert-once") {
  const [, , , input, output, localize] = process.argv;
  if (!input || !output || !["true", "false"].includes(localize ?? "")) { throw new Error("Invalid isolated conversion arguments."); }
  const result = await convertLasFilesToCopc(backend, [input], output, localize === "true");
  await writeFile(`${output}.json`, JSON.stringify(result), { mode: 0o600, flag: "wx" });
} else {
  const required = (name: string) => {
    const value = process.env[name];
    if (!value) { throw new Error(`${name} is required.`); }
    return value;
  };
  const worker = await createConversionWorker({
    root: required("CADGROUND_CONVERTER_ROOT"),
    signingKey: required("CADGROUND_CONVERTER_SIGNING_KEY"),
    backend,
    onFatal: (error) => { console.error("Fatal converter failure; systemd must restart the worker.", error); process.exit(1); },
    convert: async (input, output, localize, signal) => {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--convert-once", input, output, String(localize)], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CADGROUND_CONVERTER_"))) });
        let diagnostics = "";
        child.stderr.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-8192); });
        const stop = () => {
          if (child.pid) {
            try { process.kill(-child.pid, "SIGKILL"); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") { console.error("Could not stop PDAL process group.", error); } }
          }
        };
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) { stop(); }
        child.once("error", reject);
        child.once("close", (code) => {
          signal.removeEventListener("abort", stop);
          if (code === 0) { resolve(); }
          else { reject(new Error(`PDAL child failed (${code}): ${diagnostics}`)); }
        });
      });
      return JSON.parse(await readFile(`${output}.json`, "utf8")) as PdalCopcResult;
    },
  });
  const server = createServer({
    cert: await readFile(required("CADGROUND_CONVERTER_TLS_CERT")),
    key: await readFile(required("CADGROUND_CONVERTER_TLS_KEY")),
    maxHeaderSize: 16 * 1024,
  }, (request, response) => { void worker.handler(request, response); });
  server.requestTimeout = 20 * 60_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 5000;
  const port = Number(process.env.CADGROUND_CONVERTER_PORT ?? "8443");
  if (!Number.isInteger(port) || port < 1 || port > 65535) { throw new Error("Invalid converter port."); }
  server.listen(port, process.env.CADGROUND_CONVERTER_HOST ?? "127.0.0.1", () => {
    console.log(JSON.stringify({ event: "converter_listening", port, pdalVersion: backend.version }));
  });
  const shutdown = () => {
    server.close();
    server.closeAllConnections();
    void worker.close().then(() => process.exit(0), (error) => { console.error("Converter shutdown failed.", error); process.exit(1); });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
