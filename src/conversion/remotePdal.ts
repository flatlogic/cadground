import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { readFile, rename, stat, unlink } from "node:fs/promises";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import { extname } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { inspectLasHeader } from "./inspectSource";
import type { PdalBackend, PdalCopcResult } from "./pdal";

export interface RemotePdalConfiguration {
  url: string;
  token: string;
  ca: string;
}

const MAX_SOURCE_BYTES = 1024 ** 3;
const TOTAL_TIMEOUT_MS = 30 * 60 * 1000;
const requiredDrivers = ["readers.las", "readers.copc", "writers.copc"];
const vector = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const bounds = z.object({ min: vector, max: vector });
const dimension = z.object({
  sourceName: z.string().min(1),
  previewName: z.string().optional(),
  scalarType: z.string().optional(),
  byteSize: z.number().int().positive().optional(),
  preservedInPreview: z.literal(true),
  note: z.string().optional(),
});
const inspectionDimension = z.object({
  name: z.string().min(1), size: z.number().int().positive().optional(), type: z.string().optional(),
});
const conversionSchema = z.object({
  pointCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sourcePointCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  dimensions: z.array(dimension).min(3),
  transform: z.object({
    localized: z.boolean(), sourceOrigin: vector,
    sourceFromPreview: z.object({ scale: vector, translation: vector }),
  }),
  inspection: z.object({
    pointCount: z.number().int().positive(), bounds: bounds.optional(),
    dimensions: z.array(inspectionDimension).min(3),
    summary: z.record(z.string(), z.unknown()), schema: z.record(z.string(), z.unknown()),
  }),
});
const jobSchema = z.object({
  id: z.uuid(), status: z.enum(["queued", "running", "ready", "failed"]),
  error: z.string().optional(),
  result: z.object({
    conversion: conversionSchema,
    artifact: z.object({
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      byteLength: z.number().int().positive().max(8 * MAX_SOURCE_BYTES),
    }),
    pdalVersion: z.string().min(1),
  }).optional(),
});

export const remotePdalConfiguration = async (
  env: NodeJS.ProcessEnv = process.env,
): Promise<RemotePdalConfiguration | undefined> => {
  const values = [env.CADGROUND_CONVERTER_URL, env.CADGROUND_CONVERTER_TOKEN, env.CADGROUND_CONVERTER_CA_FILE];
  if (values.every((value) => !value)) {
    return undefined;
  }
  if (env.CADGROUND_FREE_ORGANIZATION_ID) {
    throw new Error("Server conversion is available on Pro. Free runtimes cannot use converter credentials.");
  }
  if (values.some((value) => !value)) {
    throw new Error("Remote converter requires CADGROUND_CONVERTER_URL, CADGROUND_CONVERTER_TOKEN and CADGROUND_CONVERTER_CA_FILE together.");
  }
  const url = new URL(values[0]!);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Remote converter URL must be an HTTPS origin without credentials or a path.");
  }
  if (/[\r\n]/.test(values[1]!)) {
    throw new Error("Remote converter token contains invalid characters.");
  }
  return { url: url.origin, token: values[1]!, ca: await readFile(values[2]!, "utf8") };
};

class ConverterHttpError extends Error {
  constructor(readonly status: number) {
    super(`Remote converter returned HTTP ${status}.`);
  }
}

const response = (
  config: RemotePdalConfiguration,
  path: string,
  deadline: number,
  input?: { path: string; byteLength: number; sha256: string; extension: string; key: string },
): Promise<IncomingMessage> => new Promise((resolveResponse, rejectResponse) => {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    rejectResponse(new Error("Remote conversion exceeded its 30-minute deadline."));
    return;
  }
  const req = request(new URL(path, config.url), {
    method: input ? "POST" : "GET", ca: config.ca, rejectUnauthorized: true,
    signal: AbortSignal.timeout(Math.min(remaining, 5 * 60 * 1000)),
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(input ? {
        "Content-Type": "application/octet-stream", "Content-Length": input.byteLength,
        "X-Source-Sha256": input.sha256, "X-Source-Extension": input.extension,
        "X-Idempotency-Key": input.key,
      } : {}),
    },
  }, (res) => {
    if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
      res.resume();
      req.destroy();
      rejectResponse(new ConverterHttpError(res.statusCode ?? 0));
      return;
    }
    resolveResponse(res);
  });
  req.once("error", rejectResponse);
  if (input) {
    const source = createReadStream(input.path);
    source.once("error", (error) => req.destroy(error));
    req.once("close", () => source.destroy());
    source.pipe(req);
  } else {
    req.end();
  }
});

const retry = async <T>(action: () => Promise<T>, deadline: number): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (attempt >= 2 || Date.now() + 1000 >= deadline ||
          (error instanceof ConverterHttpError && error.status < 500)) {
        throw error;
      }
      await delay(500 * (attempt + 1));
    }
  }
};

const jsonResponse = async (res: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of res) {
    length += chunk.length;
    if (length > 256 * 1024) {
      res.destroy();
      throw new Error("Remote converter JSON response is too large.");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
};

export const discoverRemotePdal = async (config: RemotePdalConfiguration): Promise<PdalBackend> => {
  const deadline = Date.now() + 15_000;
  const result = z.object({ version: z.string().min(1), drivers: z.array(z.string()) }).parse(
    await retry(async () => jsonResponse(await response(config, "/v1/capabilities", deadline)), deadline),
  );
  const missing = requiredDrivers.filter((name) => !result.drivers.includes(name));
  if (missing.length) {
    throw new Error(`Remote converter is missing required drivers: ${missing.join(", ")}.`);
  }
  return { path: "remote-pdal", version: result.version, drivers: result.drivers, remote: config };
};

const fileSha256 = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
};

