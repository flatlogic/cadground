import { Euler, Vector3 } from "three";
import type {
  BsplineSurfaceParameters,
  SpatialVolume,
  SurfaceFrame,
  SurfaceState,
  Vec3,
} from "../core/types";
import { spatialVolumeFromPoints } from "./manualBoundingBox";

const assertFinite = (values: readonly number[], label: string): void => {
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error(`${label} must contain only finite numbers.`);
  }
};

const validateKnotVector = (
  knots: readonly number[],
  controlCount: number,
  degree: number,
  label: string,
): void => {
  if (knots.length !== controlCount + degree + 1) {
    throw new Error(
      `${label} needs ${controlCount + degree + 1} knots for ${controlCount} controls and degree ${degree}.`,
    );
  }
  assertFinite(knots, label);
  for (let index = 1; index < knots.length; index += 1) {
    if (knots[index]! < knots[index - 1]!) {
      throw new Error(`${label} must be nondecreasing.`);
    }
  }
  const minimum = knots[degree]!;
  const maximum = knots[controlCount]!;
  if (!(minimum < maximum)) {
    throw new Error(`${label} has an empty parameter domain.`);
  }
};

export const validateBsplineSurfaceParameters = (
  parameters: BsplineSurfaceParameters,
): void => {
  const uCount = parameters.controlPoints.length;
  const vCount = parameters.controlPoints[0]?.length ?? 0;
  if (uCount < 2 || vCount < 2) {
    throw new Error("A B-spline surface needs at least a 2×2 control grid.");
  }
  if (
    parameters.controlPoints.some((row) => row.length !== vCount)
  ) {
    throw new Error("B-spline control-grid rows must have equal lengths.");
  }
  if (
    !Number.isInteger(parameters.degreeU) ||
    parameters.degreeU < 1 ||
    parameters.degreeU >= uCount ||
    !Number.isInteger(parameters.degreeV) ||
    parameters.degreeV < 1 ||
    parameters.degreeV >= vCount
  ) {
    throw new Error(
      "B-spline degrees must be positive integers smaller than their control counts.",
    );
  }
  for (const row of parameters.controlPoints) {
    for (const point of row) {
      if (point.length !== 3) {
        throw new Error("Every B-spline control point must be XYZ.");
      }
      assertFinite(point, "B-spline control points");
    }
  }
  validateKnotVector(
    parameters.knotsU,
    uCount,
    parameters.degreeU,
    "B-spline U knot vector",
  );
  validateKnotVector(
    parameters.knotsV,
    vCount,
    parameters.degreeV,
    "B-spline V knot vector",
  );
};

const findSpan = (
  parameter: number,
  degree: number,
  knots: readonly number[],
  controlCount: number,
): number => {
  const maximum = knots[controlCount]!;
  if (parameter >= maximum) {
    return controlCount - 1;
  }
  const minimum = knots[degree]!;
  if (parameter <= minimum) {
    return degree;
  }
  let low = degree;
  let high = controlCount;
  let middle = Math.floor((low + high) / 2);
  while (parameter < knots[middle]! || parameter >= knots[middle + 1]!) {
    if (parameter < knots[middle]!) {
      high = middle;
    } else {
      low = middle;
    }
    middle = Math.floor((low + high) / 2);
  }
  return middle;
};

const basisFunctions = (
  span: number,
  parameter: number,
  degree: number,
  knots: readonly number[],
): number[] => {
  const basis = new Array<number>(degree + 1).fill(0);
  const left = new Array<number>(degree + 1).fill(0);
  const right = new Array<number>(degree + 1).fill(0);
  basis[0] = 1;
  for (let order = 1; order <= degree; order += 1) {
    left[order] = parameter - knots[span + 1 - order]!;
    right[order] = knots[span + order]! - parameter;
    let saved = 0;
    for (let index = 0; index < order; index += 1) {
      const denominator = right[index + 1]! + left[order - index]!;
      const contribution = denominator === 0 ? 0 : basis[index]! / denominator;
      basis[index] = saved + right[index + 1]! * contribution;
      saved = left[order - index]! * contribution;
    }
    basis[order] = saved;
  }
  return basis;
};

