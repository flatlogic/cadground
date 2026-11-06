import type { Vec3 } from "../core/types";

export type PoissonDetail = "draft" | "standard" | "high";

/**
 * `trim` keeps surfaces directly supported by scan points. `close` keeps the
 * Poisson closure inside the selected bounds for a known closed object.
 */
export type PoissonBoundaryMode = "trim" | "close";

export interface PoissonReconstructionControls {
  detail?: PoissonDetail;
  trimStrength?: number;
  boundaryMode?: PoissonBoundaryMode;
  /**
   * World-space padding around the input-point bounds. Omit it to derive a
   * conservative padding from point spacing.
   */
  boundaryPadding?: number;
}

export interface ResolvedPoissonReconstructionControls {
  detail: PoissonDetail;
  trimStrength: number;
  boundaryMode: PoissonBoundaryMode;
  boundaryPadding?: number;
  depth: number;
  targetFaces: number;
}

export interface PoissonBounds {
  min: Vec3;
  max: Vec3;
}

export type PoissonSupportDecision = "accept" | "retry" | "reject";

export interface PoissonSupportReport {
  decision: PoissonSupportDecision;
  accepted: boolean;
  confidence: number;
  reasons: string[];
  sourceBounds: PoissonBounds;
  paddedBounds: PoissonBounds;
  rawBounds: PoissonBounds;
  outputBounds: PoissonBounds;
  bounds: {
    padding: number;
    rawEscapedVertexFraction: number;
    outputEscapedVertexFraction: number;
  };
  density: {
    trimQuantile: number;
    threshold: number;
  };
  support: {
    distance: number;
    rawSupportedFaceFraction: number;
    outputSupportedFaceFraction: number;
  };
  cleanup: {
    afterBoundsFaceCount: number;
    afterDensitySupportFaceCount: number;
    afterComponentFaceCount: number;
    retainedFaceFraction: number;
    componentCountBefore: number;
    componentCountAfter: number;
    removedComponentCount: number;
  };
}

export interface PoissonReconstructionStatistics {
  sourcePointCount: number;
  eligiblePointCount: number;
  inputPointCount: number;
  usablePointCount: number;
  estimatedPointSpacing: number;
  depth: number;
  rawVertexCount: number;
  rawFaceCount: number;
  vertexCount: number;
  faceCount: number;
  boundaryEdgeCount: number;
  nonManifoldEdgeCount: number;
  edgeManifold: boolean;
  vertexManifold: boolean;
  controls: ResolvedPoissonReconstructionControls;
  elapsedSeconds: number;
}

export interface PoissonReconstructionResult {
  method: "screened-poisson";
  vertices: Vec3[];
  faces: [number, number, number][];
  statistics: PoissonReconstructionStatistics;
  supportReport: PoissonSupportReport;
  warnings: string[];
}

export interface PoissonMeshAsset {
  id: string;
  method: "screened-poisson";
  url: string;
  path?: string;
  uri?: string;
  bytes?: number;
  statistics: PoissonReconstructionStatistics;
  /**
   * Optional while older hubs are still serving descriptors. The full mesh
   * asset always contains the report.
   */
  supportReport?: PoissonSupportReport;
  warnings: string[];
}
