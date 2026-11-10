import { spawn } from "node:child_process";
import { access, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePoissonControls } from "./controls";
import type {
  SpatialVolume,
} from "../core/types";
import type {
  PoissonReconstructionControls,
  PoissonReconstructionResult,
} from "./types";
import { clipPoissonToVolume } from "./clipToVolume";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT_PATH = resolve(PROJECT_ROOT, "scripts", "poisson-reconstruct.py");
const PROCESS_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_PROCESS_TEXT = 16_000;

export interface RunPoissonOptions {
  inputPath: string;
  outputPath: string;
  sourcePointCount: number;
  eligiblePointCount: number;
  depth?: number;
  targetFaces?: number;
  controls?: PoissonReconstructionControls;
  volume?: SpatialVolume;
  signal?: AbortSignal;
}

const firstExistingPath = async (
  candidates: Array<string | undefined>,
): Promise<string | undefined> => {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue to the next local runtime candidate.
    }
  }
  return undefined;
};

const poissonPython = async (): Promise<string> => {
  const configured = process.env.CADGROUND_POISSON_PYTHON?.trim();
  if (configured) {
    return configured;
  }
  const local = await firstExistingPath([
    resolve(process.env.CADGROUND_DATA_DIR ?? PROJECT_ROOT, ".venv", "bin", "python"),
    resolve(process.env.CADGROUND_DATA_DIR ?? PROJECT_ROOT, ".venv", "Scripts", "python.exe"),
  ]);
  if (local) {
    return local;
  }
  throw new Error(
    "The experimental Poisson runtime is not installed. Run `cadground setup-poisson` for the npm package, or `npm run setup:poisson` in a source clone, then restart CADground.",
  );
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

const validateResult = (
  candidate: unknown,
): PoissonReconstructionResult => {
  const result = candidate as {
    method?: unknown;
    vertices?: unknown;
    faces?: unknown;
    statistics?: {
      controls?: unknown;
    };
    supportReport?: {
      decision?: unknown;
      accepted?: unknown;
      confidence?: unknown;
    };
  };
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    result.method !== "screened-poisson" ||
    !Array.isArray(result.vertices) ||
    !Array.isArray(result.faces) ||
    typeof result.statistics?.controls !== "object" ||
    result.statistics.controls === null ||
    !["accept", "retry", "reject"].includes(
      String(result.supportReport?.decision),
    ) ||
    typeof result.supportReport?.accepted !== "boolean" ||
    typeof result.supportReport.confidence !== "number" ||
    !Number.isFinite(result.supportReport.confidence)
  ) {
    throw new Error(
      "The Poisson worker returned an invalid mesh or support report.",
    );
  }
  return candidate as PoissonReconstructionResult;
};

export const runPoissonReconstruction = async (
  options: RunPoissonOptions,
): Promise<PoissonReconstructionResult> => {
  const python = await poissonPython();
  const controls = resolvePoissonControls(options.controls, {
    depth: options.depth,
    targetFaces: options.targetFaces,
  });
  const args = [
    SCRIPT_PATH,
    "--input",
    options.inputPath,
    "--output",
    options.outputPath,
    "--source-point-count",
    String(options.sourcePointCount),
    "--eligible-point-count",
    String(options.eligiblePointCount),
    "--depth",
    String(controls.depth),
    "--target-faces",
    String(controls.targetFaces),
    "--detail",
    controls.detail,
    "--trim-strength",
    String(controls.trimStrength),
    "--boundary-mode",
    controls.boundaryMode,
    "--boundary-padding",
    String(controls.boundaryPadding ?? -1),
  ];

  await new Promise<void>((resolveProcess, rejectProcess) => {
    const child = spawn(python, args, {
      cwd: PROJECT_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      signal: options.signal,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        rejectProcess(error);
      } else {
        resolveProcess();
      }
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(
        new Error(
          "Experimental Poisson reconstruction exceeded the ten-minute limit.",
        ),
      );
    }, PROCESS_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = limited(`${stdout}${String(chunk)}`);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = limited(`${stderr}${String(chunk)}`);
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(
        new Error(
          processDetail(stderr) ||
            processDetail(stdout) ||
            `Poisson worker exited with ${
              code === null ? `signal ${signal}` : `code ${code}`
            }.`,
        ),
      );
    });
  });

  const result = clipPoissonToVolume(validateResult(
    JSON.parse(await readFile(options.outputPath, "utf8")) as unknown,
  ), options.volume);
  await writeFile(options.outputPath, JSON.stringify(result));
  return result;
};