export const evaluateBsplineSurface = (
  parameters: BsplineSurfaceParameters,
  u: number,
  v: number,
): Vec3 => {
  validateBsplineSurfaceParameters(parameters);
  const uCount = parameters.controlPoints.length;
  const vCount = parameters.controlPoints[0]!.length;
  const uMinimum = parameters.knotsU[parameters.degreeU]!;
  const uMaximum = parameters.knotsU[uCount]!;
  const vMinimum = parameters.knotsV[parameters.degreeV]!;
  const vMaximum = parameters.knotsV[vCount]!;
  const clampedU = Math.min(Math.max(u, uMinimum), uMaximum);
  const clampedV = Math.min(Math.max(v, vMinimum), vMaximum);
  const uSpan = findSpan(
    clampedU,
    parameters.degreeU,
    parameters.knotsU,
    uCount,
  );
  const vSpan = findSpan(
    clampedV,
    parameters.degreeV,
    parameters.knotsV,
    vCount,
  );
  const uBasis = basisFunctions(
    uSpan,
    clampedU,
    parameters.degreeU,
    parameters.knotsU,
  );
  const vBasis = basisFunctions(
    vSpan,
    clampedV,
    parameters.degreeV,
    parameters.knotsV,
  );
  const result: Vec3 = [0, 0, 0];
  for (let uIndex = 0; uIndex <= parameters.degreeU; uIndex += 1) {
    const controlU = uSpan - parameters.degreeU + uIndex;
    for (let vIndex = 0; vIndex <= parameters.degreeV; vIndex += 1) {
      const controlV = vSpan - parameters.degreeV + vIndex;
      const weight = uBasis[uIndex]! * vBasis[vIndex]!;
      const point = parameters.controlPoints[controlU]![controlV]!;
      result[0] += point[0] * weight;
      result[1] += point[1] * weight;
      result[2] += point[2] * weight;
    }
  }
  return result;
};

const transformPoint = (point: Vec3, frame: SurfaceFrame): Vec3 => {
  const rotation = new Euler(
    frame.rotation[0] * Math.PI / 180,
    frame.rotation[1] * Math.PI / 180,
    frame.rotation[2] * Math.PI / 180,
    "XYZ",
  );
  return new Vector3()
    .fromArray(point)
    .applyEuler(rotation)
    .add(new Vector3().fromArray(frame.origin))
    .toArray() as Vec3;
};

export interface BsplineTessellation {
  vertices: Vec3[];
  faces: number[][];
}

export const tessellateBsplineSurface = (
  surface: Pick<SurfaceState, "frame" | "parameters" | "domain">,
  uSegments = 32,
  vSegments = 32,
): BsplineTessellation => {
  const parameters = surface.parameters as BsplineSurfaceParameters;
  validateBsplineSurfaceParameters(parameters);
  if (!Number.isInteger(uSegments) || uSegments < 1) {
    throw new Error("B-spline U tessellation segments must be positive.");
  }
  if (!Number.isInteger(vSegments) || vSegments < 1) {
    throw new Error("B-spline V tessellation segments must be positive.");
  }
  const vertices: Vec3[] = [];
  const faces: number[][] = [];
  for (let uIndex = 0; uIndex <= uSegments; uIndex += 1) {
    const u =
      surface.domain.u[0] +
      (surface.domain.u[1] - surface.domain.u[0]) *
        (uIndex / uSegments);
    for (let vIndex = 0; vIndex <= vSegments; vIndex += 1) {
      const v =
        surface.domain.v[0] +
        (surface.domain.v[1] - surface.domain.v[0]) *
          (vIndex / vSegments);
      vertices.push(
        transformPoint(evaluateBsplineSurface(parameters, u, v), surface.frame),
      );
    }
  }
  const rowLength = vSegments + 1;
  for (let uIndex = 0; uIndex < uSegments; uIndex += 1) {
    for (let vIndex = 0; vIndex < vSegments; vIndex += 1) {
      const lowerLeft = uIndex * rowLength + vIndex;
      const upperLeft = (uIndex + 1) * rowLength + vIndex;
      faces.push([
        lowerLeft,
        upperLeft,
        upperLeft + 1,
        lowerLeft + 1,
      ]);
    }
  }
  return { vertices, faces };
};

export const bsplineSurfaceVolume = (
  surface: Pick<SurfaceState, "frame" | "parameters" | "domain">,
): SpatialVolume => {
  const parameters = surface.parameters as BsplineSurfaceParameters;
  const tessellation = tessellateBsplineSurface(
    surface,
    Math.max(16, parameters.controlPoints.length * 4),
    Math.max(16, parameters.controlPoints[0]!.length * 4),
  );
  const volume = spatialVolumeFromPoints(tessellation.vertices);
  if (!volume) {
    throw new Error("B-spline surface produced no finite geometry volume.");
  }
  return volume;
};
