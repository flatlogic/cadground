import { createHash } from "node:crypto";
import { runtimeUploadPolicy, uploadRejection, UploadPolicyError } from "../uploadPolicy";
import { createReadStream } from "node:fs";
import { constants } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { convertE57 } from "./e57";
import {
  inspectLasHeader,
  inspectGlb,
  inspectPcd,
  inspectPly,
  sourceFormatForPath,
} from "./inspectSource";
import {
  convertLasToCopc,
  discoverPdal,
  type PdalBackend,
} from "./pdal";
import type {
  ConversionCapabilities,
  ConversionDimension,
  ConvertPointCloudOptions,
  PointCloudConversionManifest,
  PointCloudConversionResult,
  PointCloudPreviewArtifact,
  PreservedSourceFile,
} from "./types";

const DEFAULT_MAX_PREVIEW_POINTS = 1_000_000;
const REQUIRED_LAS_PDAL_DRIVERS = [
  "readers.las",
  "readers.copc",
  "writers.copc",
] as const;

interface SourceCandidate {
  absolutePath: string;
  relativePath: string;
  role: PreservedSourceFile["role"];
}

interface PreservedBundle {
  primaryPath: string;
  primary: PreservedSourceFile;
  files: PreservedSourceFile[];
}

export class PointCloudConversionError extends Error {
  readonly result: PointCloudConversionResult;

  constructor(message: string, result: PointCloudConversionResult) {
    super(message);
    this.name = "PointCloudConversionError";
    this.result = result;
  }
}

const portableRelativePath = (value: string): string =>
  value.split(sep).join("/");

export const sha256File = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("end", resolveHash);
    stream.once("error", rejectHash);
  });
  return hash.digest("hex");
};

const filesRecursively = async (
  root: string,
  relativeRoot: string,
): Promise<SourceCandidate[]> => {
  const entries = await readdir(root, { withFileTypes: true });
  const files: SourceCandidate[] = [];
  for (const entry of entries) {
    const absolutePath = join(root, entry.name);
    const relativePath = join(relativeRoot, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await filesRecursively(absolutePath, relativePath)));
    } else if (entry.isFile()) {
      files.push({
        absolutePath,
        relativePath,
        role: "project-sidecar",
      });
    }
  }
  return files;
};

const sourceCandidates = async (
  inputPath: string,
): Promise<{
  files: SourceCandidate[];
  warnings: string[];
}> => {
  const primary: SourceCandidate = {
    absolutePath: inputPath,
    relativePath: basename(inputPath),
    role: "primary",
  };
  if (extname(inputPath).toLowerCase() !== ".rwp") {
    return { files: [primary], warnings: [] };
  }

  const projectDirectory = join(
    dirname(inputPath),
    `${parse(inputPath).name}.rwi`,
  );
  try {
    const details = await stat(projectDirectory);
    if (!details.isDirectory()) {
      throw new Error("not a directory");
    }
    return {
      files: [
        primary,
        ...(await filesRecursively(
          projectDirectory,
          basename(projectDirectory),
        )),
      ],
      warnings: [],
    };
  } catch {
    return {
      files: [primary],
      warnings: [
        `The sibling ${basename(projectDirectory)} directory was not found; this is not a complete RealWorks project bundle.`,
      ],
    };
  }
};

const cloneFile = async (source: string, destination: string): Promise<void> => {
  await mkdir(dirname(destination), { recursive: true });
  try {
    await copyFile(source, destination, constants.COPYFILE_FICLONE);
  } catch {
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
};

const moveFile = async (source: string, destination: string): Promise<void> => {
  await mkdir(dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") {
      throw error;
    }
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    await unlink(source);
  }
};

