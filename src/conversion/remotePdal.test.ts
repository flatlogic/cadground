import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: transport.request }));
import { inspectLasHeader } from "./inspectSource";
import { discoverPdal, type PdalCopcResult } from "./pdal";
import { convertWithRemotePdal, discoverRemotePdal, remotePdalConfiguration } from "./remotePdal";

const config = { url: "https://converter.internal:9443", token: "owner-signed-token", ca: "private-ca" };
const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const roots: string[] = [];
const replies: Array<{ status?: number; body?: unknown; raw?: Buffer; error?: Error }> = [];
const uploads: Buffer[][] = [];

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "cadground-remote-pdal-"));
  roots.push(root);
  const input = join(root, "source.laz");
  const output = join(root, "preview.copc.laz");
  const bytes = Buffer.alloc(375);
  bytes.write("LASF");
  bytes[24] = 1;
  bytes[25] = 4;
  bytes.writeUInt16LE(375, 94);
  bytes.writeUInt32LE(375, 96);
  bytes.writeUInt16LE(20, 105);
  bytes.writeUInt32LE(2, 107);
  for (const offset of [131, 139, 147]) bytes.writeDoubleLE(0.01, offset);
  const source = await inspectLasHeader(await writeFile(input, bytes).then(() => input));
  const conversion: PdalCopcResult = {
    pointCount: 2, sourcePointCount: 2,
    dimensions: source.dimensions.map((entry) => ({ ...entry, preservedInPreview: true })),
    transform: { localized: true, sourceOrigin: [0, 0, 0], sourceFromPreview: { scale: [1, 1, 1], translation: [0, 0, 0] } },
    inspection: {
      pointCount: 2, bounds: source.bounds,
      dimensions: source.dimensions.map((entry) => ({ name: entry.sourceName })), summary: {}, schema: {},
    },
  };
  const id = randomUUID();
  const ready = {
    id, status: "ready",
    result: { conversion, artifact: { byteLength: bytes.length, sha256: sha256(bytes) }, pdalVersion: "2.10.2" },
  };
  return { root, input, output, bytes, conversion, id, ready };
};

