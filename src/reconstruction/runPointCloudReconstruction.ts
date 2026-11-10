import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BsplineSurfaceParameters,
  BsplineSurfaceResiduals,
  SpatialVolume,
  SurfaceDomain,
  SurfaceFrame,
  Vec3,
} from "../core/types";
import {
  MCP_MESH_FACE_LIMIT,
  MCP_MESH_VERTEX_LIMIT,
} from "../mcp/meshPayload";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PROCESS_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_PROCESS_TEXT = 16_000;

export interface ReconstructionWorkerMesh {
  vertices: Vec3[];
  faces: number[][];
}

export interface ReconstructionFitError {
  sampleCount: number;
  rms: number;
  mean: number;
  median: number;
  max: number;
}

export interface ReconstructionWorkerResult {
  method: "minimum-obb" | "fixed-topology" | "polyfit";
  meshes: ReconstructionWorkerMesh[];
  fittingError: ReconstructionFitError;
  initialFittingError?: ReconstructionFitError;
  statistics: Record<string, unknown>;
  warnings?: string[];
  obb?: {
    center: Vec3;
    axes: [Vec3, Vec3, Vec3];
    halfExtents: Vec3;
    volume: number;
  };
  artifacts: {
    directory: string;
    requestPath: string;
    resultPath: string;
  };
}

interface CommonOptions {
  inputPath: string;
  artifactRoot: string;
  volume?: SpatialVolume;
  exclusions: SpatialVolume[];
  pointIds?: number[];
  timeoutMilliseconds?: number | null;
  onLog?: (line: string) => void;
}

export interface FixedTopologySpecification {
  vertexCount: number;
  faces: number[][];
  initialVertices?: Vec3[];
}

export interface RunFixedTopologyOptions extends CommonOptions {
  meshes: FixedTopologySpecification[];
}

export interface RunPolyfitOptions extends CommonOptions {
  distanceTolerance: number;
  maximumMeshes?: number;
  maximumFaces?: number;
  complexityWeight?: number;
}

export interface RunBsplineSurfaceOptions extends CommonOptions {
  controlGrid: [number, number];
  tolerance: number;
}

export interface BsplineSurfaceWorkerResult {
  method: "bspline";
  accepted: boolean;
  surface: {
    frame: SurfaceFrame;
    parameters: BsplineSurfaceParameters;
    domain: SurfaceDomain;
  };
  residuals: BsplineSurfaceResiduals;
  statistics: Record<string, unknown>;
  artifacts: {
    directory: string;
    requestPath: string;
    resultPath: string;
  };
}

const pythonPath = (): string => {
  const configured =
    process.env.CADGROUND_RECONSTRUCTION_PYTHON?.trim();
  if (configured) {
    return configured;
  }
  const candidates = [
    resolve(process.env.CADGROUND_DATA_DIR ?? PROJECT_ROOT, ".venv", "bin", "python"),
    resolve(process.env.CADGROUND_DATA_DIR ?? PROJECT_ROOT, ".venv", "Scripts", "python.exe"),
  ];
  const local = candidates.find((candidate) => existsSync(candidate));
  if (!local) {
    throw new Error(
      "The point-cloud reconstruction runtime is not installed. Run `cadground setup-reconstruction` for the npm package, or `npm run setup:reconstruction` in a source clone.",
    );
  }
  return local;
};

const polyfitBinaryPath = (): string => {
  const configured = process.env.CADGROUND_POLYFIT_BINARY?.trim();
  if (configured) {
    return configured;
  }
  const path = resolve(
    process.env.CADGROUND_DATA_DIR ?? PROJECT_ROOT,
    "build",
    process.platform === "win32"
      ? "polyfit-reconstruct.exe"
      : "polyfit-reconstruct",
  );
  if (!existsSync(path)) {
    throw new Error(
      "The CGAL PolyFit worker is not installed. Run `npm run setup:reconstruction`.",
    );
  }
  return path;
};

const limited = (value: string): string =>
  value.length <= MAX_PROCESS_TEXT
    ? value
    : value.slice(value.length - MAX_PROCESS_TEXT);

const processDetail = (value: string): string | undefined =>
  value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);

