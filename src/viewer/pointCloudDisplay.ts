const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(Math.max(value, minimum), maximum);

const POINT_SPLAT_SCALE = 2.5;

export const pointSizeForCloud = (
  radius: number,
  pointCount: number,
): number => {
  const safeRadius =
    Number.isFinite(radius) && radius > 0 ? radius : 1;
  const safePointCount =
    Number.isFinite(pointCount) && pointCount > 0 ? pointCount : 1;

  return (
    clamp(
      safeRadius / Math.sqrt(safePointCount),
      safeRadius / 1_000,
      safeRadius / 18,
    ) * POINT_SPLAT_SCALE
  );
};

export const pointPickThreshold = (
  pointSize: number,
  radius: number,
): number => {
  const safeRadius =
    Number.isFinite(radius) && radius > 0 ? radius : 1;
  return Math.max(pointSize * 2, safeRadius / 500);
};

export interface PointHighlightStyle {
  opacity: number;
  sizeScale: number;
  expired: boolean;
}

export const pointHighlightStyle = (
  elapsedMs: number,
  durationMs: number,
): PointHighlightStyle => {
  const safeDuration =
    Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : 1;
  const elapsed = Math.max(
    Number.isFinite(elapsedMs) ? elapsedMs : 0,
    0,
  );
  const progress = clamp(elapsed / safeDuration, 0, 1);
  const pulse =
    (Math.cos((elapsed * Math.PI * 2) / 1_200) + 1) / 2;
  return {
    opacity: (1 - progress) * (0.35 + pulse * 0.65),
    sizeScale: 2.6 + pulse * 0.6,
    expired: elapsed >= safeDuration,
  };
};

export const sceneHelperScale = (radius: number): number => {
  const safeRadius =
    Number.isFinite(radius) && radius > 0 ? radius : 1;
  return clamp(safeRadius / 2.5, 0.02, 8);
};

/**
 * The drone craft spans about 1.25 model units, so dividing the scene's
 * longest dimension by 25 makes the visible craft approximately 1/20 of it.
 */
export const droneVisualScale = (
  longestSceneDimension: number,
): number => {
  const safeDimension =
    Number.isFinite(longestSceneDimension) &&
    longestSceneDimension > 0
      ? longestSceneDimension
      : 1;
  return safeDimension / 25;
};