const preserveSource = async (
  inputPath: string,
  outputDirectory: string,
  strategy: "copy" | "move" | "link",
): Promise<{
  bundle: PreservedBundle;
  warnings: string[];
}> => {
  const candidates = await sourceCandidates(inputPath);
  const sourceRoot = join(outputDirectory, "source");
  await mkdir(sourceRoot);
  if (strategy === "move" && candidates.files.length > 1) {
    throw new Error(
      "Moving a multi-file RealWorks project is not supported; use sourceStrategy=copy.",
    );
  }

  const preserved: PreservedSourceFile[] = [];
  let primaryPath = "";
  for (const candidate of candidates.files) {
    const destination = join(sourceRoot, candidate.relativePath);
    if (strategy === "move") {
      await moveFile(candidate.absolutePath, destination);
    } else if (strategy === "link") {
      // Free uploads and their conversion sources share a quota. Each path
      // must survive removal or replacement of the other.
      await link(candidate.absolutePath, destination);
    } else {
      await cloneFile(candidate.absolutePath, destination);
    }
    const [details, sha256] = await Promise.all([
      stat(destination),
      sha256File(destination),
    ]);
    const record: PreservedSourceFile = {
      path: portableRelativePath(relative(outputDirectory, destination)),
      byteLength: details.size,
      sha256,
      role: candidate.role,
    };
    preserved.push(record);
    if (candidate.role === "primary") {
      primaryPath = destination;
    }
  }
  const primary = preserved.find((file) => file.role === "primary");
  if (!primary || !primaryPath) {
    throw new Error("The primary source file was not preserved.");
  }
  return {
    bundle: {
      primaryPath,
      primary,
      files: preserved,
    },
    warnings: candidates.warnings,
  };
};

const previewRecord = async (
  outputDirectory: string,
  path: string,
  name: string,
  format: PointCloudPreviewArtifact["format"],
  pointCount: number,
  sourcePointCount: number | undefined,
  sampleStep: number,
  dimensions: ConversionDimension[],
  coordinateTransform?: PointCloudPreviewArtifact["coordinateTransform"],
): Promise<PointCloudPreviewArtifact> => {
  const [details, sha256] = await Promise.all([
    stat(path),
    sha256File(path),
  ]);
  return {
    path: portableRelativePath(relative(outputDirectory, path)),
    name,
    format,
    byteLength: details.size,
    sha256,
    pointCount,
    sourcePointCount,
    sampled: sampleStep > 1,
    sampleStep,
    dimensions,
    coordinateTransform,
  };
};

const baseManifest = (
  sourceName: string,
  bundle: PreservedBundle,
): PointCloudConversionManifest => ({
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  status: "preserved-only",
  source: {
    name: sourceName,
    format: sourceFormatForPath(sourceName),
    byteLength: bundle.primary.byteLength,
    sha256: bundle.primary.sha256,
    files: bundle.files,
    authoritative: true,
  },
  backend: {
    name: "preservation-only",
  },
  inspection: {
    dimensions: [],
    metadata: {},
  },
  extractedArtifacts: [],
  preservation: {
    sourceBytesCopiedVerbatim: true,
    sourceIsAuthoritative: true,
    previewIsDerived: false,
  },
  warnings: [],
  losses: [],
});

const writeManifest = async (
  path: string,
  manifest: PointCloudConversionManifest,
): Promise<void> => {
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
};

const normalizedMaxPreviewPoints = (value?: number): number => {
  if (value === undefined) {
    return DEFAULT_MAX_PREVIEW_POINTS;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      "maxPreviewPoints must be a positive integer.",
    );
  }
  return value;
};

const dimensionsFromPdal = (
  dimensions: Array<{
    name: string;
    type?: string;
    size?: number;
  }>,
  preview: ConversionDimension[],
): ConversionDimension[] =>
  dimensions.map((dimension) => {
    const mappings = preview.filter(
      (entry) =>
        entry.sourceName.toLowerCase() === dimension.name.toLowerCase(),
    );
    return {
      sourceName: dimension.name,
      previewName: mappings
        .map((mapping) => mapping.previewName)
        .filter(Boolean)
        .join(", ") || undefined,
      scalarType: dimension.type,
      byteSize: dimension.size,
      preservedInPreview:
        mappings.length > 0 &&
        mappings.every((mapping) => mapping.preservedInPreview),
      note: mappings
        .map((mapping) => mapping.note)
        .filter(Boolean)
        .join(" ") || undefined,
    };
  });