export const convertWithRemotePdal = async (
  config: RemotePdalConfiguration,
  inputPaths: string[],
  outputPath: string,
  localize: boolean,
  onProgress?: (message: string) => void,
): Promise<PdalCopcResult> => {
  if (inputPaths.length !== 1) {
    throw new Error("Remote conversion currently requires one LAS/LAZ source per scene; multi-file merging is not supported.");
  }
  const inputPath = inputPaths[0]!;
  const extension = extname(inputPath).slice(1).toLowerCase();
  const sourceDetails = await stat(inputPath);
  if (!["las", "laz"].includes(extension) || sourceDetails.size <= 0 || sourceDetails.size > MAX_SOURCE_BYTES) {
    throw new Error("Remote conversion requires a LAS/LAZ file no larger than 1 GiB.");
  }
  const source = await inspectLasHeader(inputPath);
  if (!source.pointCount) {
    throw new Error("Remote conversion requires a nonempty LAS/LAZ source.");
  }
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  onProgress?.("Sending LAS/LAZ to the dedicated conversion server…");
  const input = {
    path: inputPath, byteLength: sourceDetails.size,
    sha256: await fileSha256(inputPath), extension, key: randomUUID(),
  };
  const submitted = z.object({ id: z.uuid(), status: z.enum(["queued", "running", "ready", "failed"]) }).parse(
    await retry(async () => jsonResponse(await response(config, `/v1/jobs?localize=${localize}`, deadline, input)), deadline),
  );
  onProgress?.("Building the full-point COPC hierarchy on the conversion server…");
  let ready: z.infer<typeof jobSchema>["result"];
  for (;;) {
    const job = jobSchema.parse(await retry(
      async () => jsonResponse(await response(config, `/v1/jobs/${submitted.id}`, deadline)), deadline,
    ));
    if (job.id !== submitted.id) {
      throw new Error("Remote converter returned a different job identifier.");
    }
    if (job.status === "failed") {
      throw new Error(`Remote conversion failed: ${job.error ?? "no diagnostic supplied"}`);
    }
    if (job.status === "ready") {
      if (!job.result) {
        throw new Error("Remote converter omitted the completed artifact.");
      }
      ready = job.result;
      break;
    }
    if (Date.now() + 2000 >= deadline) {
      throw new Error("Remote conversion exceeded its 30-minute deadline.");
    }
    await delay(2000);
  }
  const result = ready.conversion;
  if (result.pointCount !== source.pointCount || result.sourcePointCount !== source.pointCount ||
      result.inspection.pointCount !== source.pointCount) {
    throw new Error("Remote COPC point count does not match the original LAS/LAZ source.");
  }
  if (source.bounds && result.inspection.bounds) {
    const expected = [...source.bounds.min, ...source.bounds.max];
    const actual = [...result.inspection.bounds.min, ...result.inspection.bounds.max];
    if (expected.some((value, index) => Math.abs(value - actual[index]!) > Math.max(1, Math.abs(value)) * 1e-9)) {
      throw new Error("Remote COPC bounds do not match the original LAS/LAZ source.");
    }
  } else if (source.bounds) {
    throw new Error("Remote COPC metadata omitted the source bounds.");
  }
  // Legacy LAS calls this field ScanAngle; PDAL exposes its original rank name.
  const legacyPointFormat = typeof source.metadata.pointFormat === "number" && source.metadata.pointFormat <= 5;
  const dimensionName = (name: string) => {
    const lower = name.toLowerCase();
    return legacyPointFormat && lower === "scananglerank" ? "scanangle" : lower;
  };
  const dimensionNames = new Set(result.dimensions.map((entry) => dimensionName(entry.sourceName)));
  if (source.dimensions.some((entry) => !dimensionNames.has(dimensionName(entry.sourceName)))) {
    throw new Error("Remote COPC metadata lost source dimensions.");
  }
  onProgress?.("Downloading and verifying the full-point COPC artifact…");
  const partial = `${outputPath}.${randomUUID()}.partial`;
  try {
    await retry(async () => {
      const res = await response(config, `/v1/jobs/${submitted.id}/artifact`, deadline);
      const hash = createHash("sha256");
      let byteLength = 0;
      const verifier = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        byteLength += chunk.length;
        if (byteLength > ready.artifact.byteLength) {
          callback(new Error("Remote COPC artifact exceeded its declared size."));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      } });
      await pipeline(res, verifier, createWriteStream(partial, { mode: 0o600 }));
      if (byteLength !== ready.artifact.byteLength || hash.digest("hex") !== ready.artifact.sha256) {
        throw new Error("Remote COPC artifact failed its size or SHA-256 verification.");
      }
    }, deadline);
    const artifact = await inspectLasHeader(partial);
    if (artifact.pointCount !== source.pointCount) {
      throw new Error("Downloaded COPC header does not match the original source point count.");
    }
    await rename(partial, outputPath);
  } finally {
    await unlink(partial).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
  }
  return result;
};
