import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { WorkspaceHub } from "../hub/WorkspaceHub";
import { projectRoot } from "../nodeRuntime";

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".wasm": "application/wasm", ".woff2": "font/woff2", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".glb": "model/gltf-binary",
};

async function serveFile(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const pathname = decodeURIComponent(new URL(request.url!, "http://localhost").pathname);
  const directory = pathname.startsWith("/scenes/") ? resolve(projectRoot, "scenes") : resolve(projectRoot, "ui");
  const name = pathname.startsWith("/scenes/") ? pathname.slice("/scenes/".length) : pathname.slice(1) || "index.html";
  const file = resolve(directory, name);
  const within = relative(directory, file);
  if (within.startsWith("..") || isAbsolute(within)) {
    response.writeHead(403).end();
    return;
  }
  const metadata = await stat(file);
  if (!metadata.isFile()) {
    response.writeHead(404).end();
    return;
  }
  if (file === resolve(projectRoot, "ui/index.html")) {
    const provider = process.env.CADGROUND_LOCAL_AI_PROVIDER!;
    const html = (await readFile(file, "utf8")).replace("<head>", `<head><meta name="cadground-ai-provider" content="${provider}">`);
    response.writeHead(200, { "Content-Type": mimeTypes[".html"], "Content-Length": Buffer.byteLength(html), "Cache-Control": "no-store" });
    response.end(request.method === "HEAD" ? undefined : html);
    return;
  }
  let start = 0;
  let end = metadata.size - 1;
  let status = 200;
  const headers: Record<string, string | number> = {
    "Content-Type": mimeTypes[extname(file)] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
  };
  if (request.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, metadata.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
    } else {
      start = metadata.size;
    }
    if (start > end || start < 0 || start >= metadata.size) {
      response.writeHead(416, { "Content-Range": `bytes */${metadata.size}` }).end();
      return;
    }
    status = 206;
    headers["Content-Range"] = `bytes ${start}-${end}/${metadata.size}`;
  }
  headers["Content-Length"] = Math.max(0, end - start + 1);
  response.writeHead(status, headers);
  if (request.method === "HEAD" || metadata.size === 0) {
    response.end();
    return;
  }
  const stream = createReadStream(file, { start, end });
  stream.on("error", (error) => {
    console.error(`[CADground] Could not read ${file}:`, error);
    response.destroy(error);
  });
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}

export async function startLocalServer(uiPort: number, hubPort: number): Promise<{ close(): Promise<void> }> {
  const hub = new WorkspaceHub("127.0.0.1", hubPort, undefined, process.env.CADGROUND_WORKSPACE_ROOT);
  await hub.start();
  const server = createServer({ requestTimeout: 20 * 60_000, headersTimeout: 60_000 }, (request, response) => {
    if (request.url === "/hub" || request.url?.startsWith("/hub/")) {
      const proxy = httpRequest({ hostname: "127.0.0.1", port: hubPort,
        method: request.method, path: request.url.slice(4) || "/", headers: request.headers }, (upstream) => {
        response.writeHead(upstream.statusCode!, upstream.headers);
        upstream.pipe(response);
      });
      proxy.on("error", (error) => {
        console.error("[CADground] Local server request failed:", error);
        if (!response.headersSent) {
          response.writeHead(502);
        }
        response.end("Local server request failed. See the terminal for details.");
      });
      response.on("close", () => proxy.destroy());
      request.pipe(proxy);
      return;
    }
    void serveFile(request, response).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        response.writeHead(404).end("Not found");
        return;
      }
      console.error("[CADground] File request failed:", error);
      response.writeHead(error instanceof URIError ? 400 : 500).end("File request failed.");
    });
  });
  server.on("upgrade", (request, socket, head) => {
    if (!request.url?.startsWith("/hub/ws")) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const headers = { ...request.headers };
    if (headers.origin === `http://${request.headers.host}`) {
      headers.origin = `http://127.0.0.1:${uiPort}`;
    }
    const proxy = httpRequest({ hostname: "127.0.0.1", port: hubPort,
      path: request.url.slice(4), headers });
    proxy.on("upgrade", (response, upstream, upstreamHead) => {
      socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`);
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        socket.write(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`);
      }
      socket.write("\r\n");
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstream.write(head);
      socket.on("error", () => upstream.destroy());
      upstream.on("error", (error) => { console.error("[CADground] Browser connection failed:", error); socket.destroy(); });
      socket.on("close", () => upstream.destroy());
      upstream.pipe(socket).pipe(upstream);
    });
    proxy.on("response", (response) => {
      socket.end(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\nConnection: close\r\n\r\n`);
      response.resume();
    });
    proxy.on("error", (error) => { console.error("[CADground] Browser connection failed:", error); socket.destroy(); });
    proxy.end();
  });
  try {
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen(uiPort, "127.0.0.1", () => { server.off("error", reject); done(); });
    });
  } catch (error) {
    await hub.stop();
    throw error;
  }
  return {
    async close() {
      await hub.stop();
      await new Promise<void>((done, reject) => {
        server.close((error) => { if (error) reject(error); else done(); });
        server.closeAllConnections();
      });
    },
  };
}
