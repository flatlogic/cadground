import type {
  PoissonBoundaryMode,
  PoissonDetail,
  PoissonReconstructionControls,
  ResolvedPoissonReconstructionControls,
} from "./types";

const DETAIL_PRESETS: Record<
  PoissonDetail,
  Pick<ResolvedPoissonReconstructionControls, "depth" | "targetFaces">
> = {
  draft: { depth: 7, targetFaces: 50_000 },
  standard: { depth: 8, targetFaces: 200_000 },
  high: { depth: 9, targetFaces: 500_000 },
};

const details = new Set<PoissonDetail>(["draft", "standard", "high"]);
const boundaryModes = new Set<PoissonBoundaryMode>(["trim", "close"]);

const finiteNumber = (
  value: number | undefined,
  label: string,
): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }
  return value;
};

export const resolvePoissonControls = (
  controls: PoissonReconstructionControls = {},
  legacy: { depth?: number; targetFaces?: number } = {},
): ResolvedPoissonReconstructionControls => {
  const detail = controls.detail ?? "standard";
  if (!details.has(detail)) {
    throw new Error("Poisson detail must be draft, standard, or high.");
  }

  const boundaryMode = controls.boundaryMode ?? "trim";
  if (!boundaryModes.has(boundaryMode)) {
    throw new Error("Poisson boundary mode must be trim or close.");
  }

  const trimStrength = finiteNumber(
    controls.trimStrength,
    "Poisson trim strength",
  );
  if (
    trimStrength !== undefined &&
    (trimStrength < 0 || trimStrength > 1)
  ) {
    throw new Error("Poisson trim strength must be between 0 and 1.");
  }

  const boundaryPadding = finiteNumber(
    controls.boundaryPadding,
    "Poisson boundary padding",
  );
  if (boundaryPadding !== undefined && boundaryPadding < 0) {
    throw new Error("Poisson boundary padding cannot be negative.");
  }

  const preset = DETAIL_PRESETS[detail];
  const depth = finiteNumber(legacy.depth, "Poisson depth") ?? preset.depth;
  const targetFaces =
    finiteNumber(legacy.targetFaces, "Poisson target face count") ??
    preset.targetFaces;
  if (!Number.isInteger(depth) || depth < 5 || depth > 12) {
    throw new Error("Poisson depth must be an integer between 5 and 12.");
  }
  if (
    !Number.isInteger(targetFaces) ||
    targetFaces < 1_000 ||
    targetFaces > 2_000_000
  ) {
    throw new Error(
      "Poisson target face count must be an integer from 1,000 to 2,000,000.",
    );
  }

  return {
    detail,
    trimStrength: trimStrength ?? 0.35,
    boundaryMode,
    boundaryPadding,
    depth,
    targetFaces,
  };
};