const runProcess = async (
  executable: string,
  args: string[],
  timeoutMilliseconds: number | null,
  onLog?: (line: string) => void,
): Promise<void> => {
  await new Promise<void>((resolveProcess, rejectProcess) => {
    const child = spawn(executable, args, {
      cwd: PROJECT_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let stderrLineBuffer = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const publishStderrLines = (flush: boolean): void => {
      const lines = stderrLineBuffer.split(/\r?\n/);
      if (!flush) {
        stderrLineBuffer = lines.pop() ?? "";
      } else {
        stderrLineBuffer = "";
      }
      for (const line of lines) {
        if (line.trim()) {
          onLog?.(line);
        }
      }
    };
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (error) {
        rejectProcess(error);
      } else {
        resolveProcess();
      }
    };
    if (timeoutMilliseconds !== null) {
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(
          new Error(
            "Point-cloud reconstruction exceeded the ten-minute limit.",
          ),
        );
      }, timeoutMilliseconds);
    }

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout = limited(`${stdout}${String(chunk)}`);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = String(chunk);
      stderr = limited(`${stderr}${text}`);
      stderrLineBuffer += text;
      publishStderrLines(false);
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      publishStderrLines(true);
      if (code === 0) {
        finish();
        return;
      }
      finish(
        new Error(
          processDetail(stderr) ??
            processDetail(stdout) ??
            `Reconstruction worker exited with ${
              code === null ? `signal ${signal}` : `code ${code}`
            }.`,
        ),
      );
    });
  });
};

const validateFitError = (
  value: unknown,
): ReconstructionFitError => {
  const fit = value as Partial<ReconstructionFitError>;
  if (
    typeof value !== "object" ||
    value === null ||
    !Number.isInteger(fit.sampleCount) ||
    fit.sampleCount! < 1 ||
    [fit.rms, fit.mean, fit.median, fit.max].some(
      (number) =>
        typeof number !== "number" ||
        !Number.isFinite(number) ||
        number < 0,
    )
  ) {
    throw new Error(
      "The reconstruction worker returned invalid fitting-error metrics.",
    );
  }
  return value as ReconstructionFitError;
};

const validateMesh = (
  value: unknown,
  meshIndex: number,
): ReconstructionWorkerMesh => {
  const mesh = value as {
    vertices?: unknown;
    faces?: unknown;
  };
  if (
    typeof value !== "object" ||
    value === null ||
    !Array.isArray(mesh.vertices) ||
    mesh.vertices.length < 3 ||
    mesh.vertices.length > MCP_MESH_VERTEX_LIMIT ||
    !Array.isArray(mesh.faces) ||
    mesh.faces.length < 1 ||
    mesh.faces.length > MCP_MESH_FACE_LIMIT
  ) {
    throw new Error(
      `Reconstruction worker mesh ${meshIndex + 1} has invalid dimensions.`,
    );
  }
  for (const vertex of mesh.vertices) {
    if (
      !Array.isArray(vertex) ||
      vertex.length !== 3 ||
      vertex.some(
        (coordinate) =>
          typeof coordinate !== "number" ||
          !Number.isFinite(coordinate),
      )
    ) {
      throw new Error(
        `Reconstruction worker mesh ${meshIndex + 1} has an invalid vertex.`,
      );
    }
  }
  const vertexCount = mesh.vertices.length;
  for (const face of mesh.faces) {
    if (
      !Array.isArray(face) ||
      face.length < 3 ||
      face.some(
        (index) =>
          !Number.isInteger(index) ||
          index < 0 ||
          index >= vertexCount,
      )
    ) {
      throw new Error(
        `Reconstruction worker mesh ${meshIndex + 1} has an invalid face.`,
      );
    }
  }
  return value as ReconstructionWorkerMesh;
};

