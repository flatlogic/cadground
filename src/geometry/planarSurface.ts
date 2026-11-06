import { ShapeUtils, Vector2 } from "three";
import type {
  PlanarSurfaceBoundary,
  SurfaceDomain,
  SurfaceState,
  Vec2,
} from "../core/types";

export interface TriangulatedPlanarSurface {
  vertices: Vec2[];
  triangles: Array<[number, number, number]>;
}

const EPSILON = 1e-9;

const pointsEqual = (first: Vec2, second: Vec2): boolean =>
  Math.abs(first[0] - second[0]) <= EPSILON &&
  Math.abs(first[1] - second[1]) <= EPSILON;

const signedArea = (loop: readonly Vec2[]): number => {
  let area = 0;
  for (let index = 0; index < loop.length; index += 1) {
    const current = loop[index]!;
    const next = loop[(index + 1) % loop.length]!;
    area += current[0] * next[1] - next[0] * current[1];
  }
  return area / 2;
};

const cross = (start: Vec2, end: Vec2, point: Vec2): number =>
  (end[0] - start[0]) * (point[1] - start[1]) -
  (end[1] - start[1]) * (point[0] - start[0]);

const pointOnSegment = (point: Vec2, start: Vec2, end: Vec2): boolean => {
  if (Math.abs(cross(start, end, point)) > EPSILON) {
    return false;
  }
  return (
    point[0] >= Math.min(start[0], end[0]) - EPSILON &&
    point[0] <= Math.max(start[0], end[0]) + EPSILON &&
    point[1] >= Math.min(start[1], end[1]) - EPSILON &&
    point[1] <= Math.max(start[1], end[1]) + EPSILON
  );
};

const segmentOrientation = (start: Vec2, end: Vec2, point: Vec2): number => {
  const value = cross(start, end, point);
  if (Math.abs(value) <= EPSILON) {
    return 0;
  }
  return value > 0 ? 1 : -1;
};

const segmentsIntersect = (
  firstStart: Vec2,
  firstEnd: Vec2,
  secondStart: Vec2,
  secondEnd: Vec2,
): boolean => {
  const firstSecondStart = segmentOrientation(
    firstStart,
    firstEnd,
    secondStart,
  );
  const firstSecondEnd = segmentOrientation(
    firstStart,
    firstEnd,
    secondEnd,
  );
  const secondFirstStart = segmentOrientation(
    secondStart,
    secondEnd,
    firstStart,
  );
  const secondFirstEnd = segmentOrientation(
    secondStart,
    secondEnd,
    firstEnd,
  );
  if (
    firstSecondStart * firstSecondEnd < 0 &&
    secondFirstStart * secondFirstEnd < 0
  ) {
    return true;
  }
  return (
    (firstSecondStart === 0 &&
      pointOnSegment(secondStart, firstStart, firstEnd)) ||
    (firstSecondEnd === 0 && pointOnSegment(secondEnd, firstStart, firstEnd)) ||
    (secondFirstStart === 0 &&
      pointOnSegment(firstStart, secondStart, secondEnd)) ||
    (secondFirstEnd === 0 && pointOnSegment(firstEnd, secondStart, secondEnd))
  );
};

const pointInLoop = (point: Vec2, loop: readonly Vec2[]): -1 | 0 | 1 => {
  let inside = false;
  for (let index = 0; index < loop.length; index += 1) {
    const start = loop[index]!;
    const end = loop[(index + 1) % loop.length]!;
    if (pointOnSegment(point, start, end)) {
      return 0;
    }
    const crossesHorizontalRay =
      (start[1] > point[1]) !== (end[1] > point[1]);
    if (!crossesHorizontalRay) {
      continue;
    }
    const intersectionU =
      start[0] +
      ((point[1] - start[1]) * (end[0] - start[0])) /
        (end[1] - start[1]);
    if (intersectionU > point[0]) {
      inside = !inside;
    }
  }
  return inside ? 1 : -1;
};

