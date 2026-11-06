import { spawn } from "node:child_process";
import { runtimeUploadPolicy } from "../uploadPolicy";
import { convertWithRemotePdal, discoverRemotePdal, remotePdalConfiguration, type RemotePdalConfiguration } from "./remotePdal";
import { createReadStream } from "node:fs";
import {
  access,
  readdir,
  unlink,
} from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  BinaryPlyWriter,
  type PlyScalarProperty,
  type PlyScalarType,
} from "./BinaryPlyWriter";
import type {
  ConversionBounds,
  ConversionDimension,
  PreviewCoordinateTransform,
} from "./types";

interface ProcessResult {
  stdout: string;
  stderr: string;
}

interface PdalSchemaDimension {
  name: string;
  size?: number;
  type?: "floating" | "signed" | "unsigned" | string;
}

interface PdalSchemaDocument {
  schema?: {
    dimensions?: PdalSchemaDimension[];
  };
}

interface PdalSummaryDocument {
  summary?: {
    bounds?: Record<string, number>;
    dimensions?: string;
    metadata?: Record<string, unknown>;
    num_points?: number;
  };
  pdal_version?: string;
  reader?: string;
}

export interface PdalBackend {
  path: string;
  version: string;
  drivers: string[];
  remote?: RemotePdalConfiguration;
}

export interface PdalInspection {
  summary: PdalSummaryDocument;
  schema: PdalSchemaDocument;
  dimensions: PdalSchemaDimension[];
  pointCount: number;
  bounds?: ConversionBounds;
}

export interface PdalPreviewResult {
  pointCount: number;
  sourcePointCount: number;
  sampleStep: number;
  dimensions: ConversionDimension[];
  transform: PreviewCoordinateTransform;
  inspection: PdalInspection;
}

export interface PdalCopcResult {
  pointCount: number;
  sourcePointCount: number;
  dimensions: ConversionDimension[];
  transform: PreviewCoordinateTransform;
  inspection: PdalInspection;
}

const runProcess = (
  command: string,
  args: string[],
): Promise<ProcessResult> =>
  new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", rejectRun);
    child.once("close", (code) => {
      const output = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (code === 0) {
        resolveRun(output);
      } else {
        rejectRun(
          new Error(
            output.stderr.trim() ||
              output.stdout.trim() ||
              `${command} exited with code ${code ?? "unknown"}.`,
          ),
        );
      }
    });
  });

const qgisPdalCandidates = async (
  programFiles: string,
): Promise<string[]> => {
  try {
    const entries = await readdir(programFiles, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() && /^QGIS(?:\s|$)/i.test(entry.name),
      )
      .map((entry) =>
        resolve(programFiles, entry.name, "bin", "pdal.exe"),
      )
      .sort()
      .reverse();
  } catch {
    return [];
  }
};

const candidatePdalPaths = async (
  explicitPath?: string | null,
): Promise<string[]> => {
  if (explicitPath === null) {
    return [];
  }
  const candidates: string[] = [];
  if (explicitPath) {
    candidates.push(explicitPath);
  }
  if (process.env.CADGROUND_PDAL) {
    candidates.push(process.env.CADGROUND_PDAL);
  }
  candidates.push(process.platform === "win32" ? "pdal.exe" : "pdal");

  if (process.platform === "win32") {
    candidates.push(
      ...(await qgisPdalCandidates("C:\\Program Files")),
      "C:\\OSGeo4W\\bin\\pdal.exe",
    );
  } else {
    candidates.push(
      ...(await qgisPdalCandidates("/mnt/c/Program Files")),
      "/mnt/c/OSGeo4W/bin/pdal.exe",
    );
  }
  return [...new Set(candidates)];
};