const convertedPreviewName = (sourceName: string): string =>
  `${parse(sourceName).name}.preview.ply`;

const convertedCopcName = (sourceName: string): string =>
  `${parse(sourceName).name}.copc.laz`;

const missingLasPdalDrivers = (
  backend: PdalBackend | undefined,
): string[] =>
  backend
    ? REQUIRED_LAS_PDAL_DRIVERS.filter(
        (driver) => !backend.drivers.includes(driver),
      )
    : [...REQUIRED_LAS_PDAL_DRIVERS];

export const convertPointCloud = async (
  options: ConvertPointCloudOptions,
): Promise<PointCloudConversionResult> => {
  const inputPath = resolve(options.inputPath);
  const rejection = uploadRejection(runtimeUploadPolicy(process.env), basename(inputPath), "scene");
  if (rejection) {
    throw new UploadPolicyError(rejection);
  }
  const outputDirectory = resolve(options.outputDirectory);
  const inputDetails = await stat(inputPath);
  if (!inputDetails.isFile()) {
    throw new Error("The conversion input must be a file.");
  }
  const format = sourceFormatForPath(inputPath);
  if (format === "UNKNOWN") {
    throw new Error(`Unsupported point-cloud extension: ${extname(inputPath)}`);
  }
  const maxPreviewPoints = normalizedMaxPreviewPoints(
    options.maxPreviewPoints,
  );
  const localizePreview = options.localizePreview ?? true;
  const sourceStrategy = options.sourceStrategy ?? "copy";

  await mkdir(dirname(outputDirectory), { recursive: true });
  await mkdir(outputDirectory);
  options.onProgress?.("Preserving the authoritative source bytes…");
  const { bundle, warnings: sourceWarnings } = await preserveSource(
    inputPath,
    outputDirectory,
    sourceStrategy,
  );
  const manifest = baseManifest(basename(inputPath), bundle);
  manifest.warnings.push(...sourceWarnings);
  const manifestPath = join(outputDirectory, "manifest.json");
  let previewPath: string | undefined;
  let previewName: string | undefined;

  try {
    if (format === "PCD" || format === "PLY" || format === "GLB") {
      options.onProgress?.(`Inspecting the ${format} header…`);
      const inspection =
        format === "PCD"
          ? await inspectPcd(bundle.primaryPath)
          : format === "PLY"
            ? await inspectPly(bundle.primaryPath)
            : await inspectGlb(bundle.primaryPath);
      const externalResourceUris = inspection.metadata.externalResourceUris;
      if (
        format === "GLB" &&
        Array.isArray(externalResourceUris) &&
        externalResourceUris.length > 0
      ) {
        throw new Error(
          "This GLB references external files. Export a self-contained GLB with embedded textures and buffers.",
        );
      }
      previewPath = bundle.primaryPath;
      previewName = basename(bundle.primaryPath);
      manifest.status = "ready";
      manifest.backend = {
        name: "passthrough",
        notes: [
          "The display artifact is the byte-for-byte authoritative source file.",
        ],
      };
      manifest.inspection = inspection;
      manifest.preview = await previewRecord(
        outputDirectory,
        previewPath,
        previewName,
        format,
        inspection.pointCount ?? 0,
        inspection.pointCount,
        1,
        inspection.dimensions,
      );
    } else if (format === "E57") {
      previewName = convertedPreviewName(manifest.source.name);
      previewPath = join(outputDirectory, previewName);
      const e57 = await convertE57(
        bundle.primaryPath,
        previewPath,
        join(outputDirectory, "extracted", "images"),
        maxPreviewPoints,
        localizePreview,
        options.onProgress,
      );
      if (e57.pointCount <= 0) {
        throw new Error("No valid E57 points were available for the preview.");
      }
      manifest.status = "ready";
      manifest.backend = {
        name: "e57-js",
        notes: [
          "E57 scan poses are retained in the manifest and applied only to display coordinates.",
        ],
      };
      manifest.inspection = {
        pointCount: e57.sourcePointCount,
        scanCount: e57.scanCount,
        imageCount: e57.imageCount,
        dimensions: e57.dimensions,
        bounds: e57.bounds,
        metadata: e57.metadata,
      };
      manifest.preview = await previewRecord(
        outputDirectory,
        previewPath,
        previewName,
        "PLY",
        e57.pointCount,
        e57.sourcePointCount,
        e57.sampleStep,
        e57.dimensions,
        e57.transform,
      );
      for (const artifact of e57.extractedArtifacts) {
        const [details, sha256] = await Promise.all([
          stat(artifact.path),
          sha256File(artifact.path),
        ]);
        manifest.extractedArtifacts.push({
          path: portableRelativePath(
            relative(outputDirectory, artifact.path),
          ),
          kind: artifact.kind,
          byteLength: details.size,
          sha256,
          metadata: artifact.metadata,
        });
      }
      manifest.warnings.push(...e57.warnings);
      manifest.losses.push(...e57.losses);
      if (e57.sampleStep > 1) {
        manifest.losses.push(
          `The display PLY contains every ${e57.sampleStep.toLocaleString()}th point; all points remain in the authoritative E57 source.`,
        );
      }
      manifest.losses.push(
        "The PLY preview cannot encode the complete E57 container hierarchy; scan and image metadata remain in the manifest and source.",
      );
    } else if (format === "LAS" || format === "LAZ") {
      const basic = await inspectLasHeader(bundle.primaryPath);
      const backend = await discoverPdal(options.pdalPath);
      const missingDrivers = missingLasPdalDrivers(backend);
      if (!backend || missingDrivers.length > 0) {
        manifest.inspection = basic;
        manifest.backend = {
          name: "preservation-only",
          notes: [
            `Install PDAL with ${missingDrivers.join(", ")} to generate a display preview.`,
          ],
        };
        manifest.warnings.push(
          "The LAS/LAZ source was preserved, but the required PDAL preview drivers are unavailable.",
        );
      } else {
        previewName = convertedCopcName(manifest.source.name);
        previewPath = join(outputDirectory, previewName);
        const preview = await convertLasToCopc(
          backend,
          bundle.primaryPath,
          previewPath,
          localizePreview,
          options.onProgress,
        );
        if (preview.pointCount <= 0) {
          throw new Error("No LAS/LAZ points were written to COPC.");
        }
        manifest.status = "ready";
        manifest.backend = {
          name: "pdal",
          version: backend.version,
          notes: [
            "PDAL converted the preserved source into a full-point COPC hierarchy without decimation.",
          ],
        };
        manifest.inspection = {
          pointCount: preview.sourcePointCount,
          dimensions: dimensionsFromPdal(
            preview.inspection.dimensions,
            preview.dimensions,
          ),
          bounds: preview.inspection.bounds ?? basic.bounds,
          metadata: {
            lasHeader: basic.metadata,
            pdalSummary: preview.inspection.summary,
            pdalSchema: preview.inspection.schema,
          },
        };
        manifest.preview = await previewRecord(
          outputDirectory,
          previewPath,
          previewName,
          "COPC",
          preview.pointCount,
          preview.sourcePointCount,
          1,
          preview.dimensions,
          preview.transform,
        );
      }
    } else if (format === "REALWORKS") {
      manifest.backend = {
        name: "preservation-only",
        notes: [
          "Trimble RealWorks is proprietary and has no supported headless converter in this project.",
        ],
      };
      manifest.inspection.metadata = {
        projectFiles: bundle.files.map((file) => file.path),
      };
      manifest.warnings.push(
        "The RealWorks project was preserved but cannot be previewed. Export it from RealWorks as E57, LAS/LAZ, PCD, or PLY and convert that export.",
      );
    } else if (format === "ARCHIVE") {
      manifest.backend = {
        name: "preservation-only",
        notes: [
          "Archives are retained intact and are not unpacked automatically.",
        ],
      };
      manifest.warnings.push(
        "The archive was preserved but has no display preview. Convert an E57, LAS/LAZ, PCD, or PLY file exported from it.",
      );
    }

    manifest.preservation.previewIsDerived = manifest.preview
      ? manifest.preview.sha256 !== manifest.source.sha256
      : false;
    await writeManifest(manifestPath, manifest);
    return {
      outputDirectory,
      manifestPath,
      manifest,
      previewPath,
      previewName,
    };
  } catch (error) {
    manifest.status = "failed";
    manifest.warnings.push(
      error instanceof Error ? error.message : "Point-cloud conversion failed.",
    );
    if (previewPath && !manifest.preview) {
      if (previewPath !== bundle.primaryPath) {
        await unlink(previewPath).catch(() => undefined);
      }
      previewPath = undefined;
      previewName = undefined;
    }
    await writeManifest(manifestPath, manifest);
    throw new PointCloudConversionError(
      manifest.warnings.at(-1) ?? "Point-cloud conversion failed.",
      {
        outputDirectory,
        manifestPath,
        manifest,
        previewPath,
        previewName,
      },
    );
  }
};

