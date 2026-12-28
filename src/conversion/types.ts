import type { PointCloudTransform } from "../clouds/loadPointCloud";

export type PointCloudSourceFormat =
  | "PCD"
  | "PLY"
  | "GLB"
  | "E57"
  | "LAS"
  | "LAZ"
  | "REALWORKS"
  | "ARCHIVE"
  | "UNKNOWN";

export const MAX_POINT_CLOUD_UPLOAD_BYTES = 1024 * 1024 * 1024;

export type ConversionStatus = "ready" | "preserved-only" | "failed";

export type Vec3Tuple = [number, number, number];

export interface ConversionBounds {
  min: Vec3Tuple;
  max: Vec3Tuple;
}

export interface PreservedSourceFile {
  path: string;
  byteLength: number;
  sha256: string;
  role: "primary" | "project-sidecar";
}

export interface ConversionDimension {
  sourceName: string;
  previewName?: string;
  scalarType?: string;
  byteSize?: number;
  preservedInPreview: boolean;
  note?: string;
}

export interface PreviewCoordinateTransform {
  localized: boolean;
  sourceOrigin: Vec3Tuple;
  sourceFromPreview: {
    scale: Vec3Tuple;
    translation: Vec3Tuple;
  };
}

export interface PointCloudPreviewArtifact {
  path: string;
  name: string;
  format: "PCD" | "PLY" | "GLB" | "COPC";
  byteLength: number;
  sha256: string;
  pointCount: number;
  sourcePointCount?: number;
  sampled: boolean;
  sampleStep: number;
  dimensions: ConversionDimension[];
  coordinateTransform?: PreviewCoordinateTransform;
}

export interface ConversionBackend {
  name: "passthrough" | "pdal" | "e57-js" | "preservation-only";
  version?: string;
  notes?: string[];
}

export interface PointCloudConversionManifest {
  schemaVersion: 1;
  createdAt: string;
  status: ConversionStatus;
  source: {
    name: string;
    format: PointCloudSourceFormat;
    byteLength: number;
    sha256: string;
    files: PreservedSourceFile[];
    authoritative: true;
  };
  backend: ConversionBackend;
  inspection: {
    pointCount?: number;
    scanCount?: number;
    imageCount?: number;
    dimensions: ConversionDimension[];
    bounds?: ConversionBounds;
    metadata: Record<string, unknown>;
  };
  preview?: PointCloudPreviewArtifact;
  extractedArtifacts: Array<{
    path: string;
    kind: "embedded-image";
    byteLength: number;
    sha256: string;
    metadata?: Record<string, unknown>;
  }>;
  preservation: {
    sourceBytesCopiedVerbatim: true;
    sourceIsAuthoritative: true;
    previewIsDerived: boolean;
  };
  warnings: string[];
  losses: string[];
}

export interface PointCloudConversionResult {
  outputDirectory: string;
  manifestPath: string;
  manifest: PointCloudConversionManifest;
  previewPath?: string;
  previewName?: string;
}

export interface PointCloudConversionCatalogEntry {
  id: string;
  createdAt: string;
  status: ConversionStatus;
  source: {
    name: string;
    format: PointCloudSourceFormat;
    byteLength: number;
  };
  preview?: {
    name: string;
    format: PointCloudPreviewArtifact["format"];
    byteLength: number;
    pointCount: number;
    sourcePointCount?: number;
    sampled: boolean;
    sampleStep: number;
    coordinateTransform?: PreviewCoordinateTransform;
  };
  previewUrl?: string;
  projectDemo?: {
    demoId: string;
    name: string;
    meshUrl?: string;
    pointCloudUrl: string;
    transform?: PointCloudTransform;
  };
  manifestUrl: string;
  warnings: string[];
  losses: string[];
}

export interface ConvertPointCloudOptions {
  inputPath: string;
  outputDirectory: string;
  maxPreviewPoints?: number;
  localizePreview?: boolean;
  sourceStrategy?: "copy" | "move" | "link";
  pdalPath?: string | null;
  onProgress?: (message: string) => void;
}

export interface ConversionCapabilities {
  formats: Record<
    PointCloudSourceFormat,
    {
      preview: boolean;
      preservation: boolean;
      backend: string;
      reason?: string;
    }
  >;
  pdal?: {
    path: string;
    version: string;
    drivers: string[];
  };
  e57: {
    available: boolean;
    backend: "e57-js";
  };
}