export const discoverPdal = async (
  explicitPath?: string | null,
): Promise<PdalBackend | undefined> => {
  if (explicitPath === null || !runtimeUploadPolicy(process.env).remoteConversion) {
    return undefined;
  }
  const remote = await remotePdalConfiguration();
  if (remote) {
    return discoverRemotePdal(remote);
  }
  for (const candidate of await candidatePdalPaths(explicitPath)) {
    if (
      candidate.includes("/") ||
      candidate.includes("\\")
    ) {
      try {
        await access(candidate);
      } catch {
        continue;
      }
    }
    try {
      const versionResult = await runProcess(candidate, ["--version"]);
      const version =
        /\bpdal\s+([^\r\n]+)/i.exec(versionResult.stdout)?.[1]?.trim() ??
        "unknown";
      const driverResult = await runProcess(candidate, ["--drivers"]);
      const drivers = driverResult.stdout
        .split(/\r?\n/)
        .map(
          (line) =>
            /^((?:readers|writers|filters|kernels)\.\S+)\s+/.exec(
              line.trim(),
            )?.[1],
        )
        .filter((driver): driver is string => Boolean(driver));
      return { path: candidate, version, drivers };
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
};

const backendPath = async (
  path: string,
  executable: string,
): Promise<string> => {
  if (
    process.platform !== "win32" &&
    executable.toLowerCase().endsWith(".exe")
  ) {
    const converted = await runProcess("wslpath", ["-w", resolve(path)]);
    return converted.stdout.trim();
  }
  return resolve(path);
};

const parseJsonOutput = <T>(value: string, label: string): T => {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
};

const boundsFromSummary = (
  summary: PdalSummaryDocument,
): ConversionBounds | undefined => {
  const bounds = summary.summary?.bounds;
  if (!bounds) {
    return undefined;
  }
  const min: [number, number, number] = [
    Number(bounds.minx),
    Number(bounds.miny),
    Number(bounds.minz),
  ];
  const max: [number, number, number] = [
    Number(bounds.maxx),
    Number(bounds.maxy),
    Number(bounds.maxz),
  ];
  return [...min, ...max].every(Number.isFinite)
    ? { min, max }
    : undefined;
};

export const inspectWithPdal = async (
  backend: PdalBackend,
  inputPath: string,
): Promise<PdalInspection> => {
  const input = await backendPath(inputPath, backend.path);
  const [summaryResult, schemaResult] = await Promise.all([
    runProcess(backend.path, ["info", "--summary", input]),
    runProcess(backend.path, ["info", "--schema", input]),
  ]);
  const summary = parseJsonOutput<PdalSummaryDocument>(
    summaryResult.stdout,
    "PDAL summary inspection",
  );
  const schema = parseJsonOutput<PdalSchemaDocument>(
    schemaResult.stdout,
    "PDAL schema inspection",
  );
  const dimensions = schema.schema?.dimensions ?? [];
  const pointCount = Number(
    summary.summary?.num_points ??
      summary.summary?.metadata?.count ??
      0,
  );
  return {
    summary,
    schema,
    dimensions,
    pointCount: Number.isFinite(pointCount) ? pointCount : 0,
    bounds: boundsFromSummary(summary),
  };
};

const plyTypeForPdalDimension = (
  dimension: PdalSchemaDimension,
): PlyScalarType => {
  const size = dimension.size ?? 8;
  if (dimension.type === "floating") {
    return size <= 4 ? "float" : "double";
  }
  if (dimension.type === "signed") {
    if (size <= 1) return "char";
    if (size <= 2) return "short";
    if (size > 4) return "double";
    return "int";
  }
  if (dimension.type === "unsigned") {
    if (size <= 1) return "uchar";
    if (size <= 2) return "ushort";
    if (size > 4) return "double";
    return "uint";
  }
  return "double";
};

const snakeCase = (value: string): string =>
  value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase() || "value";

const uniqueName = (candidate: string, used: Set<string>): string => {
  let name = candidate;
  let suffix = 2;
  while (used.has(name)) {
    name = `${candidate}_${suffix}`;
    suffix += 1;
  }
  used.add(name);
  return name;
};

const parseCsvLine = (line: string): string[] => {
  const values: string[] = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (character === '"') {
      if (quoted && line[index + 1] === '"') {
        value += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === "," && !quoted) {
      values.push(value);
      value = "";
    } else {
      value += character;
    }
  }
  values.push(value);
  return values;
};

const color8 = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(
    255,
    Math.max(0, Math.round(value > 255 ? value / 257 : value)),
  );
};

interface CsvPreviewLayout {
  properties: PlyScalarProperty[];
  dimensions: ConversionDimension[];
  sourceExtras: Array<{
    dimension: PdalSchemaDimension;
    property: PlyScalarProperty;
  }>;
  colorDimensions?: {
    red: PdalSchemaDimension;
    green: PdalSchemaDimension;
    blue: PdalSchemaDimension;
  };
}

const previewLayout = (
  schema: PdalSchemaDimension[],
): CsvPreviewLayout => {
  const byLowerName = new Map(
    schema.map((dimension) => [dimension.name.toLowerCase(), dimension]),
  );
  const used = new Set(["x", "y", "z"]);
  const properties: PlyScalarProperty[] = [
    { name: "x", type: "float" },
    { name: "y", type: "float" },
    { name: "z", type: "float" },
  ];
  const dimensions: ConversionDimension[] = [
    {
      sourceName: "X",
      previewName: "x",
      scalarType: "float",
      byteSize: 4,
      preservedInPreview: true,
      note: "Localized display coordinate; exact sampled value is source_x.",
    },
    {
      sourceName: "Y",
      previewName: "y",
      scalarType: "float",
      byteSize: 4,
      preservedInPreview: true,
      note: "Localized display coordinate; exact sampled value is source_y.",
    },
    {
      sourceName: "Z",
      previewName: "z",
      scalarType: "float",
      byteSize: 4,
      preservedInPreview: true,
      note: "Localized display coordinate; exact sampled value is source_z.",
    },
  ];
  for (const axis of ["x", "y", "z"] as const) {
    const property = { name: `source_${axis}`, type: "double" } as const;
    properties.push(property);
    used.add(property.name);
    dimensions.push({
      sourceName: axis.toUpperCase(),
      previewName: property.name,
      scalarType: property.type,
      byteSize: 8,
      preservedInPreview: true,
      note: "Original source coordinate for the sampled point.",
    });
  }

  const red = byLowerName.get("red");
  const green = byLowerName.get("green");
  const blue = byLowerName.get("blue");
  const colorDimensions =
    red && green && blue ? { red, green, blue } : undefined;
  if (colorDimensions) {
    for (const name of ["red", "green", "blue"] as const) {
      properties.push({ name, type: "uchar" });
      used.add(name);
      dimensions.push({
        sourceName: colorDimensions[name].name,
        previewName: name,
        scalarType: "uchar",
        byteSize: 1,
        preservedInPreview: true,
        note: "8-bit display color derived from the original color channel.",
      });
    }
  }

  const sourceExtras: CsvPreviewLayout["sourceExtras"] = [];
  for (const dimension of schema) {
    if (["x", "y", "z"].includes(dimension.name.toLowerCase())) {
      continue;
    }
    const baseName = colorDimensions &&
      ["red", "green", "blue"].includes(dimension.name.toLowerCase())
      ? `source_${dimension.name.toLowerCase()}`
      : snakeCase(dimension.name);
    const property: PlyScalarProperty = {
      name: uniqueName(baseName, used),
      type: plyTypeForPdalDimension(dimension),
    };
    const widenedInteger =
      (dimension.type === "signed" || dimension.type === "unsigned") &&
      (dimension.size ?? 0) > 4;
    properties.push(property);
    sourceExtras.push({ dimension, property });
    dimensions.push({
      sourceName: dimension.name,
      previewName: property.name,
      scalarType: property.type,
      byteSize: dimension.size,
      preservedInPreview: !widenedInteger,
      note: widenedInteger
        ? "The 64-bit integer is represented as a PLY double and is exact only within the IEEE-754 safe-integer range."
        : baseName.startsWith("source_")
          ? "Original source value for the sampled point."
          : undefined,
    });
  }
  return { properties, dimensions, sourceExtras, colorDimensions };
};

const coordinateOrigin = (
  bounds: ConversionBounds | undefined,
  localize: boolean,
): [number, number, number] => {
  if (!localize || !bounds) {
    return [0, 0, 0];
  }
  return [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    bounds.min[2],
  ];
};

export const convertLasToCopc = async (
  backend: PdalBackend,
  inputPath: string,
  outputPath: string,
  localize: boolean,
  onProgress?: (message: string) => void,
): Promise<PdalCopcResult> => {
  return convertLasFilesToCopc(
    backend,
    [inputPath],
    outputPath,
    localize,
    onProgress,
  );
};

const combinedBounds = (
  inspections: PdalInspection[],
): ConversionBounds | undefined => {
  const bounds = inspections
    .map((inspection) => inspection.bounds)
    .filter((value): value is ConversionBounds => value !== undefined);
  if (bounds.length !== inspections.length) {
    return undefined;
  }
  return {
    min: [
      Math.min(...bounds.map((value) => value.min[0])),
      Math.min(...bounds.map((value) => value.min[1])),
      Math.min(...bounds.map((value) => value.min[2])),
    ],
    max: [
      Math.max(...bounds.map((value) => value.max[0])),
      Math.max(...bounds.map((value) => value.max[1])),
      Math.max(...bounds.map((value) => value.max[2])),
    ],
  };
};

export const convertLasFilesToCopc = async (
  backend: PdalBackend,
  inputPaths: string[],
  outputPath: string,
  localize: boolean,
  onProgress?: (message: string) => void,
): Promise<PdalCopcResult> => {
  if (backend.remote) {
    return convertWithRemotePdal(backend.remote, inputPaths, outputPath, localize, onProgress);
  }
  if (inputPaths.length === 0) {
    throw new Error("At least one LAS/LAZ source is required.");
  }
  onProgress?.("Inspecting LAS/LAZ dimensions with PDAL…");
  const inspections = await Promise.all(
    inputPaths.map((path) => inspectWithPdal(backend, path)),
  );
  if (inspections.some((inspection) => inspection.pointCount <= 0)) {
    throw new Error("PDAL found an empty LAS/LAZ source tile.");
  }
  const sourcePointCount = inspections.reduce(
    (sum, inspection) => sum + inspection.pointCount,
    0,
  );
  const inputFiles = await Promise.all(
    inputPaths.map((path) => backendPath(path, backend.path)),
  );
  const output = await backendPath(outputPath, backend.path);
  onProgress?.(
    `Building a full-point COPC hierarchy for ${sourcePointCount.toLocaleString()} points…`,
  );
  if (inputFiles.length === 1) {
    await runProcess(backend.path, [
      "translate",
      inputFiles[0]!,
      output,
      "--writer=writers.copc",
      "--writers.copc.forward=all",
      "--writers.copc.extra_dims=all",
    ]);
  } else {
    await runProcess(backend.path, [
      "merge",
      "--writers.copc.extra_dims=all",
      ...inputFiles,
      output,
    ]);
  }

  onProgress?.("Verifying the full-point COPC artifact…");
  const copcInspection = await inspectWithPdal(backend, outputPath);
  if (copcInspection.pointCount !== sourcePointCount) {
    throw new Error(
      `COPC verification found ${copcInspection.pointCount.toLocaleString()} points; the source contains ${sourcePointCount.toLocaleString()}.`,
    );
  }
  const copcDimensions = new Set(
    copcInspection.dimensions.map(({ name }) => name.toLowerCase()),
  );
  const missingDimensions = [
    ...new Set(
      inspections.flatMap((inspection) =>
        inspection.dimensions.map(({ name }) => name),
      ),
    ),
  ].filter((name) => !copcDimensions.has(name.toLowerCase()));
  if (missingDimensions.length > 0) {
    throw new Error(
      `COPC verification lost source dimensions: ${missingDimensions.join(", ")}.`,
    );
  }
  const bounds = combinedBounds(inspections);
  const origin = coordinateOrigin(bounds, localize);
  return {
    pointCount: copcInspection.pointCount,
    sourcePointCount,
    dimensions: copcInspection.dimensions.map((dimension) => ({
      sourceName: dimension.name,
      previewName: dimension.name,
      scalarType: dimension.type,
      byteSize: dimension.size,
      preservedInPreview: true,
      note: "Preserved in the full-point COPC artifact.",
    })),
    transform: {
      localized: localize && bounds !== undefined,
      sourceOrigin: origin,
      sourceFromPreview: {
        scale: [1, 1, 1],
        translation: origin,
      },
    },
    inspection: {
      ...copcInspection,
      pointCount: sourcePointCount,
      bounds,
    },
  };
};

export const writePdalCsvPreview = async (
  csvPath: string,
  previewPath: string,
  inspection: PdalInspection,
  sampleStep: number,
  localize: boolean,
): Promise<{
  pointCount: number;
  dimensions: ConversionDimension[];
  transform: PreviewCoordinateTransform;
}> => {
  const layout = previewLayout(inspection.dimensions);
  const origin = coordinateOrigin(inspection.bounds, localize);
  const writer = new BinaryPlyWriter(
    previewPath,
    layout.properties,
    [
      "CADground loss-aware display preview",
      "Original source coordinates and sampled scalar dimensions are retained as extra properties",
    ],
  );
  let completed = false;
  try {
    const lines = createInterface({
      input: createReadStream(csvPath),
      crlfDelay: Infinity,
    });
    let header: string[] | undefined;
    let indices: Map<string, number> | undefined;
    for await (const line of lines) {
      if (!header) {
        header = parseCsvLine(line);
        indices = new Map(
          header.map((name, index) => [name.toLowerCase(), index]),
        );
        continue;
      }
      if (!line.trim()) {
        continue;
      }
      const row = parseCsvLine(line);
      const value = (name: string): number => {
        const index = indices?.get(name.toLowerCase());
        return index === undefined ? Number.NaN : Number(row[index]);
      };
      const sourceX = value("X");
      const sourceY = value("Y");
      const sourceZ = value("Z");
      const values = [
        sourceX - origin[0],
        sourceY - origin[1],
        sourceZ - origin[2],
        sourceX,
        sourceY,
        sourceZ,
      ];
      if (layout.colorDimensions) {
        values.push(
          color8(value(layout.colorDimensions.red.name)),
          color8(value(layout.colorDimensions.green.name)),
          color8(value(layout.colorDimensions.blue.name)),
        );
      }
      for (const extra of layout.sourceExtras) {
        values.push(value(extra.dimension.name));
      }
      writer.append(values);
    }
    writer.close();
    completed = true;
  } finally {
    if (!completed) {
      writer.dispose();
    }
  }

  return {
    pointCount: writer.pointCount,
    dimensions: layout.dimensions,
    transform: {
      localized: localize && inspection.bounds !== undefined,
      sourceOrigin: origin,
      sourceFromPreview: {
        scale: [1, 1, 1],
        translation: origin,
      },
    },
  };
};

export const convertLasWithPdal = async (
  backend: PdalBackend,
  inputPath: string,
  previewPath: string,
  workingCsvPath: string,
  maxPreviewPoints: number,
  localize: boolean,
  onProgress?: (message: string) => void,
): Promise<PdalPreviewResult> => {
  onProgress?.("Inspecting LAS/LAZ dimensions with PDAL…");
  const inspection = await inspectWithPdal(backend, inputPath);
  if (inspection.pointCount <= 0) {
    throw new Error("PDAL found no points in the LAS/LAZ source.");
  }
  const sampleStep = Math.max(
    1,
    Math.ceil(inspection.pointCount / maxPreviewPoints),
  );
  const input = await backendPath(inputPath, backend.path);
  const csv = await backendPath(workingCsvPath, backend.path);
  const order = inspection.dimensions
    .map((dimension) => dimension.name)
    .join(",");

  onProgress?.(
    sampleStep > 1
      ? `Streaming every ${sampleStep.toLocaleString()}th LAS/LAZ point into the preview…`
      : "Streaming LAS/LAZ points into the preview…",
  );
  try {
    await runProcess(backend.path, [
      "translate",
      input,
      csv,
      "decimation",
      "--writer=writers.text",
      `--filters.decimation.step=${sampleStep}`,
      `--writers.text.order=${order}`,
      "--writers.text.keep_unspecified=false",
      "--writers.text.write_header=true",
      "--writers.text.quote_header=false",
      "--writers.text.precision=17",
      "--stream",
    ]);
    onProgress?.("Packing the sampled LAS/LAZ attributes into binary PLY…");
    const preview = await writePdalCsvPreview(
      workingCsvPath,
      previewPath,
      inspection,
      sampleStep,
      localize,
    );
    return {
      ...preview,
      sourcePointCount: inspection.pointCount,
      sampleStep,
      inspection,
    };
  } finally {
    await unlink(workingCsvPath).catch(() => undefined);
  }
};