export const getConversionCapabilities = async (
  pdalPath?: string | null,
): Promise<ConversionCapabilities> => {
  const policy = runtimeUploadPolicy(process.env);
  const pdal = await discoverPdal(policy.remoteConversion ? pdalPath : null);
  const missingDrivers = missingLasPdalDrivers(pdal);
  const hasLas = Boolean(pdal) && missingDrivers.length === 0;
  const capabilities: ConversionCapabilities = {
    formats: {
      PCD: {
        preview: true,
        preservation: true,
        backend: "byte-for-byte passthrough",
      },
      PLY: {
        preview: true,
        preservation: true,
        backend: "byte-for-byte passthrough",
      },
      GLB: {
        preview: true,
        preservation: true,
        backend: "byte-for-byte textured-mesh passthrough",
      },
      E57: {
        preview: true,
        preservation: true,
        backend: "e57-js",
      },
      LAS: {
        preview: hasLas,
        preservation: true,
        backend: hasLas ? "PDAL" : "preservation-only",
        reason: hasLas
          ? undefined
          : `Required PDAL drivers are unavailable: ${missingDrivers.join(", ")}.`,
      },
      LAZ: {
        preview: hasLas,
        preservation: true,
        backend: hasLas ? "PDAL" : "preservation-only",
        reason: hasLas
          ? undefined
          : `Required PDAL drivers are unavailable: ${missingDrivers.join(", ")}.`,
      },
      REALWORKS: {
        preview: false,
        preservation: true,
        backend: "preservation-only",
        reason: "A RealWorks export is required.",
      },
      ARCHIVE: {
        preview: false,
        preservation: true,
        backend: "preservation-only",
        reason: "Archives are not unpacked automatically.",
      },
      UNKNOWN: {
        preview: false,
        preservation: false,
        backend: "unsupported",
        reason: "The file extension is unsupported.",
      },
    },
    pdal: pdal
      ? {
          path: pdal.path,
          version: pdal.version,
          drivers: pdal.drivers,
        }
      : undefined,
    e57: {
      available: true,
      backend: "e57-js",
    },
  };
  if (!policy.remoteConversion) {
    for (const format of ["LAS", "LAZ", "REALWORKS", "ARCHIVE"] as const) {
      capabilities.formats[format] = {
        preview: false,
        preservation: false,
        backend: "pro-required",
        reason: "This format requires Pro. Free supports PCD, PLY, GLB and E57 scenes.",
      };
    }
  }
  return capabilities;
};
