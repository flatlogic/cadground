import { createHash, randomUUID } from "node:crypto";
import { runtimeUploadPolicy, UploadPolicyError } from "../uploadPolicy";
import { createReadStream, createWriteStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, extname, parse, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import type {
  DemoProgressivePointCloudSource,
  DemoSceneDefinition,
} from "../demoScenes";
import {
  convertLasFilesToCopc,
  convertLasToCopc,
  discoverPdal,
  type PdalBackend,
} from "./pdal";
import type {
  PointCloudConversionManifest,
  PointCloudConversionResult,
  PointCloudPreviewArtifact,
  PreviewCoordinateTransform,
} from "./types";

const REQUIRED_COPC_DRIVERS = [
  "readers.las",
  "readers.copc",
  "writers.copc",
] as const;

interface SourceSignature {
  path: string;
  byteLength: number;
  modifiedAtMs: number;
}

const sha256File = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  await pipeline(
    createReadStream(path),
    async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk);
      }
    },
  );
  return hash.digest("hex");
};

const requireCopcBackend = async (): Promise<PdalBackend> => {
  if (!runtimeUploadPolicy(process.env).remoteConversion) {
    throw new UploadPolicyError("LAS/LAZ server conversion is available on Pro.");
  }
  const backend = await discoverPdal();
  if (!backend) {
    throw new Error(
      "PDAL is required to build the full-detail COPC scene asset.",
    );
  }
  const missing = REQUIRED_COPC_DRIVERS.filter(
    (driver) => !backend.drivers.includes(driver),
  );
  if (missing.length > 0) {
    throw new Error(
      `PDAL is missing required COPC drivers: ${missing.join(", ")}.`,
    );
  }
  return backend;
};

const previewRecord = async (
  outputDirectory: string,
  path: string,
  name: string,
  pointCount: number,
  dimensions: PointCloudPreviewArtifact["dimensions"],
  coordinateTransform: PreviewCoordinateTransform,
): Promise<PointCloudPreviewArtifact> => {
  const [details, sha256] = await Promise.all([
    stat(path),
    sha256File(path),
  ]);
  return {
    path: relative(outputDirectory, path).split(sep).join("/"),
    name,
    format: "COPC",
    byteLength: details.size,
    sha256,
    pointCount,
    sourcePointCount: pointCount,
    sampled: false,
    sampleStep: 1,
    dimensions,
    coordinateTransform,
  };
};

const transformWithOrigin = (
  transform: PreviewCoordinateTransform,
  sourceOrigin: [number, number, number],
): PreviewCoordinateTransform => ({
  ...transform,
  localized: true,
  sourceOrigin: [...sourceOrigin],
  sourceFromPreview: {
    scale: [1, 1, 1],
    translation: [...sourceOrigin],
  },
});

const safeContainedPath = (root: string, path: string): string => {
  const resolvedRoot = resolve(root);
  const resolvedPath = resolve(root, path);
  if (
    resolvedPath !== resolvedRoot &&
    !resolvedPath.startsWith(`${resolvedRoot}${sep}`)
  ) {
    throw new Error(`${path} is outside ${resolvedRoot}.`);
  }
  return resolvedPath;
};

const runCommand = async (
  command: string,
  args: string[],
  stdoutPath?: string,
): Promise<void> => {
  const child = spawn(command, args, {
    windowsHide: true,
    stdio: ["ignore", stdoutPath ? "pipe" : "ignore", "pipe"],
  });
  const stderr: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  const output = stdoutPath
    ? pipeline(child.stdout!, createWriteStream(stdoutPath, { flags: "wx" }))
    : Promise.resolve();
  const exited = new Promise<void>((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code) => {
      if (code === 0) {
        resolveExit();
        return;
      }
      rejectExit(
        new Error(
          Buffer.concat(stderr).toString("utf8").trim() ||
            `${command} exited with code ${code ?? "unknown"}.`,
        ),
      );
    });
  });
  await Promise.all([output, exited]);
};

