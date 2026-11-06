// Browser fixture with the real Files panel, file server, and production sandbox.
// CADGROUND_BASE_PATH=/cadground/ node --import tsx tests/pdf-preview.fixture.ts
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createViteServer } from "vite";
import { SessionHub } from "../src/hub/SessionHub";
import { WorkspaceHub } from "../src/hub/WorkspaceHub";

if (process.env.CADGROUND_BASE_PATH !== "/cadground/") {
  throw new Error("Run this fixture with CADGROUND_BASE_PATH=/cadground/");
}
const root = await mkdtemp(join(tmpdir(), "cadground-pdf-preview-"));
const files = join(root, "default/project/files");
await mkdir(files, { recursive: true });
const streams = ["BT /F1 28 Tf 45 700 Td (PDF preview - first page) Tj ET\n0.1 0.4 0.8 rg 45 450 350 140 re f\n",
  "BT /F1 28 Tf 45 700 Td (PDF preview - second page) Tj ET\n0.1 0.6 0.3 rg 45 450 350 140 re f\n"];
const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>",
  `<< /Length ${streams[0]!.length} >>\nstream\n${streams[0]}endstream`,
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>",
  `<< /Length ${streams[1]!.length} >>\nstream\n${streams[1]}endstream`,
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
let pdf = "%PDF-1.4\n";
const offsets = [0];
for (const [index, object] of objects.entries()) {
  offsets.push(Buffer.byteLength(pdf));
  pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
}
const xref = Buffer.byteLength(pdf);
pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
await writeFile(join(files, "two-pages.pdf"), pdf);
await writeFile(join(files, "invalid.pdf"), "This is not a PDF.");
if (process.env.CADGROUND_PDF_SAMPLE) {
  await copyFile(process.env.CADGROUND_PDF_SAMPLE, join(files, "sample.pdf"));
}
const hub = new WorkspaceHub("127.0.0.1", 0, (id) => new SessionHub(
  "127.0.0.1", 0, join(root, id, "clouds"), undefined,
  join(root, id, "conversions"), join(root, id, "poisson"), join(root, id, "geometry"),
  undefined, id, join(root, id),
), root);
await hub.start();
const editor = await createViteServer({
  server: { host: "127.0.0.1", port: 9047, strictPort: true, proxy: {
    "/cadground/hub": {
      target: hub.origin,
      rewrite: (path) => path.slice("/cadground/hub".length),
      configure(proxy) {
        proxy.on("proxyRes", (response) => {
          response.headers["content-security-policy"] = [
            String(response.headers["content-security-policy"] || ""), "frame-ancestors http://localhost:9046",
          ].filter(Boolean);
        });
      },
    },
  } },
});
await editor.listen();
const parent = createServer((request, response) => {
  response.writeHead(200, { "Content-Type": "text/html" });
  response.end('<!doctype html><title>Sandbox PDF regression</title><iframe title="CADground editor" ' +
    'src="http://localhost:9047/cadground/tests/pdf-preview.html?editorSession=fixture" ' +
    'sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups" ' +
    'style="border:0;width:98vw;height:96vh"></iframe>');
});
parent.listen(9046, "127.0.0.1", () => console.log("PDF regression fixture: http://localhost:9046"));
process.on("SIGINT", async () => {
  await editor.close();
  await hub.stop();
  parent.close();
  await rm(root, { recursive: true, force: true });
  process.exit(0);
});