const validateLoop = (loop: readonly Vec2[], label: string): void => {
  if (!Array.isArray(loop) || loop.length < 3) {
    throw new Error(`${label} needs at least three vertices.`);
  }
  for (const point of loop) {
    if (
      !Array.isArray(point) ||
      point.length !== 2 ||
      !point.every(Number.isFinite)
    ) {
      throw new Error(`${label} vertices must be finite [u, v] pairs.`);
    }
  }
  for (let index = 0; index < loop.length; index += 1) {
    if (pointsEqual(loop[index]!, loop[(index + 1) % loop.length]!)) {
      throw new Error(
        `${label} has a zero-length edge. Loop closure is implicit; do not repeat the first vertex.`,
      );
    }
  }
  for (let first = 0; first < loop.length; first += 1) {
    const firstNext = (first + 1) % loop.length;
    for (let second = first + 1; second < loop.length; second += 1) {
      const secondNext = (second + 1) % loop.length;
      const adjacent =
        first === second ||
        firstNext === second ||
        secondNext === first;
      if (adjacent) {
        continue;
      }
      if (
        segmentsIntersect(
          loop[first]!,
          loop[firstNext]!,
          loop[second]!,
          loop[secondNext]!,
        )
      ) {
        throw new Error(`${label} must not self-intersect.`);
      }
    }
  }
  if (Math.abs(signedArea(loop)) <= EPSILON) {
    throw new Error(`${label} must enclose a non-zero area.`);
  }
};

const loopsIntersect = (
  first: readonly Vec2[],
  second: readonly Vec2[],
): boolean => {
  for (let firstIndex = 0; firstIndex < first.length; firstIndex += 1) {
    const firstStart = first[firstIndex]!;
    const firstEnd = first[(firstIndex + 1) % first.length]!;
    for (
      let secondIndex = 0;
      secondIndex < second.length;
      secondIndex += 1
    ) {
      const secondStart = second[secondIndex]!;
      const secondEnd = second[(secondIndex + 1) % second.length]!;
      if (segmentsIntersect(firstStart, firstEnd, secondStart, secondEnd)) {
        return true;
      }
    }
  }
  return false;
};

export const validatePlanarSurfaceBoundary = (
  boundary: PlanarSurfaceBoundary,
): void => {
  if (!boundary || typeof boundary !== "object") {
    throw new Error("Plane boundary must contain an outer loop and hole loops.");
  }
  if (!Array.isArray(boundary.holes)) {
    throw new Error("Plane boundary holes must be an array of loops.");
  }
  validateLoop(boundary.outer, "Plane outer boundary");
  for (let index = 0; index < boundary.holes.length; index += 1) {
    const hole = boundary.holes[index]!;
    const label = `Plane hole ${index + 1}`;
    validateLoop(hole, label);
    if (loopsIntersect(boundary.outer, hole)) {
      throw new Error(`${label} must not touch or cross the outer boundary.`);
    }
    if (pointInLoop(hole[0]!, boundary.outer) !== 1) {
      throw new Error(`${label} must lie strictly inside the outer boundary.`);
    }
    for (let otherIndex = 0; otherIndex < index; otherIndex += 1) {
      const other = boundary.holes[otherIndex]!;
      if (
        loopsIntersect(other, hole) ||
        pointInLoop(hole[0]!, other) >= 0 ||
        pointInLoop(other[0]!, hole) >= 0
      ) {
        throw new Error(
          "Plane holes must not touch, overlap, or contain one another.",
        );
      }
    }
  }
};

export const rectanglePlanarSurfaceBoundary = (
  domain: SurfaceDomain,
): PlanarSurfaceBoundary => ({
  outer: [
    [domain.u[0], domain.v[0]],
    [domain.u[1], domain.v[0]],
    [domain.u[1], domain.v[1]],
    [domain.u[0], domain.v[1]],
  ],
  holes: [],
});

export const planarBoundaryForSurface = (
  surface: Pick<SurfaceState, "domain" | "boundary">,
): PlanarSurfaceBoundary => {
  if (surface.boundary) {
    return structuredClone(surface.boundary);
  }
  return rectanglePlanarSurfaceBoundary(surface.domain);
};