const sourcePathFor = (
  projectRoot: string,
  source: DemoProgressivePointCloudSource,
): string =>
  safeContainedPath(
    projectRoot,
    source.kind === "las" ? source.path : source.archivePath,
  );

const sourceSignature = async (
  projectRoot: string,
  source: DemoProgressivePointCloudSource,
): Promise<SourceSignature> => {
  const path = sourcePathFor(projectRoot, source);
  const details = await stat(path);
  if (!details.isFile()) {
    throw new Error(`${path} is not a source file.`);
  }
  return {
    path: relative(projectRoot, path).split(sep).join("/"),
    byteLength: details.size,
    modifiedAtMs: details.mtimeMs,
  };
};

const cachedBuiltinResult = async (
  outputDirectory: string,
  scene: DemoSceneDefinition,
  signature: SourceSignature,
): Promise<PointCloudConversionResult | undefined> => {
  const manifestPath = resolve(outputDirectory, "manifest.json");
  let manifest: PointCloudConversionManifest;
  try {
    manifest = JSON.parse(
      await readFile(manifestPath, "utf8"),
    ) as PointCloudConversionManifest;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return undefined;
    }
    throw new Error(`Could not read ${manifestPath}.`, { cause: error });
  }
  const cachedSignature = manifest.inspection.metadata
    .builtinSourceSignature as SourceSignature | undefined;
  const preview = manifest.preview;
  if (
    manifest.schemaVersion !== 1 ||
    manifest.status !== "ready" ||
    preview?.format !== "COPC" ||
    preview.pointCount !== scene.progressivePointCloud?.sourcePointCount ||
    JSON.stringify(cachedSignature) !== JSON.stringify(signature)
  ) {
    return undefined;
  }
  const previewPath = safeContainedPath(outputDirectory, preview.path);
  const details = await stat(previewPath);
  if (!details.isFile() || details.size !== preview.byteLength) {
    throw new Error(`Cached COPC asset ${previewPath} is incomplete.`);
  }
  return {
    outputDirectory,
    manifestPath,
    manifest,
    previewPath,
    previewName: preview.name,
  };
};

const extractNestedZpcTiles = async (
  projectRoot: string,
  source: Extract<DemoProgressivePointCloudSource, { kind: "nested-zpc" }>,
  workingDirectory: string,
): Promise<string[]> => {
  const archivePath = safeContainedPath(projectRoot, source.archivePath);
  const zpcPath = resolve(workingDirectory, "source.zpc");
  const tileDirectory = resolve(workingDirectory, "tiles");
  await mkdir(tileDirectory);
  await runCommand(
    "unzip",
    ["-p", archivePath, source.zpcEntry],
    zpcPath,
  );
  await runCommand(
    "unzip",
    ["-j", zpcPath, "*.la[sz]", "-d", tileDirectory],
  );
  const entries = await readdir(tileDirectory, { withFileTypes: true });
  const tiles = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        [".las", ".laz"].includes(extname(entry.name).toLowerCase()),
    )
    .map((entry) => resolve(tileDirectory, entry.name))
    .sort();
  if (tiles.length !== source.tileCount) {
    throw new Error(
      `${source.zpcEntry} contains ${tiles.length} LAS/LAZ tiles; expected ${source.tileCount}.`,
    );
  }
  return tiles;
};

const builtinConversions = new Map<
  string,
  Promise<PointCloudConversionResult>
>();