const validateResult = (
  value: unknown,
  expectedMethod: ReconstructionWorkerResult["method"],
): Omit<ReconstructionWorkerResult, "artifacts"> => {
  const result = value as {
    method?: unknown;
    meshes?: unknown;
    fittingError?: unknown;
    initialFittingError?: unknown;
    statistics?: unknown;
    warnings?: unknown;
    obb?: unknown;
  };
  if (
    typeof value !== "object" ||
    value === null ||
    result.method !== expectedMethod ||
    !Array.isArray(result.meshes) ||
    result.meshes.length < 1 ||
    typeof result.statistics !== "object" ||
    result.statistics === null ||
    (result.warnings !== undefined &&
      (!Array.isArray(result.warnings) ||
        result.warnings.some((warning) => typeof warning !== "string")))
  ) {
    throw new Error(
      `The ${expectedMethod} worker returned an invalid result.`,
    );
  }
  const meshes = result.meshes.map(validateMesh);
  const totalVertices = meshes.reduce(
    (count, mesh) => count + mesh.vertices.length,
    0,
  );
  const totalFaces = meshes.reduce(
    (count, mesh) => count + mesh.faces.length,
    0,
  );
  if (
    totalVertices > MCP_MESH_VERTEX_LIMIT ||
    totalFaces > MCP_MESH_FACE_LIMIT
  ) {
    throw new Error(
      `The ${expectedMethod} result exceeds CADground's ${MCP_MESH_VERTEX_LIMIT.toLocaleString()}-vertex or ${MCP_MESH_FACE_LIMIT.toLocaleString()}-face limit.`,
    );
  }
  return {
    ...(value as Omit<ReconstructionWorkerResult, "artifacts">),
    meshes,
    fittingError: validateFitError(result.fittingError),
    ...(result.initialFittingError === undefined
      ? {}
      : {
          initialFittingError: validateFitError(
            result.initialFittingError,
          ),
        }),
  };
};

const runWorker = async (
  method: ReconstructionWorkerResult["method"],
  script: string,
  options: CommonOptions,
  request: Record<string, unknown>,
  polyfit = false,
): Promise<ReconstructionWorkerResult> => {
  if (!existsSync(options.inputPath)) {
    throw new Error(
      `The active scene point asset does not exist: ${options.inputPath}`,
    );
  }
  const directory = resolve(options.artifactRoot, randomUUID());
  const requestPath = resolve(directory, "request.json");
  const resultPath = resolve(directory, "result.json");
  await mkdir(directory, { recursive: true });
  await writeFile(
    requestPath,
    JSON.stringify({
      ...request,
      volume: options.volume,
      exclusions: options.exclusions,
      pointIds: options.pointIds,
    }),
  );
  const args = [
    resolve(PROJECT_ROOT, "scripts", script),
    "--input",
    options.inputPath,
    "--request",
    requestPath,
    "--output",
    resultPath,
  ];
  if (polyfit) {
    args.push("--binary", polyfitBinaryPath());
  }
  await runProcess(
    pythonPath(),
    args,
    options.timeoutMilliseconds === undefined
      ? PROCESS_TIMEOUT_MS
      : options.timeoutMilliseconds,
    options.onLog,
  );
  const result = validateResult(
    JSON.parse(await readFile(resultPath, "utf8")) as unknown,
    method,
  );
  return {
    ...result,
    artifacts: {
      directory,
      requestPath,
      resultPath,
    },
  };
};

export const runMinimumObb = async (
  options: CommonOptions,
): Promise<ReconstructionWorkerResult> => {
  const result = await runWorker(
    "minimum-obb",
    "minimum-obb.py",
    options,
    {},
  );
  if (
    result.meshes.length !== 1 ||
    result.meshes[0]?.vertices.length !== 8 ||
    result.meshes[0].faces.length !== 6 ||
    !result.obb
  ) {
    throw new Error(
      "The minimum-oriented-box worker did not return exactly one eight-vertex, six-face box.",
    );
  }
  return result;
};

export const runFixedTopology = async (
  options: RunFixedTopologyOptions,
): Promise<ReconstructionWorkerResult> => {
  const result = await runWorker(
    "fixed-topology",
    "fixed-topology-fit.py",
    options,
    {
      meshes: options.meshes,
    },
  );
  if (result.meshes.length !== options.meshes.length) {
    throw new Error(
      "The fixed-topology worker changed the requested mesh count.",
    );
  }
  for (let index = 0; index < options.meshes.length; index += 1) {
    const requested = options.meshes[index]!;
    const returned = result.meshes[index]!;
    if (
      returned.vertices.length !== requested.vertexCount ||
      JSON.stringify(returned.faces) !== JSON.stringify(requested.faces)
    ) {
      throw new Error(
        `The fixed-topology worker changed mesh ${index + 1}'s requested topology.`,
      );
    }
  }
  return result;
};

