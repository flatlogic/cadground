import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const projectRoot = resolve(import.meta.dirname, "..");
const environmentDirectory = resolve(process.env.CADGROUND_DATA_DIR ?? projectRoot, ".venv");
const environmentPython =
  process.platform === "win32"
    ? resolve(environmentDirectory, "Scripts", "python.exe")
    : resolve(environmentDirectory, "bin", "python");

const pythonCandidates = [
  process.env.CADGROUND_BOOTSTRAP_PYTHON,
  process.platform === "win32" ? "py" : "python3",
  "python",
].filter((candidate): candidate is string => Boolean(candidate));

const systemPython = pythonCandidates.find((candidate) => {
  const probe = spawnSync(candidate, ["--version"], {
    cwd: projectRoot,
    stdio: "ignore",
  });
  return probe.status === 0;
});

if (!existsSync(environmentPython)) {
  if (!systemPython) {
    throw new Error(
      "Python 3 was not found. Install it or set CADGROUND_BOOTSTRAP_PYTHON.",
    );
  }
  const args =
    process.platform === "win32" && systemPython === "py"
      ? ["-3", "-m", "venv", environmentDirectory]
      : ["-m", "venv", environmentDirectory];
  const created = spawnSync(systemPython, args, {
    cwd: projectRoot,
    stdio: "inherit",
  });
  if (created.status !== 0) {
    process.exit(created.status ?? 1);
  }
}

const installed = spawnSync(
  environmentPython,
  ["-m", "pip", "install", "-r", "requirements-poisson.txt"],
  {
    cwd: projectRoot,
    stdio: "inherit",
  },
);
process.exit(installed.status ?? 1);