export const ensureBuiltinCopc = async (
  projectRoot: string,
  conversionRoot: string,
  scene: DemoSceneDefinition,
  onProgress?: (message: string) => void,
): Promise<PointCloudConversionResult> => {
  const source = scene.progressivePointCloud;
  if (!source) {
    throw new Error(`${scene.title} has no progressive source point cloud.`);
  }
  if (scene.conversionManifestUrl) {
    const manifestPath = safeContainedPath(projectRoot, scene.conversionManifestUrl.slice(1));
    const manifest: PointCloudConversionManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const outputDirectory = resolve(manifestPath, "..");
    const preview = manifest.preview;
    if (manifest.schemaVersion !== 1 || manifest.status !== "ready" ||
        preview?.format !== "COPC" || preview.sampled || preview.pointCount !== source.sourcePointCount) {
      throw new Error(`The prepared point cloud for ${scene.title} is invalid.`);
    }
    const previewPath = safeContainedPath(outputDirectory, preview.path);
    const details = await stat(previewPath);
    if (!details.isFile() || details.size !== preview.byteLength) {
      throw new Error(`The prepared point cloud for ${scene.title} is incomplete.`);
    }
    return { outputDirectory, manifestPath, manifest, previewPath, previewName: preview.name };
  }
  const outputDirectory = safeContainedPath(conversionRoot, scene.id);
  const key = `${outputDirectory}:${scene.id}`;
  const running = builtinConversions.get(key);
  if (running) {
    return running;
  }
  const conversion = (async (): Promise<PointCloudConversionResult> => {
    await mkdir(outputDirectory, { recursive: true });
    const signature = await sourceSignature(projectRoot, source);
    const cached = await cachedBuiltinResult(
      outputDirectory,
      scene,
      signature,
    );
    if (cached) {
      return cached;
    }
    const backend = await requireCopcBackend();
    const signatureDigest = createHash("sha256")
      .update(JSON.stringify(signature))
      .digest("hex")
      .slice(0, 12);
    const previewName = `${scene.id}.copc.laz`;
    const previewPath = resolve(
      outputDirectory,
      `${scene.id}-${signatureDigest}.copc.laz`,
    );
    const temporaryPreviewPath = resolve(
      outputDirectory,
      `.${scene.id}-${randomUUID()}.copc.laz`,
    );
    let workingDirectory: string | undefined;
    try {
      const inputPaths =
        source.kind === "las"
          ? [safeContainedPath(projectRoot, source.path)]
          : await (async () => {
              workingDirectory = await mkdtemp(
                resolve(outputDirectory, ".extract-"),
              );
              onProgress?.("Extracting the authoritative LAZ tiles…");
              return extractNestedZpcTiles(
                projectRoot,
                source,
                workingDirectory,
              );
            })();
      const converted = await convertLasFilesToCopc(
        backend,
        inputPaths,
        temporaryPreviewPath,
        true,
        onProgress,
      );
      if (converted.pointCount !== source.sourcePointCount) {
        throw new Error(
          `${scene.title} produced ${converted.pointCount.toLocaleString()} points; expected ${source.sourcePointCount.toLocaleString()}.`,
        );
      }
      await rename(temporaryPreviewPath, previewPath);
      const transform = transformWithOrigin(
        converted.transform,
        source.sourceOrigin,
      );
      const primaryPath = sourcePathFor(projectRoot, source);
      const sourceSha256 = await sha256File(primaryPath);
      const manifest: PointCloudConversionManifest = {
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        status: "ready",
        source: {
          name: basename(primaryPath),
          format: source.kind === "las" ? "LAZ" : "ARCHIVE",
          byteLength: signature.byteLength,
          sha256: sourceSha256,
          files: [
            {
              path: signature.path,
              byteLength: signature.byteLength,
              sha256: sourceSha256,
              role: "primary",
            },
          ],
          authoritative: true,
        },
        backend: {
          name: "pdal",
          version: backend.version,
          notes: [
            "PDAL converted every authoritative LAS/LAZ source point into one verified COPC hierarchy.",
          ],
        },
        inspection: {
          pointCount: converted.sourcePointCount,
          dimensions: converted.dimensions,
          bounds: converted.inspection.bounds,
          metadata: {
            builtinSceneId: scene.id,
            builtinSourceSignature: signature,
            sourceTileCount: inputPaths.length,
            pdalSummary: converted.inspection.summary,
            pdalSchema: converted.inspection.schema,
          },
        },
        preview: await previewRecord(
          outputDirectory,
          previewPath,
          previewName,
          converted.pointCount,
          converted.dimensions,
          transform,
        ),
        extractedArtifacts: [],
        preservation: {
          sourceBytesCopiedVerbatim: true,
          sourceIsAuthoritative: true,
          previewIsDerived: true,
        },
        warnings: [],
        losses: [],
      };
      const manifestPath = resolve(outputDirectory, "manifest.json");
      await writeFile(
        manifestPath,
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
      );
      return {
        outputDirectory,
        manifestPath,
        manifest,
        previewPath,
        previewName,
      };
    } finally {
      try {
        await unlink(temporaryPreviewPath);
      } catch (error) {
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
        ) {
          throw error;
        }
      }
      if (workingDirectory) {
        await rm(workingDirectory, { recursive: true, force: false });
      }
    }
  })();
  builtinConversions.set(key, conversion);
  try {
    return await conversion;
  } finally {
    if (builtinConversions.get(key) === conversion) {
      builtinConversions.delete(key);
    }
  }
};

