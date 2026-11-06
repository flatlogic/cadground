import type { Vec2 } from "../core/types";

export interface VisiblePointPixelMatch {
  pointId: number;
  pixel: Vec2;
}

export const nearestVisiblePointPixel = (
  pointIds: Uint32Array,
  pixels: Uint32Array,
  target: Vec2,
  radius: number,
): VisiblePointPixelMatch | undefined => {
  const maximumDistanceSquared = radius * radius;
  let best: VisiblePointPixelMatch | undefined;
  let bestDistanceSquared = Number.POSITIVE_INFINITY;
  for (let index = 0; index < pointIds.length; index += 1) {
    const x = pixels[index * 2]!;
    const y = pixels[index * 2 + 1]!;
    const distanceSquared =
      (x - target[0]) ** 2 + (y - target[1]) ** 2;
    const pointId = pointIds[index]!;
    if (
      distanceSquared <= maximumDistanceSquared &&
      (distanceSquared < bestDistanceSquared ||
        (distanceSquared === bestDistanceSquared &&
          pointId < (best?.pointId ?? Number.POSITIVE_INFINITY)))
    ) {
      best = { pointId, pixel: [x, y] };
      bestDistanceSquared = distanceSquared;
    }
  }
  return best;
};