beforeEach(() => {
  transport.request.mockReset();
  replies.length = 0;
  uploads.length = 0;
  transport.request.mockImplementation((_url, _options, callback) => {
    const req = new PassThrough();
    const chunks: Buffer[] = [];
    uploads.push(chunks);
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("finish", () => {
      const next = replies.shift();
      if (!next) throw new Error("Unexpected HTTPS request");
      if (next.error) {
        req.emit("error", next.error);
        return;
      }
      const res = Object.assign(new PassThrough(), { statusCode: next.status ?? 200 });
      callback(res as unknown as IncomingMessage);
      res.end(next.raw ?? Buffer.from(JSON.stringify(next.body ?? {})));
    });
    return req;
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("does not expose PDAL to a Free runtime even with stale converter credentials", async () => {
  vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "free-organization");
  vi.stubEnv("CADGROUND_CONVERTER_URL", config.url);
  vi.stubEnv("CADGROUND_CONVERTER_TOKEN", config.token);
  vi.stubEnv("CADGROUND_CONVERTER_CA_FILE", "/missing-private-ca");
  expect(await discoverPdal()).toBeUndefined();
  expect(transport.request).not.toHaveBeenCalled();
  await expect(remotePdalConfiguration()).rejects.toThrow("Pro");
});

describe("remote PDAL configuration and discovery", () => {
  it("leaves local mode untouched with no configuration and fails closed for incomplete configuration", async () => {
    expect(await remotePdalConfiguration({})).toBeUndefined();
    await expect(remotePdalConfiguration({ CADGROUND_CONVERTER_URL: config.url })).rejects.toThrow("requires");
  });

  it("requires HTTPS and a private CA, never allowing credential URLs", async () => {
    const test = await fixture();
    const ca = join(test.root, "ca.pem");
    await writeFile(ca, config.ca);
    const env = { CADGROUND_CONVERTER_URL: config.url, CADGROUND_CONVERTER_TOKEN: config.token, CADGROUND_CONVERTER_CA_FILE: ca };
    expect(await remotePdalConfiguration(env)).toEqual(config);
    await expect(remotePdalConfiguration({ ...env, CADGROUND_CONVERTER_URL: "http://converter.internal" })).rejects.toThrow("HTTPS");
    await expect(remotePdalConfiguration({ ...env, CADGROUND_CONVERTER_URL: "https://user:pass@converter.internal" })).rejects.toThrow("credentials");
  });

  it("discovers capabilities using verified TLS and the owner token", async () => {
    replies.push({ body: { version: "2.10.2", drivers: ["readers.las", "readers.copc", "writers.copc"] } });
    expect(await discoverRemotePdal(config)).toMatchObject({ version: "2.10.2", remote: config });
    expect(transport.request.mock.calls[0]?.[1]).toMatchObject({ ca: "private-ca", rejectUnauthorized: true, headers: { Authorization: "Bearer owner-signed-token" } });
  });

  it("propagates authentication and unavailable worker errors without discovering local PDAL", async () => {
    replies.push({ status: 401 });
    await expect(discoverRemotePdal(config)).rejects.toThrow("HTTP 401");
    replies.push({ status: 503 }, { status: 503 }, { status: 503 });
    await expect(discoverRemotePdal(config)).rejects.toThrow("HTTP 503");
  });

  it("configured remote discovery fails instead of falling back to an explicit local executable", async () => {
    const test = await fixture();
    const ca = join(test.root, "ca.pem");
    await writeFile(ca, config.ca);
    vi.stubEnv("CADGROUND_CONVERTER_URL", config.url);
    vi.stubEnv("CADGROUND_CONVERTER_TOKEN", config.token);
    vi.stubEnv("CADGROUND_CONVERTER_CA_FILE", ca);
    replies.push({ status: 401 });
    await expect(discoverPdal("/usr/local/bin/pdal")).rejects.toThrow("HTTP 401");
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it("pdalPath=null disables discovery even when remote configuration is incomplete", async () => {
    vi.stubEnv("CADGROUND_CONVERTER_URL", config.url);
    expect(await discoverPdal(null)).toBeUndefined();
    expect(transport.request).not.toHaveBeenCalled();
  });
});

describe("remote conversion integrity", () => {
  it("streams an intact source, verifies the artifact and atomically saves it", async () => {
    const test = await fixture();
    replies.push({ body: { id: test.id, status: "queued" } }, { body: test.ready }, { raw: test.bytes });
    expect(await convertWithRemotePdal(config, [test.input], test.output, true)).toEqual(test.conversion);
    expect(await readFile(test.output)).toEqual(test.bytes);
    expect(Buffer.concat(uploads[0]!)).toEqual(test.bytes);
    expect(transport.request.mock.calls[0]?.[1].headers).toMatchObject({
      "Content-Length": test.bytes.length, "X-Source-Sha256": sha256(test.bytes), "X-Source-Extension": "laz",
    });
    expect(transport.request.mock.calls[0]?.[1].headers["X-Idempotency-Key"]).toMatch(/^[a-f0-9-]{36}$/);
  });

  it("accepts PDAL ScanAngleRank for the legacy LAS ScanAngle field", async () => {
    const test = await fixture();
    const scanAngle = test.conversion.dimensions.find((entry) => entry.sourceName === "ScanAngle")!;
    scanAngle.sourceName = "ScanAngleRank";
    replies.push({ body: { id: test.id, status: "queued" } }, { body: test.ready }, { raw: test.bytes });
    expect(await convertWithRemotePdal(config, [test.input], test.output, true)).toEqual(test.conversion);
    expect(await readFile(test.output)).toEqual(test.bytes);
  });

  it("still rejects a missing source dimension after legacy alias normalization", async () => {
    const test = await fixture();
    test.conversion.dimensions = test.conversion.dimensions.filter((entry) => entry.sourceName !== "Classification");
    replies.push({ body: { id: test.id, status: "queued" } }, { body: test.ready });
    await expect(convertWithRemotePdal(config, [test.input], test.output, true)).rejects.toThrow("lost source dimensions");
    expect(transport.request).toHaveBeenCalledTimes(2);
  });

  it("reuses an idempotency key when retrying an interrupted upload", async () => {
    const test = await fixture();
    replies.push({ error: new Error("socket reset") }, { body: { id: test.id, status: "queued" } }, { body: test.ready }, { raw: test.bytes });
    await convertWithRemotePdal(config, [test.input], test.output, false);
    expect(transport.request.mock.calls[0]?.[1].headers["X-Idempotency-Key"])
      .toBe(transport.request.mock.calls[1]?.[1].headers["X-Idempotency-Key"]);
    expect(Buffer.concat(uploads[1]!)).toEqual(test.bytes);
  });

  it("rejects an artifact with a different hash and preserves an existing output", async () => {
    const test = await fixture();
    await writeFile(test.output, "existing output");
    const corrupt = Buffer.from(test.bytes);
    corrupt[20] = 1;
    replies.push({ body: { id: test.id, status: "queued" } }, { body: test.ready }, { raw: corrupt }, { raw: corrupt }, { raw: corrupt });
    await expect(convertWithRemotePdal(config, [test.input], test.output, true)).rejects.toThrow("SHA-256");
    expect(await readFile(test.output, "utf8")).toBe("existing output");
  });

  it("rejects misleading result counts before downloading", async () => {
    const test = await fixture();
    test.ready.result.conversion.pointCount = 1;
    replies.push({ body: { id: test.id, status: "queued" } }, { body: test.ready });
    await expect(convertWithRemotePdal(config, [test.input], test.output, true)).rejects.toThrow("point count");
    expect(transport.request).toHaveBeenCalledTimes(2);
  });

  it("checks the downloaded LAS header even if its hash matches the worker metadata", async () => {
    const test = await fixture();
    test.bytes.writeUInt32LE(1, 107);
    test.ready.result.artifact.sha256 = sha256(test.bytes);
    replies.push({ body: { id: test.id, status: "queued" } }, { body: test.ready }, { raw: test.bytes });
    await expect(convertWithRemotePdal(config, [test.input], test.output, true)).rejects.toThrow("Downloaded COPC header");
    await expect(readFile(test.output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cannot download a job denied for the current owner", async () => {
    const test = await fixture();
    replies.push({ body: { id: test.id, status: "queued" } }, { status: 403 });
    await expect(convertWithRemotePdal(config, [test.input], test.output, true)).rejects.toThrow("HTTP 403");
  });

  it("rejects multi-file merging explicitly rather than using local memory", async () => {
    await expect(convertWithRemotePdal(config, ["one.laz", "two.laz"], "/tmp/output", true)).rejects.toThrow("multi-file merging");
    expect(transport.request).not.toHaveBeenCalled();
  });
});