export const upgradeLasConversionToCopc = async (
  result: PointCloudConversionResult,
  onProgress?: (message: string) => void,
): Promise<PointCloudConversionResult> => {
  const manifest = structuredClone(result.manifest);
  if (manifest.preview?.format === "COPC") {
    return result;
  }
  if (manifest.source.format !== "LAS" && manifest.source.format !== "LAZ") {
    throw new Error(
      `${manifest.source.name} is ${manifest.source.format}, not LAS/LAZ.`,
    );
  }
  const primary = manifest.source.files.find(({ role }) => role === "primary");
  if (!primary) {
    throw new Error(`${manifest.source.name} has no preserved primary source.`);
  }
  const inputPath = safeContainedPath(result.outputDirectory, primary.path);
  const backend = await requireCopcBackend();
  const previewName = `${parse(manifest.source.name).name}.copc.laz`;
  const previewPath = resolve(
    result.outputDirectory,
    `${parse(manifest.source.name).name}-${manifest.source.sha256.slice(0, 12)}.copc.laz`,
  );
  const temporaryPreviewPath = resolve(
    result.outputDirectory,
    `.${randomUUID()}.copc.laz`,
  );
  try {
    const converted = await convertLasToCopc(
      backend,
      inputPath,
      temporaryPreviewPath,
      true,
      onProgress,
    );
    const expectedPointCount =
      manifest.preview?.sourcePointCount ?? manifest.inspection.pointCount;
    if (
      expectedPointCount !== undefined &&
      converted.pointCount !== expectedPointCount
    ) {
      throw new Error(
        `COPC contains ${converted.pointCount.toLocaleString()} points; the preserved source manifest records ${expectedPointCount.toLocaleString()}.`,
      );
    }
    await rename(temporaryPreviewPath, previewPath);
    const previousOrigin = manifest.preview?.coordinateTransform?.sourceOrigin;
    const transform = previousOrigin
      ? transformWithOrigin(converted.transform, previousOrigin)
      : converted.transform;
    manifest.status = "ready";
    manifest.backend = {
      name: "pdal",
      version: backend.version,
      notes: [
        "PDAL converted the preserved source into a full-point COPC hierarchy without decimation.",
      ],
    };
    manifest.inspection = {
      pointCount: converted.sourcePointCount,
      dimensions: converted.dimensions,
      bounds: converted.inspection.bounds,
      metadata: {
        ...manifest.inspection.metadata,
        pdalSummary: converted.inspection.summary,
        pdalSchema: converted.inspection.schema,
        upgradedFromPreview: manifest.preview?.name,
      },
    };
    manifest.preview = await previewRecord(
      result.outputDirectory,
      previewPath,
      previewName,
      converted.pointCount,
      converted.dimensions,
      transform,
    );
    manifest.preservation.previewIsDerived = true;
    manifest.warnings = [];
    manifest.losses = [];
    await writeFile(
      result.manifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    return {
      ...result,
      manifest,
      previewPath,
      previewName,
    };
  } finally {
    try {
      await unlink(temporaryPreviewPath);
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
      ) {
        throw error;
      }
    }
  }
};
