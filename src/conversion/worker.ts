import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type { PdalBackend, PdalCopcResult } from "./pdal";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const GiB = 1024 ** 3;
type JobStatus = "queued" | "running" | "ready" | "failed";
export interface ConversionWorkerResult {
  conversion: PdalCopcResult;
  artifact: { sha256: string; byteLength: number };
  pdalVersion: string;
}
interface Job {
  id: string;
  clientId: string;
  key: string;
  extension: string;
  sha256: string;
  byteLength: number;
  localize: boolean;
  status: JobStatus;
  updatedAt: number;
  error?: string;
  result?: ConversionWorkerResult;
}
export interface ConversionWorkerOptions {
  root: string;
  signingKey: string;
  backend: PdalBackend;
  convert: (input: string, output: string, localize: boolean, signal: AbortSignal) => Promise<PdalCopcResult>;
  maxUploadBytes?: number;
  maxQueuedJobs?: number;
  maxDiskBytes?: number;
  maxArtifactBytes?: number;
  minFreeDiskBytes?: number;
  jobTimeoutMs?: number;
  ttlMs?: number;
  onFatal?: (error: unknown) => void;
}
class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
};
const publicJob = (job: Job) => ({ id: job.id, status: job.status, error: job.error, result: job.result });
const digestFile = async (path: string) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) { hash.update(chunk); }
  return hash.digest("hex");
};
const authenticate = (authorization: string | undefined, key: string): string => {
  const match = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(authorization ?? "");
  if (!match) { throw new RequestError(401, "Invalid converter credential."); }
  const signature = Buffer.from(match[2]!, "base64url");
  const expected = createHmac("sha256", key).update(match[1]!).digest();
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
    throw new RequestError(401, "Invalid converter credential.");
  }
  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8")); }
  catch { throw new RequestError(401, "Invalid converter credential."); }
  const clientId = (payload as { clientId?: unknown } | null)?.clientId;
  if (typeof clientId !== "string" || !UUID.test(clientId)) {
    throw new RequestError(401, "Invalid converter client ID.");
  }
  return clientId.toLowerCase();
};