export const planarSurfaceBoundaryDomain = (
  boundary: PlanarSurfaceBoundary,
): SurfaceDomain => {
  let uMinimum = Number.POSITIVE_INFINITY;
  let uMaximum = Number.NEGATIVE_INFINITY;
  let vMinimum = Number.POSITIVE_INFINITY;
  let vMaximum = Number.NEGATIVE_INFINITY;
  for (const [u, v] of boundary.outer) {
    uMinimum = Math.min(uMinimum, u);
    uMaximum = Math.max(uMaximum, u);
    vMinimum = Math.min(vMinimum, v);
    vMaximum = Math.max(vMaximum, v);
  }
  return {
    u: [uMinimum, uMaximum],
    v: [vMinimum, vMaximum],
  };
};

export const normalizedPlanarSurfaceBoundary = (
  boundary: PlanarSurfaceBoundary,
): PlanarSurfaceBoundary => {
  const orient = (loop: readonly Vec2[], counterClockwise: boolean): Vec2[] => {
    const alreadyCounterClockwise = signedArea(loop) > 0;
    const ordered =
      alreadyCounterClockwise === counterClockwise ? loop : [...loop].reverse();
    return ordered.map((point) => [...point] as Vec2);
  };
  return {
    outer: orient(boundary.outer, true),
    holes: boundary.holes.map((hole) => orient(hole, false)),
  };
};

export const triangulatePlanarSurface = (
  boundary: PlanarSurfaceBoundary,
): TriangulatedPlanarSurface => {
  validatePlanarSurfaceBoundary(boundary);
  const normalized = normalizedPlanarSurfaceBoundary(boundary);
  const vertices = [normalized.outer, ...normalized.holes].flat();
  const contour = normalized.outer.map(
    ([u, v]) => new Vector2(u, v),
  );
  const holes = normalized.holes.map((loop) =>
    loop.map(([u, v]) => new Vector2(u, v)),
  );
  const triangles = ShapeUtils.triangulateShape(contour, holes).map(
    (face): [number, number, number] => [face[0]!, face[1]!, face[2]!],
  );
  if (triangles.length === 0) {
    throw new Error("Plane boundary could not be triangulated.");
  }
  return { vertices, triangles };
};

export const pointInPlanarSurface = (
  point: Vec2,
  boundary: PlanarSurfaceBoundary,
): boolean => {
  if (pointInLoop(point, boundary.outer) < 0) {
    return false;
  }
  for (const hole of boundary.holes) {
    if (pointInLoop(point, hole) === 1) {
      return false;
    }
  }
  return true;
};

const closestPointOnSegment = (
  point: Vec2,
  start: Vec2,
  end: Vec2,
): Vec2 => {
  const deltaU = end[0] - start[0];
  const deltaV = end[1] - start[1];
  const lengthSquared = deltaU * deltaU + deltaV * deltaV;
  const rawFraction =
    ((point[0] - start[0]) * deltaU + (point[1] - start[1]) * deltaV) /
    lengthSquared;
  const fraction = Math.min(Math.max(rawFraction, 0), 1);
  return [start[0] + deltaU * fraction, start[1] + deltaV * fraction];
};

export const closestPointInPlanarSurface = (
  point: Vec2,
  boundary: PlanarSurfaceBoundary,
): Vec2 => {
  if (pointInPlanarSurface(point, boundary)) {
    return [...point] as Vec2;
  }
  let closest: Vec2 | undefined;
  let closestDistanceSquared = Number.POSITIVE_INFINITY;
  for (const loop of [boundary.outer, ...boundary.holes]) {
    for (let index = 0; index < loop.length; index += 1) {
      const candidate = closestPointOnSegment(
        point,
        loop[index]!,
        loop[(index + 1) % loop.length]!,
      );
      const distanceSquared =
        (candidate[0] - point[0]) ** 2 +
        (candidate[1] - point[1]) ** 2;
      if (distanceSquared < closestDistanceSquared) {
        closest = candidate;
        closestDistanceSquared = distanceSquared;
      }
    }
  }
  if (!closest) {
    throw new Error("Plane boundary has no usable edges.");
  }
  return closest;
};