export const runPolyfit = async (
  options: RunPolyfitOptions,
): Promise<ReconstructionWorkerResult> =>
  runWorker(
    "polyfit",
    "polyfit-reconstruct.py",
    options,
    {
      distanceTolerance: options.distanceTolerance,
      maximumMeshes: options.maximumMeshes,
      maximumFaces: options.maximumFaces,
      complexityWeight: options.complexityWeight,
    },
    true,
  );

const validateBsplineResult = (
  value: unknown,
): Omit<BsplineSurfaceWorkerResult, "artifacts"> => {
  const result = value as Partial<BsplineSurfaceWorkerResult>;
  if (
    typeof value !== "object" ||
    value === null ||
    result.method !== "bspline" ||
    typeof result.accepted !== "boolean" ||
    !result.surface ||
    !result.residuals ||
    typeof result.statistics !== "object" ||
    result.statistics === null
  ) {
    throw new Error("The bspline worker returned an invalid result.");
  }
  const surface = result.surface;
  if (
    !Array.isArray(surface.frame?.origin) ||
    surface.frame.origin.length !== 3 ||
    !Array.isArray(surface.frame.rotation) ||
    surface.frame.rotation.length !== 3 ||
    !Array.isArray(surface.domain?.u) ||
    surface.domain.u.length !== 2 ||
    !Array.isArray(surface.domain.v) ||
    surface.domain.v.length !== 2 ||
    !Array.isArray(surface.parameters?.controlPoints) ||
    surface.parameters.controlPoints.length < 4 ||
    !Array.isArray(surface.parameters.knotsU) ||
    !Array.isArray(surface.parameters.knotsV)
  ) {
    throw new Error("The bspline worker returned malformed surface data.");
  }
  const residualValues = [
    result.residuals.count,
    result.residuals.rms,
    result.residuals.mean,
    result.residuals.median,
    result.residuals.p95,
    result.residuals.max,
    result.residuals.withinToleranceCount,
    result.residuals.withinToleranceFraction,
  ];
  if (
    !Number.isInteger(result.residuals.count) ||
    result.residuals.count < 1 ||
    residualValues.some(
      (number) => typeof number !== "number" || !Number.isFinite(number),
    )
  ) {
    throw new Error("The bspline worker returned invalid residuals.");
  }
  return result as Omit<BsplineSurfaceWorkerResult, "artifacts">;
};

export const runBsplineSurface = async (
  options: RunBsplineSurfaceOptions,
): Promise<BsplineSurfaceWorkerResult> => {
  if (!existsSync(options.inputPath)) {
    throw new Error(
      `The active scene point asset does not exist: ${options.inputPath}`,
    );
  }
  const directory = resolve(options.artifactRoot, randomUUID());
  const requestPath = resolve(directory, "request.json");
  const resultPath = resolve(directory, "result.json");
  await mkdir(directory, { recursive: true });
  await writeFile(
    requestPath,
    JSON.stringify({
      volume: options.volume,
      exclusions: options.exclusions,
      pointIds: options.pointIds,
      controlGrid: options.controlGrid,
      tolerance: options.tolerance,
    }),
  );
  await runProcess(
    pythonPath(),
    [
      resolve(PROJECT_ROOT, "scripts", "bspline-surface-fit.py"),
      "--input",
      options.inputPath,
      "--request",
      requestPath,
      "--output",
      resultPath,
    ],
    options.timeoutMilliseconds === undefined
      ? PROCESS_TIMEOUT_MS
      : options.timeoutMilliseconds,
    options.onLog,
  );
  const result = validateBsplineResult(
    JSON.parse(await readFile(resultPath, "utf8")) as unknown,
  );
  return {
    ...result,
    artifacts: { directory, requestPath, resultPath },
  };
};