export async function createConversionWorker(options: ConversionWorkerOptions) {
  if (!/^[a-f0-9]{64}$/i.test(options.signingKey)) { throw new Error("Converter signing key must be 32 random bytes encoded as hex."); }
  for (const driver of ["readers.las", "readers.copc", "writers.copc"]) {
    if (!options.backend.drivers.includes(driver)) { throw new Error(`PDAL is missing ${driver}.`); }
  }
  await mkdir(options.root, { recursive: true, mode: 0o700 });
  const jobs = new Map<string, Job>();
  const incoming = new Map<string, Promise<Job>>();
  let incomingBytes = 0;
  let artifactReservation = 0;
  let active = false;
  let closed = false;
  let activeController: AbortController | undefined;
  let work: Promise<void> | undefined;
  const persist = async (job: Job) => {
    const path = join(options.root, job.id, "job.json");
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(job), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  };
  for (const entry of await readdir(options.root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !UUID.test(entry.name)) { continue; }
    let job: Job;
    try { job = JSON.parse(await readFile(join(options.root, entry.name, "job.json"), "utf8")) as Job; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw error; }
      // A process died before an upload was committed; no job can reference it.
      await rm(join(options.root, entry.name), { recursive: true });
      continue;
    }
    if (job.id !== entry.name || !UUID.test(job.clientId) || !UUID.test(job.key) ||
        !["las", "laz"].includes(job.extension) || !SHA256.test(job.sha256) ||
        !Number.isSafeInteger(job.byteLength) || job.byteLength <= 0 ||
        !["queued", "running", "ready", "failed"].includes(job.status)) {
      throw new Error(`Invalid persisted converter job ${entry.name}.`);
    }
    if (job.status === "running") {
      job.status = "failed";
      job.error = "Conversion was interrupted by a worker restart. Retry with a new job key.";
      job.updatedAt = Date.now();
      await persist(job);
      await rm(join(options.root, job.id, "artifact.copc.laz"), { force: true });
      await rm(join(options.root, job.id, "artifact.copc.laz.json"), { force: true });
    }
    jobs.set(job.id, job);
  }
  const diskBytes = async () => {
    let bytes = incomingBytes + artifactReservation;
    for (const job of jobs.values()) {
      bytes += job.byteLength + (job.result?.artifact.byteLength ?? 0);
    }
    return bytes;
  };
  const checkCapacity = async (bytes: number) => {
    const disk = await statfs(options.root);
    if (await diskBytes() + bytes > (options.maxDiskBytes ?? 40 * GiB) ||
        disk.bavail * disk.bsize < bytes + artifactReservation + incomingBytes + (options.minFreeDiskBytes ?? 2 * GiB)) {
      throw new RequestError(507, "Converter storage is full. Retry later.");
    }
  };
  const runQueue = () => {
    if (active || closed) { return; }
    active = true;
    work = (async () => {
      for (const job of jobs.values()) {
        if (closed) { break; }
        if (job.status !== "queued") { continue; }
        activeController = new AbortController();
        const timeout = setTimeout(() => activeController?.abort(new Error("Conversion time limit exceeded.")), options.jobTimeoutMs ?? 30 * 60_000);
        try {
          const artifactLimit = options.maxArtifactBytes ?? 12 * GiB;
          await checkCapacity(artifactLimit);
          artifactReservation = artifactLimit;
          job.status = "running";
          job.updatedAt = Date.now();
          await persist(job);
          const directory = join(options.root, job.id);
          const output = join(directory, "artifact.copc.laz");
          const conversion = await options.convert(join(directory, `source.${job.extension}`), output, job.localize, activeController.signal);
          activeController.signal.throwIfAborted();
          if (conversion.pointCount <= 0 || conversion.pointCount !== conversion.sourcePointCount) {
            throw new Error("Converted COPC did not preserve every source point.");
          }
          const info = await stat(output);
          if (info.size <= 0 || !info.isFile()) { throw new Error("Converter produced no COPC artifact."); }
          if (info.size > artifactLimit) { throw new Error("Converted COPC exceeds the artifact size limit."); }
          job.result = { conversion, artifact: { sha256: await digestFile(output), byteLength: info.size }, pdalVersion: options.backend.version };
          job.status = "ready";
        } catch (error) {
          console.error(JSON.stringify({ event: "conversion_failed", jobId: job.id, error: error instanceof Error ? error.message : String(error) }));
          job.status = "failed";
          job.error = activeController.signal.aborted ? "Conversion was interrupted or exceeded its time limit." : "PDAL conversion failed. The original project file is preserved.";
          await rm(join(options.root, job.id, "artifact.copc.laz"), { force: true });
          await rm(join(options.root, job.id, "artifact.copc.laz.json"), { force: true });
        } finally {
          clearTimeout(timeout);
          activeController = undefined;
          artifactReservation = 0;
        }
        job.updatedAt = Date.now();
        await persist(job);
      }
    })().catch((error) => {
      closed = true;
      console.error("Converter queue stopped after a persistence failure.", error);
      options.onFatal?.(error);
    }).finally(() => {
      active = false;
      if (!closed && [...jobs.values()].some((job) => job.status === "queued")) { runQueue(); }
    });
  };
  const cleanup = async () => {
    const cutoff = Date.now() - (options.ttlMs ?? 24 * 60 * 60_000);
    for (const job of jobs.values()) {
      if (["ready", "failed"].includes(job.status) && job.updatedAt < cutoff) {
        await rm(join(options.root, job.id), { recursive: true });
        jobs.delete(job.id);
      }
    }
  };
  await cleanup();
  const timer = setInterval(() => { cleanup().catch((error) => console.error("Converter expiry cleanup failed.", error)); }, 60_000);
  timer.unref();
  runQueue();
  const handler = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const clientId = authenticate(request.headers.authorization, options.signingKey);
      if (closed) { throw new RequestError(503, "Converter is shutting down."); }
      const url = new URL(request.url!, "https://converter.invalid");
      if (request.method === "GET" && url.pathname === "/v1/capabilities") {
        json(response, 200, { version: options.backend.version, drivers: options.backend.drivers }); return;
      }
      if (request.method === "POST" && url.pathname === "/v1/jobs") {
        const lengthHeader = request.headers["content-length"];
        const length = Number(lengthHeader);
        const sha256 = request.headers["x-source-sha256"];
        const extension = request.headers["x-source-extension"];
        const key = request.headers["x-idempotency-key"];
        const localize = url.searchParams.get("localize");
        if (typeof lengthHeader !== "string" || !/^\d+$/.test(lengthHeader) || !Number.isSafeInteger(length) || length <= 0) { throw new RequestError(411, "A positive Content-Length is required."); }
        if (length > (options.maxUploadBytes ?? GiB)) { throw new RequestError(413, "Source exceeds the converter upload limit."); }
        if (typeof sha256 !== "string" || !SHA256.test(sha256) || typeof extension !== "string" || !["las", "laz"].includes(extension) || typeof key !== "string" || !UUID.test(key) || !["true", "false"].includes(localize ?? "")) {
          throw new RequestError(400, "Invalid conversion parameters.");
        }
        const scopedKey = `${clientId}:${key.toLowerCase()}`;
        const existing = [...jobs.values()].find((job) => job.clientId === clientId && job.key === key.toLowerCase());
        const pending = incoming.get(scopedKey);
        if (existing || pending) {
          const job = existing ?? await pending!;
          if (job.sha256 !== sha256 || job.byteLength !== length || job.extension !== extension || job.localize !== (localize === "true")) { throw new RequestError(409, "This job key belongs to a different source."); }
          request.resume();
          json(response, 202, publicJob(job)); return;
        }
        if ([...jobs.values()].filter((job) => ["queued", "running"].includes(job.status)).length + incoming.size >= (options.maxQueuedJobs ?? 4)) { throw new RequestError(429, "Converter queue is full. Retry later."); }
        // Reserve before any asynchronous work so concurrent uploads cannot bypass limits.
        incomingBytes += length;
        const upload = (async () => {
          const job: Job = { id: randomUUID(), clientId, key: key.toLowerCase(), extension, sha256, byteLength: length, localize: localize === "true", status: "queued", updatedAt: Date.now() };
          const directory = join(options.root, job.id);
          try {
            await checkCapacity(0);
            await mkdir(directory, { mode: 0o700 });
            const hash = createHash("sha256");
            let received = 0;
            const measure = new Transform({ transform(chunk: Buffer, _encoding, callback) {
              received += chunk.length;
              if (received > length) { callback(new RequestError(413, "Upload exceeded its declared length.")); return; }
              hash.update(chunk); callback(null, chunk);
            } });
            await pipeline(request, measure, createWriteStream(join(directory, `source.${extension}`), { flags: "wx", mode: 0o600 }));
            if (received !== length || hash.digest("hex") !== sha256) { throw new RequestError(422, "Source upload checksum or length does not match."); }
            await persist(job);
            jobs.set(job.id, job);
            return job;
          } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
          finally { incomingBytes -= length; }
        })();
        incoming.set(scopedKey, upload);
        try {
          const job = await upload;
          json(response, 202, publicJob(job));
          runQueue();
        } finally { incoming.delete(scopedKey); }
        return;
      }
      const match = /^\/v1\/jobs\/([0-9a-f-]+)(\/artifact)?$/i.exec(url.pathname);
      if (request.method === "GET" && match && UUID.test(match[1]!)) {
        const job = jobs.get(match[1]!.toLowerCase());
        if (!job || job.clientId !== clientId) { throw new RequestError(404, "Conversion job not found."); }
        if (!match[2]) { json(response, 200, publicJob(job)); return; }
        if (job.status !== "ready" || !job.result) { throw new RequestError(409, "Conversion artifact is not ready."); }
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": job.result.artifact.byteLength, "Cache-Control": "no-store" });
        await pipeline(createReadStream(join(options.root, job.id, "artifact.copc.laz")), response); return;
      }
      throw new RequestError(404, "Converter endpoint not found.");
    } catch (error) {
      if (!(error instanceof RequestError)) { console.error("Converter request failed.", error); }
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      request.resume();
      json(response, error instanceof RequestError ? error.status : 500, { error: error instanceof RequestError ? error.message : "Converter request failed." });
    }
  };
  return { handler, async close() { closed = true; clearInterval(timer); activeController?.abort(new Error("Worker shutdown.")); await work; await Promise.allSettled(incoming.values()); } };
}
