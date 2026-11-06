import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, statfs, writeFile, mkdir } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PdalCopcResult } from "./pdal";
import { createConversionWorker, type ConversionWorkerOptions } from "./worker";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, statfs: vi.fn(original.statfs) };
});

const key = "a".repeat(64);
const owner = randomUUID();
const source = Buffer.from("LAS fixture");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const token = (clientId: string, secret = key) => {
  const payload = Buffer.from(JSON.stringify({ clientId })).toString("base64url");
  return `Bearer ${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
};
const result = { pointCount: 4, sourcePointCount: 4, dimensions: [], inspection: { pointCount: 4 }, transform: { localized: true, sourceOrigin: [0, 0, 0] } } as unknown as PdalCopcResult;
const waitFor = async (predicate: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await predicate()) { return; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Worker did not reach the expected state.");
};
describe("private conversion worker", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.mocked(statfs).mockReset();
    for (const close of cleanup.splice(0).reverse()) { await close(); }
  });
  const start = async (overrides: Partial<ConversionWorkerOptions> = {}) => {
    const root = overrides.root ?? await mkdtemp(join(tmpdir(), "cadground-worker-"));
    if (!overrides.root) { cleanup.push(() => rm(root, { recursive: true, force: true })); }
    const convert = vi.fn(async (_input: string, output: string, _localize: boolean, _signal: AbortSignal) => { await writeFile(output, "verified COPC"); return result; });
    const worker = await createConversionWorker({ root, signingKey: key, minFreeDiskBytes: 0, maxArtifactBytes: 1024, backend: { path: "/fixture/pdal", version: "2.10.2", drivers: ["readers.las", "readers.copc", "writers.copc"] }, convert, ...overrides });
    const server = createServer((request, response) => { void worker.handler(request, response); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") { throw new Error("Missing test server address."); }
    const base = `http://127.0.0.1:${address.port}`;
    let stopped = false;
    const close = async () => {
      if (stopped) { return; }
      stopped = true;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await worker.close();
    };
    cleanup.push(close);
    const get = (path: string, client = owner) => fetch(base + path, { headers: { authorization: token(client) } });
    const upload = (bytes = source, extra: Record<string, string> = {}, client = owner) => fetch(`${base}/v1/jobs?localize=true`, { method: "POST", headers: { authorization: token(client), "content-length": String(bytes.length), "x-source-sha256": hash(bytes), "x-source-extension": "laz", "x-idempotency-key": randomUUID(), ...extra }, body: bytes });
    return { root, base, server, convert, worker, get, upload, close };
  };

  it("requires authentic credentials with a UUID client ID", async () => {
    const app = await start();
    for (const authorization of ["", token(owner, "wrong"), token("../../escape"), "Bearer a.b"]) {
      const response = await fetch(`${app.base}/v1/capabilities`, { headers: { authorization } });
      expect(response.status).toBe(401);
    }
    expect(await (await app.get("/v1/capabilities")).json()).toEqual({ version: "2.10.2", drivers: ["readers.las", "readers.copc", "writers.copc"] });
  });

  it("streams a source, persists the result, and restricts every read to its owner", async () => {
    const app = await start();
    const response = await app.upload();
    expect(response.status).toBe(202);
    const job = await response.json();
    await waitFor(async () => (await (await app.get(`/v1/jobs/${job.id}`)).json()).status === "ready");
    const ready = await (await app.get(`/v1/jobs/${job.id}`)).json();
    expect(ready.result).toEqual({ conversion: result, pdalVersion: "2.10.2", artifact: { sha256: hash(Buffer.from("verified COPC")), byteLength: 13 } });
    expect(await readFile(join(app.root, job.id, "source.laz"))).toEqual(source);
    expect(await (await app.get(`/v1/jobs/${job.id}/artifact`)).text()).toBe("verified COPC");
    const other = randomUUID();
    expect((await app.get(`/v1/jobs/${job.id}`, other)).status).toBe(404);
    expect((await app.get(`/v1/jobs/${job.id}/artifact`, other)).status).toBe(404);
    expect(JSON.parse(await readFile(join(app.root, job.id, "job.json"), "utf8")).status).toBe("ready");
  });

  it("does not convert an idempotent retry twice and rejects source changes", async () => {
    const app = await start();
    const idempotency = randomUUID();
    const first = await (await app.upload(source, { "x-idempotency-key": idempotency })).json();
    const second = await (await app.upload(source, { "x-idempotency-key": idempotency })).json();
    expect(second.id).toBe(first.id);
    expect((await app.upload(Buffer.from("different"), { "x-idempotency-key": idempotency })).status).toBe(409);
    await waitFor(async () => (await (await app.get(`/v1/jobs/${first.id}`)).json()).status === "ready");
    expect(app.convert).toHaveBeenCalledTimes(1);
    // The same external key is independent for another project's credential.
    const other = await (await app.upload(source, { "x-idempotency-key": idempotency }, randomUUID())).json();
    expect(other.id).not.toBe(first.id);
  });

  it("serializes PDAL jobs while accepting multiple uploads", async () => {
    let running = 0;
    let maximum = 0;
    const app = await start({ convert: async (_input, output) => {
      running += 1;
      maximum = Math.max(maximum, running);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await writeFile(output, "COPC");
      running -= 1;
      return result;
    } });
    const jobs = await Promise.all([1, 2, 3].map(async () => (await app.upload()).json()));
    await waitFor(async () => (await Promise.all(jobs.map(async (job) => (await (await app.get(`/v1/jobs/${job.id}`)).json()).status))).every((status) => status === "ready"));
    expect(maximum).toBe(1);
  });

  it("rejects oversized and untrusted input headers without creating jobs", async () => {
    const app = await start({ maxUploadBytes: 20 });
    expect((await app.upload(Buffer.alloc(21))).status).toBe(413);
    expect((await app.upload(source, { "x-source-extension": "../../evil" })).status).toBe(400);
    expect((await app.upload(source, { "x-idempotency-key": "../evil" })).status).toBe(400);
    expect((await app.upload(source, { "x-source-sha256": "not-a-checksum" })).status).toBe(400);
    expect(await readdir(app.root)).toEqual([]);
  });

  it("removes a corrupt upload and never schedules its conversion", async () => {
    const app = await start();
    expect((await app.upload(source, { "x-source-sha256": "0".repeat(64) })).status).toBe(422);
    expect(await readdir(app.root)).toEqual([]);
    expect(app.convert).not.toHaveBeenCalled();
  });

  it("cleans a disconnected partial upload", async () => {
    const app = await start();
    await new Promise<void>((resolve) => {
      const request = httpRequest(`${app.base}/v1/jobs?localize=true`, { method: "POST", headers: { authorization: token(owner), "content-length": "1000", "x-source-sha256": "0".repeat(64), "x-source-extension": "las", "x-idempotency-key": randomUUID() } });
      request.on("error", () => resolve());
      request.on("close", () => resolve());
      request.write("partial");
      setTimeout(() => request.destroy(), 30);
    });
    await waitFor(async () => (await readdir(app.root)).length === 0);
    expect(app.convert).not.toHaveBeenCalled();
  });

  it("bounds the queue and kills timed out work through its abort signal", async () => {
    const convert = vi.fn((_input: string, _output: string, _localize: boolean, signal: AbortSignal) => new Promise<PdalCopcResult>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); }));
    const app = await start({ maxQueuedJobs: 1, jobTimeoutMs: 100, convert });
    const job = await (await app.upload()).json();
    expect((await app.upload()).status).toBe(429);
    await waitFor(async () => (await (await app.get(`/v1/jobs/${job.id}`)).json()).status === "failed");
    expect((await app.get(`/v1/jobs/${job.id}/artifact`)).status).toBe(409);
    expect(await readdir(join(app.root, job.id))).not.toContain("artifact.copc.laz");
  });

  it("fails incomplete point counts and does not serve partial artifacts", async () => {
    const app = await start({ convert: async (_input, output) => { await writeFile(output, "incomplete"); return { ...result, pointCount: 3 }; } });
    const job = await (await app.upload()).json();
    await waitFor(async () => (await (await app.get(`/v1/jobs/${job.id}`)).json()).status === "failed");
    expect((await app.get(`/v1/jobs/${job.id}/artifact`)).status).toBe(409);
    expect(await readdir(join(app.root, job.id))).not.toContain("artifact.copc.laz");
  });

  it("reports a fatal persistence failure so the service can restart", async () => {
    const onFatal = vi.fn();
    const app = await start({ onFatal, convert: async (_input, output) => {
      await writeFile(output, "COPC");
      const manifest = join(output, "..", "job.json");
      await rm(manifest);
      await mkdir(manifest);
      return result;
    } });
    await app.upload();
    await waitFor(async () => onFatal.mock.calls.length === 1);
    expect((await app.get("/v1/capabilities")).status).toBe(503);
  });

  it("rejects an output exceeding its reserved artifact allowance", async () => {
    const app = await start({ maxArtifactBytes: 2 });
    const job = await (await app.upload()).json();
    await waitFor(async () => (await (await app.get(`/v1/jobs/${job.id}`)).json()).status === "failed");
    expect((await app.get(`/v1/jobs/${job.id}/artifact`)).status).toBe(409);
  });

  it("rejects disk exhaustion before saving an upload", async () => {
    const app = await start({ maxDiskBytes: 1 });
    expect((await app.upload()).status).toBe(507);
    expect(await readdir(app.root)).toEqual([]);
  });

  it("protects the running artifact's physical disk reservation from another upload", async () => {
    let release!: () => void;
    let started = false;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const app = await start({
      maxArtifactBytes: 1024,
      minFreeDiskBytes: 10,
      convert: async (_input, output) => {
        started = true;
        await blocked;
        await writeFile(output, "COPC");
        return result;
      },
    });
    try {
      const job = await (await app.upload()).json();
      await waitFor(async () => started);
      const disk = await statfs(app.root);
      // The new payload and safety margin fit, but the running job still needs
      // its reserved 1024 bytes. The logical 40-GiB quota is not exhausted.
      vi.mocked(statfs).mockResolvedValueOnce({ ...disk, bavail: 1024, bsize: 1 });
      expect((await app.upload()).status).toBe(507);
      expect(await readdir(app.root)).toEqual([job.id]);
      expect((await (await app.get(`/v1/jobs/${job.id}`)).json()).status).toBe("running");
    } finally {
      release();
    }
  });

  it("marks crashed running jobs failed on restart and retains their sources", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadground-worker-restart-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const id = randomUUID();
    await mkdir(join(root, id));
    await writeFile(join(root, id, "source.laz"), source);
    await writeFile(join(root, id, "artifact.copc.laz"), "partial");
    await writeFile(join(root, id, "job.json"), JSON.stringify({ id, clientId: owner, key: randomUUID(), extension: "laz", sha256: hash(source), byteLength: source.length, localize: true, status: "running", updatedAt: Date.now() }));
    const app = await start({ root });
    const job = await (await app.get(`/v1/jobs/${id}`)).json();
    expect(job.status).toBe("failed");
    expect(job.error).toContain("worker restart");
    expect(await readFile(join(root, id, "source.laz"))).toEqual(source);
    expect(await readdir(join(root, id))).not.toContain("artifact.copc.laz");
    expect(app.convert).not.toHaveBeenCalled();
  });

  it("expires terminal jobs without deleting pending work", async () => {
    const app = await start();
    const job = await (await app.upload()).json();
    await waitFor(async () => (await (await app.get(`/v1/jobs/${job.id}`)).json()).status === "ready");
    await app.close();
    const pendingId = randomUUID();
    await mkdir(join(app.root, pendingId));
    await writeFile(join(app.root, pendingId, "source.laz"), source);
    await writeFile(join(app.root, pendingId, "job.json"), JSON.stringify({ id: pendingId, clientId: owner, key: randomUUID(), extension: "laz", sha256: hash(source), byteLength: source.length, localize: true, status: "queued", updatedAt: 1 }));
    const restarted = await start({ root: app.root, ttlMs: 0 });
    expect((await restarted.get(`/v1/jobs/${job.id}`)).status).toBe(404);
    await waitFor(async () => (await (await restarted.get(`/v1/jobs/${pendingId}`)).json()).status === "ready");
    expect(await readdir(app.root)).toEqual([pendingId]);
    expect(restarted.convert).toHaveBeenCalledTimes(1);
  });
});
