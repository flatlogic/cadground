import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { nodeScriptArgs } from "../src/nodeRuntime";

const projectRoot = resolve(import.meta.dirname, "..");
const environmentDirectory = resolve(process.env.CADGROUND_DATA_DIR ?? projectRoot, ".venv");
const environmentPython =
  process.platform === "win32"
    ? resolve(environmentDirectory, "Scripts", "python.exe")
    : resolve(environmentDirectory, "bin", "python");

const setupPython = spawnSync(
  process.execPath,
  nodeScriptArgs("scripts/setup-poisson"),
  {
    cwd: projectRoot,
    stdio: "inherit",
  },
);
if (setupPython.status !== 0) {
  process.exit(setupPython.status ?? 1);
}

const installed = spawnSync(
  environmentPython,
  [
    "-m",
    "pip",
    "install",
    "-r",
    "requirements-reconstruction.txt",
  ],
  {
    cwd: projectRoot,
    stdio: "inherit",
  },
);
if (installed.status !== 0) {
  process.exit(installed.status ?? 1);
}

if (process.platform === "win32") {
  throw new Error(
    "PolyFit setup currently requires a Unix compiler with CGAL and GLPK. Run CADground in WSL, or set CADGROUND_POLYFIT_BINARY to a compatible prebuilt worker.",
  );
}

const outputDirectory = resolve(process.env.CADGROUND_DATA_DIR ?? projectRoot, "build");
const outputPath = resolve(outputDirectory, "polyfit-reconstruct");
const sourcePath = resolve(
  projectRoot,
  "scripts",
  "polyfit-reconstruct.cpp",
);
const missingHeaders = [
  "/usr/include/CGAL/Polygonal_surface_reconstruction.h",
  "/usr/include/eigen3/Eigen/Dense",
  "/usr/include/glpk.h",
].filter((path) => !existsSync(path));

if (missingHeaders.length > 0) {
  const currentWorker =
    existsSync(outputPath) &&
    statSync(outputPath).mtimeMs >= statSync(sourcePath).mtimeMs;
  if (!currentWorker) {
    throw new Error(
      `CGAL PolyFit build dependencies are missing (${missingHeaders.join(", ")}). Install them with \`sudo apt install build-essential libcgal-dev libeigen3-dev libglpk-dev\`, then rerun \`npm run setup:reconstruction\`.`,
    );
  }

  const checked = spawnSync(outputPath, [], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  const checkOutput = `${checked.stdout ?? ""}\n${checked.stderr ?? ""}`;
  if (!checkOutput.includes("Usage: polyfit-reconstruct")) {
    throw new Error(
      `The project-local PolyFit worker is not runnable:\n${checkOutput.trim()}`,
    );
  }
  console.log(
    "Using the current project-local PolyFit worker. Install `build-essential libcgal-dev libeigen3-dev libglpk-dev` before rebuilding it.",
  );
} else {
  mkdirSync(outputDirectory, { recursive: true });
  const compiled = spawnSync(
    "g++",
    [
      "-std=c++17",
      "-O2",
      "-DNDEBUG",
      "-DCGAL_USE_GLPK",
      "-I/usr/include/eigen3",
      "scripts/polyfit-reconstruct.cpp",
      "-o",
      outputPath,
      "-lglpk",
      "-lmpfr",
      "-lgmp",
    ],
    {
      cwd: projectRoot,
      stdio: "inherit",
    },
  );
  if (compiled.status !== 0) {
    process.exit(compiled.status ?? 1);
  }
}

console.log(`Reconstruction workers are ready. PolyFit: ${outputPath}`);
