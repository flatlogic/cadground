import { Vector3, type BufferGeometry } from "three";
import { regionElements, regionMembershipCounts, validateRegionMembership, validateRegionOwnership, meshTopologyKey } from "../geometry/regionMembership";
import { triangleHasArea } from "../geometry/triangleDistance";
import { modelRotation } from "../geometry/modelRotation";
import { isProjectModelPath } from "../uploadPolicy";
import { DroneCamera } from "./DroneCamera";
import type {
  CadgroundCommand,
  CadgroundSnapshot,
  CameraPictureOptions,
  DroneFocusState,
  DroneSnapshot,
  DroneState,
  FitEvaluationResult,
  FocusBounds,
  ImportedModelPart,
  ImportedModelSource,
  MeshReconstructionProvenance,
  MeshState,
  ObjectRepresentation,
  PlanarSurfaceBoundary,
  PointRegionMembership,
  PointRegionMode,
  PointRegionPatch,
  PointRegionState,
  RenderedCameraCapture,
  SceneObjectState,
  SceneVisibilityState,
  ShapeKind,
  ShapeParameters,
  ShapeState,
  SpatialVolume,
  SurfaceDomain,
  SurfaceFrame,
  SurfaceKind,
  SurfaceParameters,
  SurfaceState,
  Vec3,
  ViewportMode,
} from "./types";
import {
  normalizeSpatialVolume,
  spatialVolumeCorners,
  spatialVolumesEqual,
  validateSpatialVolume,
} from "../geometry/spatialVolume";
import { unionGeometryVolumes } from "../geometry/bounds";
import {
  validateBsplineSurfaceParameters,
} from "../geometry/bsplineSurface";
import {
  planarSurfaceBoundaryDomain,
  validatePlanarSurfaceBoundary,
} from "../geometry/planarSurface";

const volumeFromLegacyBounds = (bounds: FocusBounds): SpatialVolume => ({
  kind: "obb",
  center: [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  halfExtents: [
    Math.max((bounds.max[0] - bounds.min[0]) / 2, 1e-6),
    Math.max((bounds.max[1] - bounds.min[1]) / 2, 1e-6),
    Math.max((bounds.max[2] - bounds.min[2]) / 2, 1e-6),
  ],
});

type Listener = (snapshot: CadgroundSnapshot) => void;

const cloneShape = (shape: ShapeState): ShapeState => ({
  ...shape,
  position: [...shape.position] as Vec3,
  rotation: shape.rotation
    ? ([...shape.rotation] as Vec3)
    : undefined,
  parameters: structuredClone(shape.parameters),
  color: shape.color ?? "#ff8c32",
  visible: shape.visible ?? true,
  cut: shape.cut ? { ...shape.cut } : undefined,
  construction: shape.construction
    ? structuredClone(shape.construction)
    : undefined,
});

const cloneSurface = (surface: SurfaceState): SurfaceState => ({
  ...structuredClone(surface),
  color: surface.color ?? "#1595ad",
  visible: surface.visible ?? true,
});

const cloneMesh = (mesh: MeshState): MeshState => {
  const reference =
    mesh.reference === true ||
    mesh.name.startsWith("Experimental Poisson ·") ||
    mesh.name.startsWith("Poisson scene reference ·");
  return {
    ...structuredClone(mesh),
    color: mesh.color ?? "#1689a2",
    visible: mesh.visible ?? true,
    ...(reference ? { reference: true } : {}),
  };
};

const cloneObject = (object: SceneObjectState): SceneObjectState => {
  const legacy = object as SceneObjectState & { bounds?: FocusBounds };
  const planningVolume = legacy.planningVolume
    ? normalizeSpatialVolume(legacy.planningVolume)
    : legacy.bounds
      ? volumeFromLegacyBounds(legacy.bounds)
      : undefined;
  const clone = structuredClone(legacy) as SceneObjectState & {
    bounds?: FocusBounds;
  };
  delete clone.bounds;
  if (planningVolume) {
    clone.planningVolume = planningVolume;
  }
  const legacyExtraction = clone.surfaceExtraction as
    | (SceneObjectState["surfaceExtraction"] & {
        coloredImages?: string[];
      })
    | undefined;
  if (legacyExtraction && !Array.isArray(legacyExtraction.pictures)) {
    legacyExtraction.pictures = (legacyExtraction.coloredImages ?? []).map(
      (coloredImagePath, index) => ({
        pictureId:
          clone.discoveryPictureIds?.[index] ??
          clone.discoveryPictureIds?.at(-1) ??
          `legacy-picture-${index + 1}`,
        maskImagePath: coloredImagePath,
        coloredImagePath,
        pointIds: [...legacyExtraction.pointIds],
      }),
    );
  }
  if (legacyExtraction) {
    delete legacyExtraction.coloredImages;
  }
  return clone;
};

const cloneRegion = (region: PointRegionState): PointRegionState => {
  const legacy = region as PointRegionState & {
    pointCount?: number;
    volume?: SpatialVolume;
  };
  const {
    pointCount: legacyPointCount,
    ...withoutLegacyPointCount
  } = legacy;
  const volume = normalizeSpatialVolume(legacy.volume);
  return {
    ...structuredClone(withoutLegacyPointCount),
    volume,
    sourcePointCount:
      legacy.sourcePointCount ?? legacyPointCount ?? 0,
    eligiblePointCount:
      legacy.eligiblePointCount ?? legacyPointCount ?? 0,
    mode: region.mode ?? "inspect",
  };
};

const cloneFocus = (
  focus?: DroneFocusState,
): DroneFocusState | undefined => {
  if (!focus) {
    return undefined;
  }
  const volume = normalizeSpatialVolume(focus.volume);
  const clone = structuredClone(focus) as DroneFocusState & {
    bounds?: FocusBounds;
  };
  delete clone.bounds;
  clone.volume = volume;
  return clone;
};

const DEFAULT_VISIBILITY: SceneVisibilityState = {
  sourceMesh: false,
  pointCloud: true,
  cad: true,
  residualHeatmap: false,
};

const DEFAULT_CAMERA_POSITION: Vec3 = [5, -6, 5];
const DEFAULT_CAMERA_TARGET: Vec3 = [0, 0, 2];

interface DroneRecord {
  id: string;
  name: string;
  camera: DroneCamera;
  focus?: DroneFocusState;
}

export class CadgroundEngine {
  private readonly drones = new Map<string, DroneRecord>();
  private readonly shapes = new Map<string, ShapeState>();
  private readonly surfaces = new Map<string, SurfaceState>();
  private readonly meshes = new Map<string, MeshState>();
  private readonly objects = new Map<string, SceneObjectState>();
  private readonly regions = new Map<string, PointRegionState>();
  private readonly listeners = new Set<Listener>();
  private readonly snapshotVertices = new WeakMap<
    MeshState["vertices"],
    MeshState["vertices"]
  >();
  private readonly snapshotFaces = new WeakMap<
    MeshState["faces"],
    MeshState["faces"]
  >();
  private nextShapeId = 1;
  private nextSurfaceId = 1;
  private nextMeshId = 1;
  private nextMergedObjectId = 1;
  private nextImportedObjectId = 1;
  private nextRegionId = 1;
  private nextDroneId = 2;
  private selectedDroneId = "drone-1";
  private viewportMode: ViewportMode = "overview";
  private modelRevision = 0;
  private visibility: SceneVisibilityState = structuredClone(DEFAULT_VISIBILITY);
  private fitEvaluation?: FitEvaluationResult;
  private selectedObjectId?: string;
  private restoring = false;
  private captureHandler?: (
    droneId: string,
    options: CameraPictureOptions,
  ) => RenderedCameraCapture | Promise<RenderedCameraCapture>;

  constructor(private sourceGeometry: BufferGeometry | null = null) {
    this.drones.set(
      this.selectedDroneId,
      this.createDroneRecord(this.selectedDroneId, "Drone 01"),
    );
  }

  get camera(): DroneCamera {
    return this.requireDroneRecord(this.selectedDroneId).camera;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  snapshot(): CadgroundSnapshot {
    return {
      camera: this.camera.snapshot(),
      drones: [...this.drones.values()].map((drone) =>
        this.cloneDrone(drone),
      ),
      selectedDroneId: this.selectedDroneId,
      viewportMode: this.viewportMode,
      modelRevision: this.modelRevision,
      visibility: structuredClone(this.visibility),
      shapes: [...this.shapes.values()].map(cloneShape),
      surfaces: [...this.surfaces.values()].map(cloneSurface),
      meshes: [...this.meshes.values()].map((mesh) =>
        this.snapshotMesh(mesh),
      ),
      objects: [...this.objects.values()].map(cloneObject),
      regions: [...this.regions.values()].map(cloneRegion),
      fitEvaluation: this.fitEvaluation
        ? structuredClone(this.fitEvaluation)
        : undefined,
      selectedObjectId: this.selectedObjectId,
    };
  }

  restore(snapshot: CadgroundSnapshot, sourceGeometry = this.sourceGeometry): CadgroundSnapshot {
    const restoredDrones = new Map<string, DroneRecord>();
    let nextDroneId = 1;
    const droneCandidates =
      snapshot.drones && snapshot.drones.length > 0
        ? snapshot.drones
        : [
            {
              id: "drone-1",
              name: "Drone 01",
              camera: snapshot.camera,
            },
          ];
    for (const candidate of droneCandidates) {
      if (!candidate.id.trim()) {
        throw new Error("Drone IDs cannot be empty.");
      }
      if (restoredDrones.has(candidate.id)) {
        throw new Error(`Duplicate drone ID: ${candidate.id}`);
      }
      const name = candidate.name.trim();
      if (!name) {
        throw new Error(`Drone ${candidate.id} must have a name.`);
      }
      const record = this.createDroneRecord(
        candidate.id,
        name,
        candidate.camera,
        candidate.focus,
      );
      restoredDrones.set(candidate.id, record);
      const match = /^drone-(\d+)$/.exec(candidate.id);
      if (match?.[1]) {
        nextDroneId = Math.max(nextDroneId, Number(match[1]) + 1);
      }
    }
    const restoredSelectedDroneId =
      snapshot.selectedDroneId && restoredDrones.has(snapshot.selectedDroneId)
        ? snapshot.selectedDroneId
        : restoredDrones.keys().next().value;
    if (!restoredSelectedDroneId) {
      throw new Error("A scene must contain at least one drone.");
    }
    const restoredViewportMode = snapshot.viewportMode ?? "overview";
    if (
      restoredViewportMode !== "overview" &&
      restoredViewportMode !== "drone"
    ) {
      throw new Error(`Unknown viewport mode: ${restoredViewportMode}`);
    }

    const restoredShapes = new Map<string, ShapeState>();
    const restoredSurfaces = new Map<string, SurfaceState>();
    const restoredMeshes = new Map<string, MeshState>();
    const restoredObjects = new Map<string, SceneObjectState>();
    const restoredRegions = new Map<string, PointRegionState>();
    let nextShapeId = 1;
    let nextSurfaceId = 1;
    let nextMeshId = 1;
    let nextMergedObjectId = 1;
    let nextImportedObjectId = 1;
    let nextRegionId = 1;

    for (const candidate of snapshot.shapes) {
      if (restoredShapes.has(candidate.id)) {
        throw new Error(`Duplicate shape ID: ${candidate.id}`);
      }
      const normalized = cloneShape(candidate);
      this.validateParameters(normalized.kind, normalized.parameters);
      this.validateShapeRotation(
        normalized.kind,
        normalized.rotation,
      );
      this.validateShapeConstruction(normalized);
      this.validateObjectAppearance(normalized);
      this.assertFinite(normalized.position);
      if (normalized.cut) {
        this.assertFinite([normalized.cut.z]);
      }

      restoredShapes.set(candidate.id, normalized);
      const match = /^shape-(\d+)$/.exec(candidate.id);
      if (match?.[1]) {
        nextShapeId = Math.max(nextShapeId, Number(match[1]) + 1);
      }
    }

    for (const candidate of snapshot.surfaces ?? []) {
      if (restoredSurfaces.has(candidate.id)) {
        throw new Error(`Duplicate surface ID: ${candidate.id}`);
      }
      const normalized = cloneSurface(candidate);
      this.validateSurface(normalized);
      restoredSurfaces.set(candidate.id, normalized);
      const match = /^surface-(\d+)$/.exec(candidate.id);
      if (match?.[1]) {
        nextSurfaceId = Math.max(nextSurfaceId, Number(match[1]) + 1);
      }
    }

    for (const candidate of snapshot.meshes ?? []) {
      if (restoredMeshes.has(candidate.id)) {
        throw new Error(`Duplicate mesh ID: ${candidate.id}`);
      }
      const normalized = cloneMesh(candidate);
      this.validateMesh(normalized);
      restoredMeshes.set(candidate.id, normalized);
      const match = /^mesh-(\d+)$/.exec(candidate.id);
      if (match?.[1]) {
        nextMeshId = Math.max(nextMeshId, Number(match[1]) + 1);
      }
    }

    const entityIds = new Set([
      ...restoredShapes.keys(),
      ...restoredSurfaces.keys(),
      ...restoredMeshes.keys(),
    ]);
    for (const candidate of snapshot.objects ?? []) {
      if (restoredObjects.has(candidate.id)) {
        throw new Error(`Duplicate scene object ID: ${candidate.id}`);
      }
      const normalized = cloneObject(candidate);
      restoredObjects.set(candidate.id, normalized);
      const match = /^object-group-(\d+)$/.exec(candidate.id);
      if (match?.[1]) {
        nextMergedObjectId = Math.max(
          nextMergedObjectId,
          Number(match[1]) + 1,
        );
      }
      const importedMatch = /^imported-model-(\d+)$/.exec(candidate.id);
      if (importedMatch?.[1]) {
        nextImportedObjectId = Math.max(
          nextImportedObjectId,
          Number(importedMatch[1]) + 1,
        );
      }
    }

    for (const candidate of snapshot.regions ?? []) {
      if (restoredRegions.has(candidate.id)) {
        throw new Error(`Duplicate point-region ID: ${candidate.id}`);
      }
      const normalized = cloneRegion(candidate);
      this.validateRegion(normalized);
      restoredRegions.set(candidate.id, normalized);
      const match = /^region-(\d+)$/.exec(candidate.id);
      if (match?.[1]) {
        nextRegionId = Math.max(nextRegionId, Number(match[1]) + 1);
      }
    }

    this.validateRegionComponents([...restoredRegions.values()], restoredMeshes, entityIds);
    for (const drone of restoredDrones.values()) {
      if (!drone.focus) {
        continue;
      }
      this.validateFocus(
        drone.focus,
        entityIds,
        new Set(restoredObjects.keys()),
        restoredRegions,
      );
    }
    this.validateObjects(
      restoredObjects,
      entityIds,
      restoredRegions,
      restoredDrones,
      sourceGeometry,
    );

    const restoredSelection = snapshot.selectedObjectId;
    if (
      restoredSelection &&
      restoredSelection !== "point-cloud" &&
      !restoredShapes.has(restoredSelection) &&
      !restoredSurfaces.has(restoredSelection) &&
      !restoredMeshes.has(restoredSelection) &&
      !restoredObjects.has(restoredSelection) &&
      !restoredRegions.has(restoredSelection)
    ) {
      throw new Error(`Unknown selected object: ${restoredSelection}`);
    }

    this.restoring = true;
    try {
      this.sourceGeometry = sourceGeometry;
      this.drones.clear();
      for (const [id, drone] of restoredDrones) {
        this.drones.set(id, drone);
      }
      this.selectedDroneId = restoredSelectedDroneId;
      this.nextDroneId = nextDroneId;
      this.viewportMode = restoredViewportMode;
      this.shapes.clear();
      for (const [id, shape] of restoredShapes) {
        this.shapes.set(id, shape);
      }
      this.surfaces.clear();
      for (const [id, surface] of restoredSurfaces) {
        this.surfaces.set(id, surface);
      }
      this.meshes.clear();
      for (const [id, mesh] of restoredMeshes) {
        this.meshes.set(id, mesh);
      }
      this.objects.clear();
      for (const [id, object] of restoredObjects) {
        this.objects.set(id, object);
      }
      this.regions.clear();
      for (const [id, region] of restoredRegions) {
        this.regions.set(id, region);
      }
      this.nextShapeId = nextShapeId;
      this.nextSurfaceId = nextSurfaceId;
      this.nextMeshId = nextMeshId;
      this.nextMergedObjectId = nextMergedObjectId;
      this.nextImportedObjectId = nextImportedObjectId;
      this.nextRegionId = nextRegionId;
      this.modelRevision = snapshot.modelRevision ?? 0;
      this.visibility = this.validateVisibility(
        snapshot.visibility ?? DEFAULT_VISIBILITY,
      );
      this.fitEvaluation =
        snapshot.fitEvaluation?.modelRevision === this.modelRevision
        ? structuredClone(snapshot.fitEvaluation)
        : undefined;
      this.selectedObjectId = restoredSelection;
    } finally {
      this.restoring = false;
    }
    this.emit();
    return this.snapshot();
  }

  setCameraCaptureHandler(
    handler: (
      droneId: string,
      options: CameraPictureOptions,
    ) => RenderedCameraCapture | Promise<RenderedCameraCapture>,
  ): void {
    this.captureHandler = handler;
    for (const drone of this.drones.values()) {
      this.attachCaptureHandler(drone);
    }
  }

  getDrone(id: string = this.selectedDroneId): DroneState {
    return this.cloneDrone(this.requireDroneRecord(id));
  }

  takePicture(
    options: CameraPictureOptions = {},
    id: string = this.selectedDroneId,
  ): Promise<RenderedCameraCapture> {
    return this.cameraFor(id).takePicture(options);
  }

  resetCamera(id: string = this.selectedDroneId): DroneSnapshot {
    const drone = this.requireDroneRecord(id);
    delete drone.focus;
    this.clearFocusedFit(id);
    return drone.camera.reset();
  }

  spawnDrone(name?: string): DroneState {
    const sequence = this.nextDroneId++;
    const id = `drone-${sequence}`;
    const resolvedName =
      name?.trim() || `Drone ${String(sequence).padStart(2, "0")}`;
    const drone = this.createDroneRecord(
      id,
      resolvedName,
      this.camera.snapshot(),
    );
    this.drones.set(id, drone);
    this.selectedDroneId = id;
    this.emit();
    return this.cloneDrone(drone);
  }

  selectDrone(id: string): DroneState {
    const drone = this.requireDroneRecord(id);
    if (id !== this.selectedDroneId) {
      this.selectedDroneId = id;
      this.emit();
    }
    return this.cloneDrone(drone);
  }

  deleteDrone(id: string): DroneState {
    this.requireDroneRecord(id);
    if (this.drones.size === 1) {
      throw new Error("CADground must keep at least one drone.");
    }
    this.clearFocusedFit(id);
    this.drones.delete(id);
    for (const [objectId, current] of this.objects) {
      if (current.assignedDroneId !== id) {
        continue;
      }
      const object = cloneObject(current);
      delete object.assignedDroneId;
      this.objects.set(objectId, object);
    }
    if (this.selectedDroneId === id) {
      this.selectedDroneId = this.drones.keys().next().value!;
    }
    this.emit();
    return this.getDrone();
  }

  setDroneFocus(
    id: string = this.selectedDroneId,
    request: {
      regionId?: string;
      volume?: SpatialVolume;
      objectIds?: string[];
    },
  ): DroneState {
    const drone = this.requireDroneRecord(id);
    if (request.regionId && request.volume) {
      throw new Error("Provide either a point-region ID or inline volume, not both.");
    }
    const region = request.regionId
      ? this.requireRegion(request.regionId)
      : undefined;
    if (region?.mode === "exclude") {
      throw new Error(
        "Excluded noise regions cannot be used as reconstruction focus.",
      );
    }
    const volume = normalizeSpatialVolume(
      region?.volume ?? request.volume ??
        (() => {
          throw new Error(
            "Focus requires exactly one spatial source: regionId or inline volume.",
          );
        })(),
    );
    const objectIds =
      request.objectIds === undefined
        ? undefined
        : [...new Set(request.objectIds)];
    const focus: DroneFocusState = {
      volume,
      regionId: region?.id,
      objectIds,
    };
    this.validateFocus(
      focus,
      new Set([
        ...this.shapes.keys(),
        ...this.surfaces.keys(),
        ...this.meshes.keys(),
      ]),
      new Set(this.objects.keys()),
      this.regions,
    );
    const focusChanged =
      JSON.stringify(drone.focus) !== JSON.stringify(focus);
    if (focusChanged) {
      drone.focus = focus;
      this.clearFocusedFit(id);
    }
    drone.camera.framePoints(spatialVolumeCorners(focus.volume));
    return this.cloneDrone(drone);
  }

  clearDroneFocus(id: string = this.selectedDroneId): DroneState {
    const drone = this.requireDroneRecord(id);
    if (!drone.focus) {
      return this.cloneDrone(drone);
    }
    delete drone.focus;
    this.clearFocusedFit(id);
    this.emit();
    return this.cloneDrone(drone);
  }

  setViewportMode(mode: ViewportMode): ViewportMode {
    if (mode !== "overview" && mode !== "drone") {
      throw new Error(`Unknown viewport mode: ${mode}`);
    }
    if (this.viewportMode !== mode) {
      this.viewportMode = mode;
      this.emit();
    }
    return this.viewportMode;
  }

  addShape(
    kind: ShapeKind,
    patch: {
      position?: Vec3;
      rotation?: Vec3;
      parameters?: ShapeParameters;
      construction?: ShapeState["construction"];
    } = {},
  ): ShapeState {
    const id = `shape-${this.nextShapeId++}`;
    const shape = this.defaultShape(id, kind);
    if (patch.position) {
      this.assertFinite(patch.position);
      shape.position = [...patch.position] as Vec3;
    }
    if (patch.parameters) {
      this.validateParameters(kind, patch.parameters);
      shape.parameters = structuredClone(patch.parameters);
    }
    if (patch.rotation) {
      this.validateShapeRotation(kind, patch.rotation);
      shape.rotation = [...patch.rotation] as Vec3;
    }
    if (patch.construction) {
      shape.construction = structuredClone(patch.construction);
      this.validateShapeConstruction(shape);
    }
    this.shapes.set(id, shape);
    this.touchModel();
    this.emit();
    return cloneShape(shape);
  }

  updateShape(
    id: string,
    patch: {
      position?: Vec3;
      rotation?: Vec3;
      parameters?: ShapeParameters;
    },
  ): ShapeState {
    const shape = this.requireShape(id);

    if (patch.position) {
      this.assertFinite(patch.position);
      shape.position = [...patch.position] as Vec3;
    }
    if (patch.parameters) {
      this.validateParameters(shape.kind, patch.parameters);
      shape.parameters = structuredClone(patch.parameters);
    }
    if (patch.rotation) {
      this.validateShapeRotation(shape.kind, patch.rotation);
      shape.rotation = [...patch.rotation] as Vec3;
    }

    this.touchModel();
    this.emit();
    return cloneShape(shape);
  }

  deleteShape(id: string): void {
    this.assertComponentNotMarked(id);
    this.requireShape(id);
    this.shapes.delete(id);
    this.unlinkComponent(id);
    this.pruneFocusObjectReferences();
    if (this.selectedObjectId === id) {
      this.selectedObjectId = undefined;
    }
    this.touchModel();
    this.emit();
  }

  cutShape(
    id: string,
    cut: { z: number; keep: "above" | "below" },
  ): ShapeState {
    const shape = this.requireShape(id);
    this.assertFinite([cut.z]);
    shape.cut = { ...cut };
    this.touchModel();
    this.emit();
    return cloneShape(shape);
  }

  clearShapeCut(id: string): ShapeState {
    const shape = this.requireShape(id);
    delete shape.cut;
    this.touchModel();
    this.emit();
    return cloneShape(shape);
  }

  addSurface(
    kind: SurfaceKind,
    patch: {
      name?: string;
      frame?: Partial<SurfaceFrame>;
      parameters?: SurfaceParameters;
      domain?: SurfaceDomain;
      boundary?: PlanarSurfaceBoundary;
      construction?: SurfaceState["construction"];
      reconstruction?: SurfaceState["reconstruction"];
    } = {},
  ): SurfaceState {
    const id = `surface-${this.nextSurfaceId++}`;
    const surface = this.defaultSurface(id, kind);
    if (patch.name !== undefined) {
      surface.name = patch.name.trim();
      this.validateObjectAppearance(surface);
    }
    if (patch.frame) {
      surface.frame = this.mergeSurfaceFrame(surface.frame, patch.frame);
    }
    if (patch.parameters) {
      surface.parameters = structuredClone(patch.parameters);
    }
    if (patch.domain) {
      surface.domain = structuredClone(patch.domain);
    }
    if (patch.boundary) {
      if (patch.domain) {
        throw new Error(
          "Provide either a rectangular surface domain or a planar boundary, not both.",
        );
      }
      validatePlanarSurfaceBoundary(patch.boundary);
      surface.boundary = structuredClone(patch.boundary);
      surface.domain = planarSurfaceBoundaryDomain(surface.boundary);
    }
    if (patch.construction) {
      surface.construction = structuredClone(patch.construction);
    }
    if (patch.reconstruction) {
      surface.reconstruction = structuredClone(patch.reconstruction);
    }
    this.validateSurface(surface);
    this.surfaces.set(id, surface);
    this.touchModel();
    this.emit();
    return cloneSurface(surface);
  }

  updateSurface(
    id: string,
    patch: {
      frame?: Partial<SurfaceFrame>;
      parameters?: SurfaceParameters;
    },
  ): SurfaceState {
    const surface = this.requireSurface(id);
    const updated = cloneSurface(surface);
    if (patch.frame) {
      updated.frame = this.mergeSurfaceFrame(updated.frame, patch.frame);
    }
    if (patch.parameters) {
      updated.parameters = structuredClone(patch.parameters);
    }
    this.validateSurface(updated);
    this.surfaces.set(id, updated);
    this.touchModel();
    this.emit();
    return cloneSurface(updated);
  }

  trimSurface(
    id: string,
    trim:
      | SurfaceDomain
      | {
          domain?: SurfaceDomain;
          boundary?: PlanarSurfaceBoundary;
        },
  ): SurfaceState {
    const surface = cloneSurface(this.requireSurface(id));
    const rectangularDomain = "u" in trim ? trim : trim.domain;
    const boundary = "u" in trim ? undefined : trim.boundary;
    if ((rectangularDomain === undefined) === (boundary === undefined)) {
      throw new Error(
        "Provide exactly one rectangular surface domain or planar boundary.",
      );
    }
    if (boundary) {
      if (surface.kind !== "plane") {
        throw new Error("Only plane surfaces support boundary loops and holes.");
      }
      validatePlanarSurfaceBoundary(boundary);
      surface.boundary = structuredClone(boundary);
      surface.domain = planarSurfaceBoundaryDomain(surface.boundary);
    } else {
      surface.domain = structuredClone(rectangularDomain!);
      delete surface.boundary;
    }
    this.validateSurface(surface);
    this.surfaces.set(id, surface);
    this.touchModel();
    this.emit();
    return cloneSurface(surface);
  }

  deleteSurface(id: string): void {
    this.assertComponentNotMarked(id);
    this.requireSurface(id);
    this.surfaces.delete(id);
    this.unlinkComponent(id);
    this.pruneFocusObjectReferences();
    if (this.selectedObjectId === id) {
      this.selectedObjectId = undefined;
    }
    this.touchModel();
    this.emit();
  }

  addMesh(
    vertices: Vec3[],
    faces: number[][],
    name?: string,
    reference = false,
    reconstruction?: MeshReconstructionProvenance,
  ): MeshState {
    const id = `mesh-${this.nextMeshId++}`;
    const mesh: MeshState = {
      id,
      name: name?.trim() || `Mesh ${this.nextMeshId - 1}`,
      vertices: structuredClone(vertices),
      faces: structuredClone(faces),
      color: "#1689a2",
      visible: true,
      ...(reference ? { reference: true } : {}),
      ...(!reference || reconstruction
        ? {
            reconstruction: structuredClone(
              reconstruction ?? {
                method: "manual",
                scope: "local",
              },
            ),
          }
        : {}),
    };
    this.validateMesh(mesh);
    this.meshes.set(id, mesh);
    if (!mesh.reference) {
      this.touchModel();
    }
    this.emit();
    return cloneMesh(mesh);
  }

  addImportedModel(input: {
    name: string;
    parts: ImportedModelPart[];
    source: ImportedModelSource;
  }): {
    object: SceneObjectState;
    components: MeshState[];
  } {
    const name = input.name.trim();
    if (!name) {
      throw new Error("Imported model name cannot be empty.");
    }
    if (input.parts.length === 0) {
      throw new Error("An imported model requires at least one mesh part.");
    }

    const firstMeshId = this.nextMeshId;
    const components = input.parts.map((part, index): MeshState => {
      const partName = part.name.trim() || `Part ${index + 1}`;
      const mesh: MeshState = {
        id: `mesh-${firstMeshId + index}`,
        name: partName.slice(0, 120),
        ...(part.ifc && { ifc: structuredClone(part.ifc) }),
        vertices: structuredClone(part.vertices),
        faces: structuredClone(part.faces),
        color: part.color ?? "#aeb8c4",
        visible: true,
        reconstruction: {
          method: "imported",
          scope: "local",
        },
      };
      this.validateMesh(mesh);
      return mesh;
    });

    let objectSequence = this.nextImportedObjectId;
    let objectId = `imported-model-${objectSequence}`;
    while (
      this.objects.has(objectId) ||
      this.hasCadComponent(objectId) ||
      this.regions.has(objectId)
    ) {
      objectSequence += 1;
      objectId = `imported-model-${objectSequence}`;
    }

    const minimum: Vec3 = [Infinity, Infinity, Infinity];
    const maximum: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const component of components) {
      for (const vertex of component.vertices) {
        for (let axis = 0; axis < 3; axis += 1) {
          minimum[axis] = Math.min(minimum[axis]!, vertex[axis]!);
          maximum[axis] = Math.max(maximum[axis]!, vertex[axis]!);
        }
      }
    }
    const center: Vec3 = [
      (minimum[0] + maximum[0]) / 2,
      (minimum[1] + maximum[1]) / 2,
      (minimum[2] + maximum[2]) / 2,
    ];
    const object: SceneObjectState = {
      id: objectId,
      name: name.slice(0, 120),
      class: "manufactured",
      planningVolume: {
        kind: "obb",
        center,
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents: [
          Math.max((maximum[0] - minimum[0]) / 2, 1e-6),
          Math.max((maximum[1] - minimum[1]) / 2, 1e-6),
          Math.max((maximum[2] - minimum[2]) / 2, 1e-6),
        ],
      },
      visibility: "clear",
      evidence: "external-design",
      confidence: 1,
      representation: "source-topology",
      surfacePolicy: "not-applicable",
      validationRule:
        "Verify the imported model's scale and placement against the source scene.",
      relationships: [],
      status: "modeled",
      componentIds: components.map(({ id }) => id),
      importedModel: structuredClone(input.source),
      notes: `Imported from ${input.source.originalName}.`,
      color: components[0]!.color,
      visible: true,
    };

    for (const component of components) {
      this.meshes.set(component.id, component);
    }
    this.objects.set(object.id, object);
    try {
      this.validateCurrentObjects();
    } catch (error) {
      this.objects.delete(object.id);
      for (const component of components) {
        this.meshes.delete(component.id);
      }
      throw error;
    }

    this.nextMeshId = firstMeshId + components.length;
    this.nextImportedObjectId = objectSequence + 1;
    this.selectedObjectId = object.id;
    this.touchModel();
    this.emit();
    return {
      object: cloneObject(object),
      components: components.map(cloneMesh),
    };
  }

  updateMesh(
    id: string,
    patch: {
      name?: string;
      vertices?: Vec3[];
      faces?: number[][];
      reference?: boolean;
      reconstruction?: MeshReconstructionProvenance;
    },
  ): MeshState {
    const current = this.requireMesh(id);
    const updated = cloneMesh(current);
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name) {
        throw new Error("Mesh name cannot be empty.");
      }
      updated.name = name;
    }
    if (patch.vertices) {
      updated.vertices = structuredClone(patch.vertices);
    }
    if (patch.faces) {
      updated.faces = structuredClone(patch.faces);
    }
    if (
      (patch.vertices !== undefined || patch.faces !== undefined) &&
      patch.reconstruction === undefined
    ) {
      updated.reconstruction = {
        method: "manual",
        scope: "local",
      };
    }
    if (patch.reference !== undefined) {
      if (patch.reference) {
        updated.reference = true;
      } else {
        delete updated.reference;
      }
    }
    if (patch.reconstruction !== undefined) {
      updated.reconstruction = structuredClone(patch.reconstruction);
    }
    this.validateMesh(updated);
    const candidateMeshes = new Map(this.meshes);
    candidateMeshes.set(id, updated);
    this.validateRegionComponents([...this.regions.values()], candidateMeshes, new Set([...this.shapes.keys(), ...this.surfaces.keys(), ...this.meshes.keys()]));
    this.meshes.set(id, updated);
    if (!current.reference || !updated.reference) {
      this.touchModel();
    }
    this.emit();
    return cloneMesh(updated);
  }

  deleteMesh(id: string): void {
    this.assertComponentNotMarked(id);
    const mesh = this.requireMesh(id);
    this.meshes.delete(id);
    this.unlinkComponent(id);
    this.pruneFocusObjectReferences();
    if (this.selectedObjectId === id) {
      this.selectedObjectId = undefined;
    }
    if (!mesh.reference) {
      this.touchModel();
    }
    this.emit();
  }

  updateComponent(
    id: string,
    patch: {
      name?: string;
      color?: string;
      visible?: boolean;
    },
  ): ShapeState | SurfaceState | MeshState {
    if (
      patch.name === undefined &&
      patch.color === undefined &&
      patch.visible === undefined
    ) {
      throw new Error("Provide a name, color, or visibility to update.");
    }

    const apply = <
      T extends { name: string; color: string; visible: boolean },
    >(
      candidate: T,
    ): T => {
      const updated = structuredClone(candidate);
      if (patch.name !== undefined) {
        updated.name = patch.name.trim();
      }
      if (patch.color !== undefined) {
        updated.color = this.normalizeColor(patch.color);
      }
      if (patch.visible !== undefined) {
        updated.visible = patch.visible;
      }
      this.validateObjectAppearance(updated);
      return updated;
    };

    const shape = this.shapes.get(id);
    if (shape) {
      const updated = apply(cloneShape(shape));
      this.shapes.set(id, updated);
      this.emit();
      return cloneShape(updated);
    }
    const surface = this.surfaces.get(id);
    if (surface) {
      const updated = apply(cloneSurface(surface));
      this.surfaces.set(id, updated);
      this.emit();
      return cloneSurface(updated);
    }
    const mesh = this.meshes.get(id);
    if (mesh) {
      const updated: MeshState = { ...mesh };
      if (patch.name !== undefined) {
        updated.name = patch.name.trim();
      }
      if (patch.color !== undefined) {
        updated.color = this.normalizeColor(patch.color);
      }
      if (patch.visible !== undefined) {
        updated.visible = patch.visible;
      }
      this.validateObjectAppearance(updated);
      this.meshes.set(id, updated);
      this.emit();
      return cloneMesh(updated);
    }
    throw new Error(`Unknown CAD component: ${id}`);
  }

  mergeObjects(
    ids: string[],
    name?: string,
    color?: string,
  ): SceneObjectState {
    const childObjectIds = [...new Set(ids)];
    if (childObjectIds.length < 2) {
      throw new Error("A merged object requires at least two objects.");
    }
    const children = childObjectIds.map((id) => this.requireObject(id));
    for (const child of children) {
      if (child.parentObjectId) {
        throw new Error(
          `${child.id} already belongs to ${child.parentObjectId}; unmerge it first.`,
        );
      }
    }

    const id = `object-group-${this.nextMergedObjectId}`;
    if (
      this.objects.has(id) ||
      this.hasCadComponent(id) ||
      this.regions.has(id)
    ) {
      throw new Error(`Scene ID ${id} already exists.`);
    }
    const first = children[0]!;
    const statuses = new Set(children.map(({ status }) => status));
    const object: SceneObjectState = {
      id,
      name: name?.trim() || `Object group ${this.nextMergedObjectId}`,
      class: first.class,
      planningVolume:
        unionGeometryVolumes(
          children.map(({ planningVolume }) => planningVolume),
        ) ??
        (first.planningVolume
          ? structuredClone(first.planningVolume)
          : undefined),
      visibility: children.every(
        ({ visibility }) => visibility === "clear",
      )
        ? "clear"
        : "partial",
      evidence: children.every(({ evidence }) => evidence === "observed")
        ? "observed"
        : "partially-observed",
      confidence: Math.min(...children.map(({ confidence }) => confidence)),
      representation: "composed",
      surfacePolicy: children.every(
        ({ surfacePolicy }) => surfacePolicy === first.surfacePolicy,
      )
        ? first.surfacePolicy
        : "continuous",
      validationRule:
        "Every child and the merged assembly must pass the applicable geometry and registration gates.",
      relationships: [
        ...new Set(children.flatMap(({ relationships }) => relationships)),
      ],
      status:
        statuses.size === 1 && statuses.has("validated")
          ? "validated"
          : [...statuses].every((status) =>
                ["modeled", "validated"].includes(status),
              )
            ? "modeled"
            : "in-progress",
      componentIds: [],
      childObjectIds,
      color: this.normalizeColor(color ?? first.color),
      visible: true,
      ...(children.every(
        ({ assignedDroneId }) =>
          assignedDroneId === first.assignedDroneId,
      ) && first.assignedDroneId
        ? { assignedDroneId: first.assignedDroneId }
        : {}),
      notes: "Logical parent created by merging existing scene objects.",
    };
    const proposed = new Map(
      [...this.objects].map(([objectId, current]) => [
        objectId,
        cloneObject(current),
      ]),
    );
    for (const child of children) {
      proposed.set(child.id, {
        ...cloneObject(child),
        parentObjectId: id,
      });
    }
    proposed.set(id, object);
    this.validateObjects(
      proposed,
      new Set([
        ...this.shapes.keys(),
        ...this.surfaces.keys(),
        ...this.meshes.keys(),
      ]),
      this.regions,
      this.drones,
    );
    for (const child of children) {
      this.objects.set(child.id, proposed.get(child.id)!);
    }
    this.objects.set(id, object);
    this.nextMergedObjectId += 1;
    this.selectedObjectId = id;
    this.emit();
    return cloneObject(object);
  }

  unmergeObject(id: string): SceneObjectState {
    const object = cloneObject(this.requireObject(id));
    const childObjectIds = object.childObjectIds ?? [];
    if (childObjectIds.length < 2) {
      throw new Error(`${id} is not a merged object.`);
    }
    this.objects.delete(id);
    for (const childId of childObjectIds) {
      const child = this.requireObject(childId);
      const updated = cloneObject(child);
      delete updated.parentObjectId;
      this.objects.set(childId, updated);
    }
    for (const drone of this.drones.values()) {
      if (!drone.focus?.objectIds?.includes(id)) {
        continue;
      }
      drone.focus.objectIds = [
        ...new Set(
          drone.focus.objectIds.flatMap((objectId) =>
            objectId === id ? childObjectIds : [objectId],
          ),
        ),
      ];
      this.clearFocusedFit(drone.id);
    }
    if (this.selectedObjectId === id) {
      this.selectedObjectId = childObjectIds[0];
    }
    this.emit();
    return object;
  }

  moveObject(
    id: string,
    translation: Vec3,
    rotation?: Vec3,
  ): {
    object: SceneObjectState;
    translation: Vec3;
    components: Array<ShapeState | SurfaceState | MeshState>;
  } {
    this.assertFinite(translation);
    const object = this.requireObject(id);
    const componentIds = this.componentIdsForObject(id);
    const [x, y, z] = translation;
    const source = object.importedModel;
    const previousRotation = source?.rotation ?? [0, 0, 0];
    if (rotation) {
      this.assertFinite(rotation);
      if (!source) {
        throw new Error("Rotation is available for imported model objects.");
      }
    }
    const rotateModel = rotation && rotation.some((v, i) => v !== previousRotation[i]);
    if (!rotateModel && x === 0 && y === 0 && z === 0) {
      return {
        object: cloneObject(object),
        translation: [...translation] as Vec3,
        components: componentIds.map((componentId) =>
          this.cloneCadComponent(componentId),
        ),
      };
    }

    if (rotateModel && source) {
      const meshes = componentIds.map(componentId => this.requireMesh(componentId));
      const delta = modelRotation(rotation).multiply(modelRotation(previousRotation).invert());
      const anchor = new Vector3(...source.position);
      const rotatePoint = (p: Vec3): Vec3 => new Vector3(...p).sub(anchor).applyQuaternion(delta).add(anchor).toArray();
      for (const mesh of meshes) {
        mesh.vertices = mesh.vertices.map(rotatePoint);
      }
      if (object.planningVolume) {
        const volume = object.planningVolume;
        volume.center = rotatePoint(volume.center);
        volume.axes = volume.axes.map(axis => new Vector3(...axis).applyQuaternion(delta).toArray()) as [Vec3, Vec3, Vec3];
      }
      source.rotation = [...rotation];
    }

    for (const componentId of componentIds) {
      const shape = this.shapes.get(componentId);
      if (shape) {
        shape.position = [
          shape.position[0] + x,
          shape.position[1] + y,
          shape.position[2] + z,
        ];
        if (shape.cut) {
          shape.cut.z += z;
        }
        continue;
      }
      const surface = this.surfaces.get(componentId);
      if (surface) {
        surface.frame.origin = [
          surface.frame.origin[0] + x,
          surface.frame.origin[1] + y,
          surface.frame.origin[2] + z,
        ];
        continue;
      }
      const mesh = this.requireMesh(componentId);
      mesh.vertices = mesh.vertices.map((vertex) => [
        vertex[0] + x,
        vertex[1] + y,
        vertex[2] + z,
      ]);
    }

    for (const objectId of this.objectTreeIds(id)) {
      const movedObject = this.requireObject(objectId);
      if (movedObject.importedModel && movedObject.planningVolume) {
        movedObject.planningVolume.center = [
          movedObject.planningVolume.center[0] + x,
          movedObject.planningVolume.center[1] + y,
          movedObject.planningVolume.center[2] + z,
        ];
      }
      if (movedObject.importedModel) {
        movedObject.importedModel.position = [
          movedObject.importedModel.position[0] + x,
          movedObject.importedModel.position[1] + y,
          movedObject.importedModel.position[2] + z,
        ];
      }
    }

    this.touchModel();
    this.emit();
    return {
      object: cloneObject(object),
      translation: [...translation] as Vec3,
      components: componentIds.map((componentId) =>
        this.cloneCadComponent(componentId),
      ),
    };
  }

  addRegion(
    inputVolume: SpatialVolume,
    sourcePointCount = 0,
    eligiblePointCount = sourcePointCount,
    mode: PointRegionMode = "inspect",
    reason?: string,
    name?: string,
    membership?: PointRegionMembership,
  ): PointRegionState {
    const volume = normalizeSpatialVolume(inputVolume);
    const id = `region-${this.nextRegionId++}`;
    const defaultName =
      mode === "exclude"
        ? `Excluded region ${this.nextRegionId - 1}`
        : `Point region ${this.nextRegionId - 1}`;
    const region: PointRegionState = {
      id,
      name: name?.trim() || defaultName,
      volume,
      sourcePointCount,
      eligiblePointCount,
      mode,
      reason: reason?.trim() || undefined,
      membership: membership
        ? structuredClone(membership)
        : undefined,
    };
    this.validateRegion(region);
    this.validateRegionComponents([region], this.meshes, new Set([...this.shapes.keys(), ...this.surfaces.keys(), ...this.meshes.keys()]));
    this.regions.set(id, region);
    if (region.mode === "exclude") {
      this.touchModel();
    }
    this.emit();
    return cloneRegion(region);
  }

  updateRegion(
    id: string,
    patch: PointRegionPatch,
  ): PointRegionState {
    const previous = this.requireRegion(id);
    const updated = cloneRegion(previous);
    Object.assign(updated, structuredClone(patch));
    if (patch.mode === "inspect" && patch.reason === undefined) {
      updated.reason = undefined;
    }
    if (patch.reason !== undefined) {
      updated.reason = patch.reason.trim() || undefined;
    }
    if (patch.name !== undefined) {
      updated.name = patch.name.trim();
    }
    this.validateRegion(updated);
    const previousObjects = new Map(this.objects);
    const previousComponents = new Set(regionElements(previous.membership).flatMap(item => item.kind === "components" ? item.ids : []));
    this.regions.set(id, updated);
    for (const object of this.objects.values()) {
      if (object.sourceRegionIds?.includes(id)) {
        this.objects.set(object.id, { ...object, componentIds: [...new Set([
          ...object.componentIds.filter(componentId => !previousComponents.has(componentId)), ...this.regionComponentIds(object.sourceRegionIds),
        ])] });
      }
    }
    try {
      this.validateCurrentObjects();
    } catch (error) {
      this.regions.set(id, previous);
      this.objects.clear();
      for (const [objectId, object] of previousObjects) this.objects.set(objectId, object);
      throw error;
    }
    for (const drone of this.drones.values()) {
      if (drone.focus?.regionId !== id) {
        continue;
      }
      if (updated.mode === "exclude") {
        delete drone.focus;
        this.clearFocusedFit(drone.id);
      } else if (patch.volume || patch.membership) {
        drone.focus.volume = structuredClone(updated.volume);
        this.clearFocusedFit(drone.id);
      }
    }
    if (
      previous.mode === "exclude" ||
      updated.mode === "exclude" || patch.membership !== undefined || patch.volume !== undefined
    ) {
      this.touchModel();
    }
    this.emit();
    return cloneRegion(updated);
  }

  updateRegionCounts(
    id: string,
    sourcePointCount: number,
    eligiblePointCount: number,
  ): PointRegionState {
    const updated = cloneRegion(this.requireRegion(id));
    updated.sourcePointCount = sourcePointCount;
    updated.eligiblePointCount = eligiblePointCount;
    this.validateRegion(updated);
    this.regions.set(id, updated);
    this.emit();
    return cloneRegion(updated);
  }

  deleteRegion(id: string): void {
    const region = this.requireRegion(id);
    const owners = [...this.objects.values()]
      .filter(({ regionId, sourceRegionIds }) => regionId === id || sourceRegionIds?.includes(id))
      .map(({ id: objectId }) => objectId);
    if (owners.length > 0) {
      throw new Error(
        `Point region ${id} is assigned to ${owners.join(", ")}; update those objects before deleting it.`,
      );
    }
    this.regions.delete(id);
    for (const drone of this.drones.values()) {
      if (drone.focus?.regionId !== id) {
        continue;
      }
      delete drone.focus;
      this.clearFocusedFit(drone.id);
    }
    if (this.selectedObjectId === id) {
      this.selectedObjectId = undefined;
    }
    if (region.mode === "exclude") {
      this.touchModel();
    }
    this.emit();
  }

  clearCad(): number {
    const modelEntityCount =
      this.shapes.size + this.surfaces.size + this.meshes.size;
    const removedCount =
      modelEntityCount + this.objects.size + this.regions.size;
    const hadModelState = modelEntityCount > 0 || Boolean(this.fitEvaluation);
    const hadResidualView = this.visibility.residualHeatmap;
    const hadFocus = [...this.drones.values()].some(
      (drone) => drone.focus !== undefined,
    );
    const hadObjects = this.objects.size > 0;
    const hadIdHistory =
      this.nextShapeId > 1 ||
      this.nextSurfaceId > 1 ||
      this.nextMeshId > 1 ||
      this.nextMergedObjectId > 1 ||
      this.nextImportedObjectId > 1 ||
      this.nextRegionId > 1;

    if (
      removedCount === 0 &&
      !hadModelState &&
      !hadResidualView &&
      !hadFocus &&
      !hadObjects &&
      !hadIdHistory
    ) {
      return 0;
    }

    this.shapes.clear();
    this.surfaces.clear();
    this.meshes.clear();
    this.objects.clear();
    this.regions.clear();
    this.nextShapeId = 1;
    this.nextSurfaceId = 1;
    this.nextMeshId = 1;
    this.nextMergedObjectId = 1;
    this.nextImportedObjectId = 1;
    this.nextRegionId = 1;
    for (const drone of this.drones.values()) {
      delete drone.focus;
    }
    if (this.selectedObjectId !== "point-cloud") {
      this.selectedObjectId = undefined;
    }
    this.visibility.residualHeatmap = false;
    if (hadModelState) {
      this.touchModel();
    } else {
      this.fitEvaluation = undefined;
    }
    this.emit();
    return removedCount;
  }

  selectObject(id?: string): string | undefined {
    if (
      id &&
      id !== "point-cloud" &&
      !this.shapes.has(id) &&
      !this.surfaces.has(id) &&
      !this.meshes.has(id) &&
      !this.objects.has(id) &&
      !this.regions.has(id)
    ) {
      throw new Error(`Unknown scene object: ${id}`);
    }
    if (this.selectedObjectId === id) {
      return id;
    }
    this.selectedObjectId = id;
    this.emit();
    return id;
  }

  setVisibility(
    patch: Partial<SceneVisibilityState>,
  ): SceneVisibilityState {
    const definedPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ) as Partial<SceneVisibilityState>;
    const next = this.validateVisibility({
      ...this.visibility,
      ...definedPatch,
    });
    if (next.residualHeatmap && !next.pointCloud && !next.cad) {
      // An explicit Heatmap request needs a target. Hiding the last target
      // switches the overlay off, including for agent visibility commands.
      if (patch.residualHeatmap && patch.pointCloud === undefined) {
        next.pointCloud = true;
      } else {
        next.residualHeatmap = false;
      }
    }
    if (JSON.stringify(next) === JSON.stringify(this.visibility)) {
      return structuredClone(this.visibility);
    }
    this.visibility = next;
    this.emit();
    return structuredClone(this.visibility);
  }

  setFitEvaluation(
    result?: FitEvaluationResult,
  ): FitEvaluationResult | undefined {
    if (result && result.modelRevision !== this.modelRevision) {
      throw new Error(
        `Fit evaluation targets model revision ${result.modelRevision}, but the current revision is ${this.modelRevision}.`,
      );
    }
    this.fitEvaluation = result ? structuredClone(result) : undefined;
    this.emit();
    return this.fitEvaluation
      ? structuredClone(this.fitEvaluation)
      : undefined;
  }

  private regionComponentIds(ids: readonly string[] | undefined, regions = this.regions): string[] {
    return (ids ?? []).flatMap(id => {
      const region = regions.get(id);
      if (!region) throw new Error(`Unknown source region ${id}.`);
      return regionElements(region.membership).flatMap(item => item.kind === "components" ? item.ids : []);
    });
  }

  private regionsWithMemberships(memberships: ReadonlyMap<string, PointRegionMembership>): Map<string, PointRegionState> {
    const regions = new Map(this.regions);
    for (const [id, membership] of memberships) {
      const region = { ...cloneRegion(this.requireRegion(id)), membership: structuredClone(membership) };
      this.validateRegion(region);
      regions.set(id, region);
    }
    return regions;
  }

  createObject(object: SceneObjectState, regionMemberships: ReadonlyMap<string, PointRegionMembership> = new Map()): SceneObjectState {
    if (
      this.objects.has(object.id) ||
      this.hasCadComponent(object.id) ||
      this.regions.has(object.id)
    ) {
      throw new Error(`Scene ID ${object.id} already exists.`);
    }
    const regions = this.regionsWithMemberships(regionMemberships);
    const next = cloneObject(object);
    next.componentIds = [...new Set([...next.componentIds, ...this.regionComponentIds(next.sourceRegionIds, regions)])];
    const objects = new Map(this.objects);
    objects.set(next.id, next);
    this.validateCurrentObjects(objects, regions);
    for (const [id, region] of regions) {
      this.regions.set(id, region);
    }
    this.objects.set(next.id, next);
    if (regionMemberships.size > 0) {
      this.touchModel();
    }
    this.emit();
    return cloneObject(next);
  }

  updateObject(
    id: string,
    patch: Partial<Omit<SceneObjectState, "id">>,
    regionMemberships: ReadonlyMap<string, PointRegionMembership> = new Map(),
  ): SceneObjectState {
    const current = this.requireObject(id);
    const methodChanged =
      patch.representation !== undefined &&
      patch.representation !== current.representation;
    const classChanged =
      patch.class !== undefined && patch.class !== current.class;
    const volumeChanged =
      patch.planningVolume !== undefined &&
      JSON.stringify(patch.planningVolume) !==
        JSON.stringify(current.planningVolume);
    if (
      current.status !== "planned" &&
      (methodChanged || classChanged || volumeChanged) &&
      patch.status !== "planned"
    ) {
      throw new Error(
        `Set ${id} back to planned before revising its method, class, or spatial scope.`,
      );
    }
    const base = cloneObject(current);
    if (
      patch.regionId !== undefined &&
      patch.regionId !== current.regionId &&
      patch.reconstructionEvidence === undefined
    ) {
      delete base.reconstructionEvidence;
    }
    const next: SceneObjectState = {
      ...base,
      ...structuredClone(patch),
      id,
    };
    const regions = this.regionsWithMemberships(regionMemberships);
    const previousRegionComponents = new Set(this.regionComponentIds(current.sourceRegionIds));
    next.componentIds = [...new Set([
      ...(patch.componentIds ?? next.componentIds.filter(componentId => !previousRegionComponents.has(componentId))),
      ...this.regionComponentIds(next.sourceRegionIds, regions),
    ])];
    const objects = new Map(this.objects);
    objects.set(id, next);
    this.validateCurrentObjects(objects, regions);
    for (const [regionId, region] of regions) {
      this.regions.set(regionId, region);
    }
    this.objects.set(id, next);
    if (regionMemberships.size > 0) {
      this.touchModel();
    }
    this.emit();
    return cloneObject(next);
  }

  deleteObject(id: string): SceneObjectState {
    const object = cloneObject(this.requireObject(id));
    if (object.parentObjectId) {
      throw new Error(
        `${id} belongs to ${object.parentObjectId}; unmerge the parent before deleting it.`,
      );
    }
    const objectIds = this.objectTreeIds(id);
    const componentIds = new Set(
      objectIds.flatMap((objectId) =>
        this.requireObject(objectId).componentIds,
      ),
    );
    for (const componentId of componentIds) {
      this.assertComponentNotMarked(componentId);
    }
    let removedFinalCad = false;
    for (const componentId of componentIds) {
      if (
        this.shapes.delete(componentId) ||
        this.surfaces.delete(componentId)
      ) {
        removedFinalCad = true;
        continue;
      }
      const mesh = this.meshes.get(componentId);
      if (mesh) {
        this.meshes.delete(componentId);
        removedFinalCad ||= !mesh.reference;
      }
    }
    for (const objectId of objectIds) {
      this.objects.delete(objectId);
    }
    this.pruneFocusObjectReferences();
    if (
      this.selectedObjectId &&
      (objectIds.includes(this.selectedObjectId) ||
        componentIds.has(this.selectedObjectId))
    ) {
      this.selectedObjectId = undefined;
    }
    if (removedFinalCad) {
      this.touchModel();
    }
    this.emit();
    return object;
  }

  execute(command: CadgroundCommand): unknown {
    switch (command.type) {
      case "camera.move":
        return this.cameraFor(command.args.droneId).move(command.args);
      case "camera.rotate":
        return this.cameraFor(command.args.droneId).rotate(command.args);
      case "camera.lookAt":
        return this.cameraFor(command.args.droneId).lookAt(command.args.target);
      case "camera.reset":
        return this.resetCamera(command.args?.droneId);
      case "camera.takePicture":
        return this.takePicture(
          command.args,
          command.args?.droneId,
        );
      case "drone.spawn":
        return this.spawnDrone(command.args?.name);
      case "drone.select":
        return this.selectDrone(command.args.id);
      case "drone.delete":
        return this.deleteDrone(command.args.id);
      case "focus.set":
        return this.setDroneFocus(
          command.args.droneId,
          command.args,
        );
      case "focus.clear":
        return this.clearDroneFocus(command.args?.droneId);
      case "viewport.set":
        return this.setViewportMode(command.args.mode);
      case "shape.add":
        return this.addShape(command.args.kind, command.args);
      case "shape.update":
        return this.updateShape(command.args.id, command.args);
      case "shape.delete":
        return this.deleteShape(command.args.id);
      case "shape.cut":
        return this.cutShape(command.args.id, command.args.cut);
      case "shape.clearCut":
        return this.clearShapeCut(command.args.id);
      case "surface.add":
        return this.addSurface(command.args.kind, command.args);
      case "surface.update":
        return this.updateSurface(command.args.id, command.args);
      case "surface.delete":
        return this.deleteSurface(command.args.id);
      case "surface.trim":
        return this.trimSurface(command.args.id, command.args);
      case "mesh.add":
        return this.addMesh(
          command.args.vertices,
          command.args.faces,
          command.args.name,
          command.args.reference ?? false,
          command.args.reconstruction,
        );
      case "mesh.update":
        return this.updateMesh(command.args.id, command.args);
      case "mesh.delete":
        return this.deleteMesh(command.args.id);
      case "component.update":
        return this.updateComponent(command.args.id, command.args);
      case "component.delete":
        return this.deleteComponent(command.args.id);
      case "object.create":
        return this.createObject(command.args.object);
      case "object.update":
        return this.updateObject(command.args.id, command.args.patch);
      case "object.delete":
        return this.deleteObject(command.args.id);
      case "object.merge":
        return this.mergeObjects(
          command.args.ids,
          command.args.name,
          command.args.color,
        );
      case "object.unmerge":
        return this.unmergeObject(command.args.id);
      case "object.move":
        return this.moveObject(
          command.args.id,
          command.args.translation,
          command.args.rotation,
        );
      case "region.add":
        if (!command.args.volume || command.args.selection) {
          throw new Error("Resolve exact region selections in the active viewer before applying them to the engine.");
        }
        return this.addRegion(
          command.args.volume,
          command.args.sourcePointCount,
          command.args.eligiblePointCount,
          command.args.mode,
          command.args.reason,
          command.args.name,
          command.args.membership,
        );
      case "region.update":
        return this.updateRegion(command.args.id, command.args);
      case "region.delete":
        return this.deleteRegion(command.args.id);
      case "selection.set":
        return this.selectObject(command.args.id);
      case "visibility.set":
        return this.setVisibility(command.args);
    }
  }

  private createDroneRecord(
    id: string,
    name: string,
    snapshot?: DroneState["camera"],
    focus?: DroneFocusState,
  ): DroneRecord {
    let ready = false;
    const drone: DroneRecord = {
      id,
      name,
      focus: cloneFocus(focus),
      camera: new DroneCamera(
        DEFAULT_CAMERA_POSITION,
        DEFAULT_CAMERA_TARGET,
        () => {
          if (ready && !this.restoring) {
            this.emit();
          }
        },
      ),
    };
    if (snapshot) {
      drone.camera.restore(snapshot);
    }
    this.attachCaptureHandler(drone);
    ready = true;
    return drone;
  }

  private attachCaptureHandler(drone: DroneRecord): void {
    if (!this.captureHandler) {
      return;
    }
    drone.camera.setCaptureHandler((options) =>
      this.captureHandler!(drone.id, options),
    );
  }

  private cameraFor(id?: string): DroneCamera {
    return this.requireDroneRecord(id ?? this.selectedDroneId).camera;
  }

  private requireDroneRecord(id: string): DroneRecord {
    const drone = this.drones.get(id);
    if (!drone) {
      throw new Error(`Unknown drone: ${id}`);
    }
    return drone;
  }

  private cloneDrone(drone: DroneRecord): DroneState {
    return {
      id: drone.id,
      name: drone.name,
      camera: drone.camera.snapshot(),
      focus: cloneFocus(drone.focus),
    };
  }

  private clearFocusedFit(droneId: string): void {
    if (this.fitEvaluation?.focus?.droneId !== droneId) {
      return;
    }
    this.fitEvaluation = undefined;
    this.visibility.residualHeatmap = false;
  }

  private pruneFocusObjectReferences(): void {
    const validIds = new Set([
      ...this.shapes.keys(),
      ...this.surfaces.keys(),
      ...this.meshes.keys(),
      ...this.objects.keys(),
    ]);
    for (const drone of this.drones.values()) {
      if (drone.focus?.objectIds === undefined) {
        continue;
      }
      const objectIds = drone.focus.objectIds.filter((id) =>
        validIds.has(id),
      );
      if (objectIds.length === drone.focus.objectIds.length) {
        continue;
      }
      drone.focus.objectIds = objectIds;
      this.clearFocusedFit(drone.id);
    }
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private snapshotMesh(mesh: MeshState): MeshState {
    let vertices = this.snapshotVertices.get(mesh.vertices);
    if (!vertices) {
      vertices = mesh.vertices.map(
        (vertex) =>
          Object.freeze([...vertex]) as unknown as [number, number, number],
      );
      Object.freeze(vertices);
      this.snapshotVertices.set(mesh.vertices, vertices);
    }
    let faces = this.snapshotFaces.get(mesh.faces);
    if (!faces) {
      faces = mesh.faces.map(
        (face) => Object.freeze([...face]) as unknown as number[],
      );
      Object.freeze(faces);
      this.snapshotFaces.set(mesh.faces, faces);
    }
    return {
      id: mesh.id,
      name: mesh.name,
      vertices,
      faces,
      color: mesh.color,
      visible: mesh.visible,
      ...(mesh.ifc && { ifc: structuredClone(mesh.ifc) }),
      ...(mesh.reference ? { reference: true } : {}),
      ...(mesh.reconstruction
        ? { reconstruction: structuredClone(mesh.reconstruction) }
        : {}),
    };
  }

  private requireShape(id: string): ShapeState {
    const shape = this.shapes.get(id);
    if (!shape) {
      throw new Error(`Unknown shape: ${id}`);
    }
    return shape;
  }

  private requireSurface(id: string): SurfaceState {
    const surface = this.surfaces.get(id);
    if (!surface) {
      throw new Error(`Unknown surface: ${id}`);
    }
    return surface;
  }

  private requireMesh(id: string): MeshState {
    const mesh = this.meshes.get(id);
    if (!mesh) {
      throw new Error(`Unknown mesh: ${id}`);
    }
    return mesh;
  }

  private requireObject(id: string): SceneObjectState {
    const object = this.objects.get(id);
    if (!object) {
      throw new Error(`Unknown scene object: ${id}`);
    }
    return object;
  }

  private requireCadComponent(
    id: string,
  ): ShapeState | SurfaceState | MeshState {
    const component =
      this.shapes.get(id) ??
      this.surfaces.get(id) ??
      this.meshes.get(id);
    if (!component) {
      throw new Error(`Unknown CAD component: ${id}`);
    }
    return component;
  }

  private cloneCadComponent(
    id: string,
  ): ShapeState | SurfaceState | MeshState {
    const shape = this.shapes.get(id);
    if (shape) {
      return cloneShape(shape);
    }
    const surface = this.surfaces.get(id);
    if (surface) {
      return cloneSurface(surface);
    }
    return cloneMesh(this.requireMesh(id));
  }

  private hasCadComponent(id: string): boolean {
    return (
      this.shapes.has(id) ||
      this.surfaces.has(id) ||
      this.meshes.has(id)
    );
  }

  private deleteComponent(id: string): void {
    if (this.shapes.has(id)) {
      this.deleteShape(id);
      return;
    }
    if (this.surfaces.has(id)) {
      this.deleteSurface(id);
      return;
    }
    if (this.meshes.has(id)) {
      this.deleteMesh(id);
      return;
    }
    throw new Error(`Unknown CAD component: ${id}`);
  }

  private unlinkComponent(id: string): void {
    for (const [objectId, current] of this.objects) {
      if (!current.componentIds.includes(id)) {
        continue;
      }
      const object = cloneObject(current);
      object.componentIds = object.componentIds.filter(
        (componentId) => componentId !== id,
      );
      object.inferredComponentIds =
        object.inferredComponentIds?.filter(
          (componentId) => componentId !== id,
        );
      if (object.status === "validated" || object.status === "modeled") {
        object.status = "in-progress";
      }
      this.objects.set(objectId, object);
    }
  }

  private objectTreeIds(id: string): string[] {
    const ids: string[] = [];
    const visit = (objectId: string): void => {
      const object = this.requireObject(objectId);
      ids.push(objectId);
      for (const childId of object.childObjectIds ?? []) {
        visit(childId);
      }
    };
    visit(id);
    return ids;
  }

  private componentIdsForObject(id: string): string[] {
    return [
      ...new Set(
        this.objectTreeIds(id).flatMap(
          (objectId) => this.requireObject(objectId).componentIds,
        ),
      ),
    ];
  }

  private requireRegion(id: string): PointRegionState {
    const region = this.regions.get(id);
    if (!region) {
      throw new Error(`Unknown point region: ${id}`);
    }
    return region;
  }

  private defaultShape(id: string, kind: ShapeKind): ShapeState {
    switch (kind) {
      case "sphere":
        return {
          id,
          name: `Sphere ${this.nextShapeId - 1}`,
          kind,
          position: [0, 0, 3],
          parameters: { radius: 1.65 },
          color: "#ff8c32",
          visible: true,
        };
      case "box":
        return {
          id,
          name: `Box ${this.nextShapeId - 1}`,
          kind,
          position: [0, 0, 0.55],
          rotation: [0, 0, 0],
          parameters: { size: [3.1, 3.1, 1.1] },
          color: "#ff8c32",
          visible: true,
        };
      case "cylinder":
        return {
          id,
          name: `Cylinder ${this.nextShapeId - 1}`,
          kind,
          position: [0, 0, 1.5],
          parameters: { radius: 1, height: 3 },
          color: "#ff8c32",
          visible: true,
        };
    }
  }

  private validateParameters(
    kind: ShapeKind,
    parameters: ShapeParameters,
  ): void {
    const values =
      kind === "box"
        ? (parameters as { size: Vec3 }).size
        : kind === "sphere"
          ? [(parameters as { radius: number }).radius]
          : [
              (parameters as { radius: number }).radius,
              (parameters as { height: number }).height,
            ];

    this.assertFinite(values);
    if (values.some((value) => value <= 0)) {
      throw new Error("Shape dimensions must be greater than zero.");
    }
  }

  private validateShapeRotation(
    kind: ShapeKind,
    rotation?: Vec3,
  ): void {
    if (!rotation) {
      return;
    }
    this.assertFinite(rotation);
    if (
      kind !== "box" &&
      rotation.some((angle) => Math.abs(angle) > 1e-12)
    ) {
      throw new Error("Only box rotation is currently supported.");
    }
  }

  private validateShapeConstruction(shape: ShapeState): void {
    const construction = shape.construction;
    if (!construction) {
      return;
    }
    if (shape.kind !== "box") {
      throw new Error(
        "Manual point-fit construction is currently supported only for boxes.",
      );
    }
    this.validatePointConstruction(construction, "Manual box");
  }

  private validateSurfaceConstruction(surface: SurfaceState): void {
    const construction = surface.construction;
    if (!construction) {
      return;
    }
    if (surface.kind !== "plane") {
      throw new Error(
        "Manual point-fit construction is currently supported only for plane surfaces.",
      );
    }
    this.validatePointConstruction(construction, "Manual plane");
  }

  private validatePointConstruction(
    construction: NonNullable<ShapeState["construction"]>,
    label: string,
  ): void {
    if (
      construction.pointIds.length !== construction.points.length ||
      construction.pointIds.length < 4
    ) {
      throw new Error(
        `${label} construction needs at least four matching point IDs and coordinates.`,
      );
    }
    const ids = new Set<number>();
    for (const pointId of construction.pointIds) {
      if (
        !Number.isInteger(pointId) ||
        pointId < 0 ||
        ids.has(pointId)
      ) {
        throw new Error(
          `${label} construction point IDs must be unique non-negative integers.`,
        );
      }
      ids.add(pointId);
    }
    for (const point of construction.points) {
      this.assertFinite(point);
    }
    if (construction.pictureIds) {
      if (
        construction.pictureIds.length < 2 ||
        new Set(construction.pictureIds).size !==
          construction.pictureIds.length ||
        construction.pictureIds.some(
          (pictureId) => pictureId.trim().length === 0,
        )
      ) {
        throw new Error(
          `${label} construction picture IDs must contain at least two unique non-empty IDs.`,
        );
      }
    }
  }

  private defaultSurface(id: string, kind: SurfaceKind): SurfaceState {
    const index = this.nextSurfaceId - 1;
    const frame: SurfaceFrame = {
      origin: kind === "plane" ? [0, 0, 0] : [0, 0, 1.5],
      rotation: [0, 0, 0],
    };
    switch (kind) {
      case "plane":
        return {
          id,
          name: `Plane patch ${index}`,
          kind,
          frame,
          parameters: {},
          domain: {
            u: [-1.5, 1.5],
            v: [-1.5, 1.5],
          },
          color: "#1595ad",
          visible: true,
        };
      case "cylinder":
        return {
          id,
          name: `Cylinder patch ${index}`,
          kind,
          frame,
          parameters: { radius: 1 },
          domain: {
            u: [-Math.PI, Math.PI],
            v: [-1.5, 1.5],
          },
          color: "#1595ad",
          visible: true,
        };
      case "sphere":
        return {
          id,
          name: `Sphere patch ${index}`,
          kind,
          frame,
          parameters: { radius: 1.5 },
          domain: {
            u: [-Math.PI, Math.PI],
            v: [-Math.PI / 2, Math.PI / 2],
          },
          color: "#1595ad",
          visible: true,
        };
      case "bspline": {
        const controlPoints = Array.from({ length: 4 }, (_unused, u) =>
          Array.from({ length: 4 }, (_alsoUnused, v) => [
            u / 3 - 0.5,
            v / 3 - 0.5,
            0,
          ] as Vec3),
        );
        return {
          id,
          name: `B-spline patch ${index}`,
          kind,
          frame,
          parameters: {
            degreeU: 3,
            degreeV: 3,
            knotsU: [0, 0, 0, 0, 1, 1, 1, 1],
            knotsV: [0, 0, 0, 0, 1, 1, 1, 1],
            controlPoints,
          },
          domain: { u: [0, 1], v: [0, 1] },
          color: "#1595ad",
          visible: true,
        };
      }
    }
  }

  private mergeSurfaceFrame(
    current: SurfaceFrame,
    patch: Partial<SurfaceFrame>,
  ): SurfaceFrame {
    return {
      origin: patch.origin
        ? ([...patch.origin] as Vec3)
        : ([...current.origin] as Vec3),
      rotation: patch.rotation
        ? ([...patch.rotation] as Vec3)
        : ([...current.rotation] as Vec3),
    };
  }

  private validateSurface(surface: SurfaceState): void {
    this.validateObjectAppearance(surface);
    this.validateSurfaceConstruction(surface);
    this.assertFinite([
      ...surface.frame.origin,
      ...surface.frame.rotation,
      ...surface.domain.u,
      ...surface.domain.v,
    ]);
    if (
      surface.domain.u[0] >= surface.domain.u[1] ||
      surface.domain.v[0] >= surface.domain.v[1]
    ) {
      throw new Error("Surface domain minima must be below maxima.");
    }

    if (surface.kind === "plane") {
      if (Object.keys(surface.parameters).length > 0) {
        throw new Error("Plane surfaces do not use support parameters.");
      }
      if (surface.boundary) {
        validatePlanarSurfaceBoundary(surface.boundary);
        const boundaryDomain = planarSurfaceBoundaryDomain(surface.boundary);
        const values = [
          Math.abs(boundaryDomain.u[0] - surface.domain.u[0]),
          Math.abs(boundaryDomain.u[1] - surface.domain.u[1]),
          Math.abs(boundaryDomain.v[0] - surface.domain.v[0]),
          Math.abs(boundaryDomain.v[1] - surface.domain.v[1]),
        ];
        if (values.some((difference) => difference > 1e-9)) {
          throw new Error(
            "A bounded plane domain must match its outer boundary extents.",
          );
        }
      }
      return;
    }

    if (surface.boundary) {
      throw new Error("Only plane surfaces support boundary loops and holes.");
    }

    if (surface.kind === "bspline") {
      validateBsplineSurfaceParameters(
        surface.parameters as import("./types").BsplineSurfaceParameters,
      );
      const parameters =
        surface.parameters as import("./types").BsplineSurfaceParameters;
      const uCount = parameters.controlPoints.length;
      const vCount = parameters.controlPoints[0]!.length;
      if (
        surface.domain.u[0] < parameters.knotsU[parameters.degreeU]! ||
        surface.domain.u[1] > parameters.knotsU[uCount]! ||
        surface.domain.v[0] < parameters.knotsV[parameters.degreeV]! ||
        surface.domain.v[1] > parameters.knotsV[vCount]!
      ) {
        throw new Error(
          "B-spline surface domain must stay inside its knot domain.",
        );
      }
      if (!surface.reconstruction) {
        return;
      }
      if (
        surface.reconstruction.method !== "bspline-fit" ||
        !surface.reconstruction.objectId.trim() ||
        !surface.reconstruction.regionId.trim() ||
        !Number.isFinite(surface.reconstruction.tolerance) ||
        surface.reconstruction.tolerance <= 0 ||
        surface.reconstruction.sourcePointIds.some(
          (pointId) => !Number.isInteger(pointId) || pointId < 0,
        )
      ) {
        throw new Error("B-spline reconstruction provenance is invalid.");
      }
      return;
    }

    if (surface.reconstruction) {
      throw new Error(
        "Only B-spline surfaces may carry B-spline fit provenance.",
      );
    }

    const radius = (surface.parameters as { radius?: number }).radius;
    if (!Number.isFinite(radius) || radius === undefined || radius <= 0) {
      throw new Error("Surface radius must be greater than zero.");
    }
    if (surface.domain.u[1] - surface.domain.u[0] > Math.PI * 2 + 1e-9) {
      throw new Error("Angular U domain cannot exceed one full revolution.");
    }
    if (
      surface.kind === "sphere" &&
      (surface.domain.v[0] < -Math.PI / 2 ||
        surface.domain.v[1] > Math.PI / 2)
    ) {
      throw new Error(
        "Sphere V domain must stay within [-π/2, π/2].",
      );
    }
  }

  private validateRegion(region: PointRegionState): void {
    validateSpatialVolume(region.volume);
    if (!region.name.trim()) {
      throw new Error("Point regions must have a name.");
    }
    if (region.name.length > 160) {
      throw new Error("Point-region names cannot exceed 160 characters.");
    }
    this.assertFinite([
      region.sourcePointCount,
      region.eligiblePointCount,
    ]);
    if (
      !Number.isInteger(region.sourcePointCount) ||
      region.sourcePointCount < 0 ||
      !Number.isInteger(region.eligiblePointCount) ||
      region.eligiblePointCount < 0 ||
      region.eligiblePointCount > region.sourcePointCount
    ) {
      throw new Error(
        "Point-region counts must be non-negative integers and eligiblePointCount cannot exceed sourcePointCount.",
      );
    }
    if (region.mode !== "inspect" && region.mode !== "exclude") {
      throw new Error("Point-region mode must be inspect or exclude.");
    }
    if (region.mode === "exclude" && !region.reason?.trim()) {
      throw new Error("Excluded point regions require a reason.");
    }
    if (region.reason && region.reason.length > 500) {
      throw new Error("Point-region reasons cannot exceed 500 characters.");
    }
    if (!region.membership || region.membership.kind === "volume") {
      return;
    }
    validateRegionMembership(region.membership);
    const counts = regionMembershipCounts(region.membership);
    if (counts.points !== region.sourcePointCount) {
      throw new Error(`Region selects ${counts.points} points but records ${region.sourcePointCount}.`);
    }
  }

  private validateFocus(
    focus: DroneFocusState,
    entityIds: ReadonlySet<string>,
    objectIds: ReadonlySet<string>,
    regions: ReadonlyMap<string, PointRegionState>,
  ): void {
    validateSpatialVolume(focus.volume);
    if (focus.regionId) {
      const region = regions.get(focus.regionId);
      if (!region) {
        throw new Error(`Unknown focus point region: ${focus.regionId}`);
      }
      if (region.mode === "exclude") {
        throw new Error(
          "Excluded noise regions cannot be used as reconstruction focus.",
        );
      }
      if (!spatialVolumesEqual(region.volume, focus.volume)) {
        throw new Error(
          `Focus volume does not match point region ${focus.regionId}.`,
        );
      }
    }
    for (const objectId of focus.objectIds ?? []) {
      if (!entityIds.has(objectId) && !objectIds.has(objectId)) {
        throw new Error(`Unknown focus object or CAD component: ${objectId}`);
      }
    }
  }

  private assertComponentNotMarked(id: string): void {
    const regions = [...this.regions.values()].filter(region => regionElements(region.membership).some(item =>
      item.kind === "components" ? item.ids.includes(id) : item.kind === "mesh-face-mask" && item.meshId === id));
    if (regions.length) {
      throw new Error(`${id} is marked by ${regions.map(region => region.id).join(", ")}; revise or remove those regions before deleting it.`);
    }
  }

  private validateRegionComponents(regions: readonly PointRegionState[], meshes: ReadonlyMap<string, MeshState>, entityIds: ReadonlySet<string>): void {
    for (const region of regions) {
      for (const item of regionElements(region.membership)) {
        if (item.kind === "components") {
          for (const id of item.ids) {
            if (!entityIds.has(id)) {
              throw new Error(`${region.id} refers to missing CAD component ${id}.`);
            }
          }
        } else if (item.kind === "mesh-face-mask") {
          const mesh = meshes.get(item.meshId);
          if (!mesh || mesh.faces.length !== item.faceCount || meshTopologyKey(mesh) !== item.topologyKey) {
            throw new Error(`${region.id} has stale mesh topology for ${item.meshId}; revise or remove that region first.`);
          }
        }
      }
    }
  }

  private validateCurrentObjects(objects = this.objects, regions = this.regions): void {
    this.validateRegionComponents([...regions.values()], this.meshes, new Set([...this.shapes.keys(), ...this.surfaces.keys(), ...this.meshes.keys()]));
    this.validateObjects(
      objects,
      new Set([
        ...this.shapes.keys(),
        ...this.surfaces.keys(),
        ...this.meshes.keys(),
      ]),
      regions,
      this.drones,
    );
  }

  private validateObjects(
    objects: ReadonlyMap<string, SceneObjectState>,
    entityIds: ReadonlySet<string>,
    regions: ReadonlyMap<string, PointRegionState>,
    drones: ReadonlyMap<string, DroneRecord>,
    sourceGeometry = this.sourceGeometry,
  ): void {
    validateRegionOwnership([...objects.values()], [...regions.values()], sourceGeometry);
    const componentOwners = new Map<string, string>();
    for (const object of objects.values()) {
      if (entityIds.has(object.id) || regions.has(object.id)) {
        throw new Error(
          `Scene object ID ${object.id} conflicts with another scene ID.`,
        );
      }
      this.validateSceneObject(
        object,
        entityIds,
        objects,
        regions,
        drones,
      );
      for (const componentId of object.componentIds) {
        const owner = componentOwners.get(componentId);
        if (owner) {
          throw new Error(
            `CAD component ${componentId} cannot belong to both ${owner} and ${object.id}.`,
          );
        }
        componentOwners.set(componentId, object.id);
      }
    }
    for (const object of objects.values()) {
      const visited = new Set<string>();
      let current: SceneObjectState | undefined = object;
      while (current?.parentObjectId) {
        if (visited.has(current.id)) {
          throw new Error(`Scene object hierarchy contains a cycle at ${current.id}.`);
        }
        visited.add(current.id);
        current = objects.get(current.parentObjectId);
      }
    }
  }

  private validateSceneObject(
    item: SceneObjectState,
    entityIds: ReadonlySet<string>,
    objects: ReadonlyMap<string, SceneObjectState>,
    regions: ReadonlyMap<string, PointRegionState>,
    drones: ReadonlyMap<string, DroneRecord>,
  ): void {
    this.validateObjectAppearance(item);
    if (!item.id.trim()) {
      throw new Error("Scene object IDs cannot be empty.");
    }
    if (!item.name.trim()) {
      throw new Error(`Scene object ${item.id} must have a name.`);
    }
    const discoveryPictureIds = item.discoveryPictureIds ?? [];
    if (
      (item.objectDescription === undefined) !==
      (item.discoveryPictureIds === undefined)
    ) {
      throw new Error(
        `Scene object ${item.id} must provide objectDescription and discoveryPictureIds together.`,
      );
    }
    if (
      item.objectDescription !== undefined &&
      !item.objectDescription.trim()
    ) {
      throw new Error(
        `Scene object ${item.id} objectDescription cannot be empty.`,
      );
    }
    if (
      discoveryPictureIds.some((pictureId) => !pictureId.trim()) ||
      new Set(discoveryPictureIds).size !== discoveryPictureIds.length
    ) {
      throw new Error(
        `Scene object ${item.id} discoveryPictureIds must be non-empty and unique.`,
      );
    }
    if (item.discoveryPictureIds && discoveryPictureIds.length === 0) {
      throw new Error(
        `Scene object ${item.id} needs at least one discovery picture.`,
      );
    }
    if (item.surfaceExtraction) {
      if (!item.objectDescription || discoveryPictureIds.length === 0) {
        throw new Error(
          `Scene object ${item.id} surface extraction needs its object description and discovery pictures.`,
        );
      }
      const extraction = item.surfaceExtraction;
      if (
        !["queued", "running", "ready", "failed"].includes(
          extraction.status,
        )
      ) {
        throw new Error(
          `Scene object ${item.id} has an invalid surface extraction status.`,
        );
      }
      if (
        extraction.pictures.some(
          (picture) =>
            !picture.pictureId.trim() ||
            !picture.maskImagePath.trim() ||
            !picture.coloredImagePath.trim() ||
            !discoveryPictureIds.includes(picture.pictureId) ||
            picture.pointIds.some(
              (pointId) => !Number.isInteger(pointId) || pointId < 0,
            ) ||
            new Set(picture.pointIds).size !== picture.pointIds.length,
        ) ||
        new Set(
          extraction.pictures.map(({ pictureId }) => pictureId),
        ).size !== extraction.pictures.length ||
        extraction.pointIds.some(
          (pointId) => !Number.isInteger(pointId) || pointId < 0,
        ) ||
        new Set(extraction.pointIds).size !==
          extraction.pointIds.length ||
        extraction.pointIds.some(
          (pointId, index) =>
            index > 0 &&
            pointId <= extraction.pointIds[index - 1]!,
        )
      ) {
        throw new Error(
          `Scene object ${item.id} surface extraction contains invalid output.`,
        );
      }
      if (
        (extraction.status === "queued" ||
          extraction.status === "running") &&
        (extraction.pictures.length > 0 ||
          extraction.pointIds.length > 0 ||
          extraction.error !== undefined)
      ) {
        throw new Error(
          `Scene object ${item.id} pending surface extraction cannot contain output.`,
        );
      }
      if (
        extraction.status === "ready" &&
        (extraction.pictures.length === 0 ||
          extraction.pictures.length >
            discoveryPictureIds.length ||
          extraction.pointIds.length === 0 ||
          extraction.error !== undefined ||
          JSON.stringify(
            [...new Set(extraction.pictures.flatMap(({ pointIds }) => pointIds))]
              .sort((left, right) => left - right),
          ) !== JSON.stringify(extraction.pointIds))
      ) {
        throw new Error(
          `Scene object ${item.id} ready surface extraction needs one or more colored discovery images and at least one point ID.`,
        );
      }
      if (
        extraction.status === "failed" &&
        (!extraction.error?.trim() ||
          extraction.pictures.length > 0 ||
        extraction.pointIds.length > 0)
      ) {
        throw new Error(
          `Scene object ${item.id} failed surface extraction needs only an error and no output.`,
        );
      }
    }
    if (item.planningVolume) {
      validateSpatialVolume(item.planningVolume);
    }
    if (
      !Number.isFinite(item.confidence) ||
      item.confidence < 0 ||
      item.confidence > 1
    ) {
      throw new Error(
        `Scene object ${item.id} confidence must be between 0 and 1.`,
      );
    }
    if (!item.validationRule.trim()) {
      throw new Error(
        `Scene object ${item.id} must define a validation rule.`,
      );
    }
    if (
      item.evidence === "inferred-continuation" &&
      !item.inferenceReason?.trim()
    ) {
      throw new Error(
        `Scene object ${item.id} needs an inference reason.`,
      );
    }
    if (item.importedModel) {
      const source = item.importedModel;
      if (item.evidence !== "external-design") {
        throw new Error(
          `Imported model ${item.id} must use external-design evidence.`,
        );
      }
      if (item.representation !== "source-topology") {
        throw new Error(
          `Imported model ${item.id} must use source-topology representation.`,
        );
      }
      if (!source.originalName.trim()) {
        throw new Error(`Imported model ${item.id} needs its original filename.`);
      }
      if (
        !(["glb", "ply", "stl", "obj", "step", "ifc"] as const).includes(
          source.format,
        )
      ) {
        throw new Error(`Imported model ${item.id} has an unknown file format.`);
      }
      if (
        !(
          ["meters", "millimeters", "centimeters", "inches", "feet"] as const
        ).includes(source.unit)
      ) {
        throw new Error(`Imported model ${item.id} has an unknown source unit.`);
      }
      if (!isProjectModelPath(source.projectFilePath)) {
        throw new Error(
          `Imported model ${item.id} needs a safe workspace file path.`,
        );
      }
      if (
        !Number.isFinite(source.scaleMultiplier) ||
        source.scaleMultiplier <= 0 ||
        !Number.isFinite(source.scaleToMeters) ||
        source.scaleToMeters <= 0
      ) {
        throw new Error(
          `Imported model ${item.id} requires a positive finite scale.`,
        );
      }
      if (source.sourceUpAxis !== "Y" && source.sourceUpAxis !== "Z") {
        throw new Error(`Imported model ${item.id} has an unknown up axis.`);
      }
      if (source.anchor !== "origin" && source.anchor !== "bottom-center") {
        throw new Error(`Imported model ${item.id} has an unknown anchor.`);
      }
      this.assertFinite(source.position);
      if (source.rotation) {
        this.assertFinite(source.rotation);
      }
    }
    if (item.assignedDroneId && !drones.has(item.assignedDroneId)) {
      throw new Error(
        `Scene object ${item.id} references unknown drone ${item.assignedDroneId}.`,
      );
    }
    if (item.regionId && !regions.has(item.regionId)) {
      throw new Error(
        `Scene object ${item.id} references unknown region ${item.regionId}.`,
      );
    }
    if (item.reconstructionEvidence) {
      const evidence = item.reconstructionEvidence;
      const measurement = evidence.measurement;
      const measurementPictureIds: string[] = [];
      if (measurement) {
        if (!item.regionId || measurement.regionId !== item.regionId) {
          throw new Error(
            `Scene object ${item.id} detailed reconstruction evidence must reference its current region.`,
          );
        }
        if (!regions.has(measurement.regionId)) {
          throw new Error(
            `Scene object ${item.id} detailed reconstruction evidence references an unknown region.`,
          );
        }
        validateSpatialVolume(measurement.regionVolume);
        measurementPictureIds.push(
          ...Object.values(measurement.unfocusedCloudPictureIds),
          ...Object.values(measurement.regionBoundsPictureIds),
        );
        if (
          measurementPictureIds.length !== 12 ||
          measurementPictureIds.some(
            (pictureId) => typeof pictureId !== "string" || !pictureId.trim(),
          ) ||
          new Set(measurementPictureIds).size !== measurementPictureIds.length
        ) {
          throw new Error(
            `Scene object ${item.id} detailed reconstruction evidence needs twelve distinct picture IDs.`,
          );
        }
      }
      const boundaryReviews = measurement?.boundaryReviews ?? [];
      const validBoundaryFaces = new Set([
        "-x",
        "+x",
        "-y",
        "+y",
        "-z",
        "+z",
      ]);
      const validBoundaryClassifications = new Set([
        "attachment-interface",
        "other-object",
        "target-continuation",
      ]);
      if (
        new Set(
          boundaryReviews.map(
            (review) =>
              `${review.face}:${review.clusterId ?? "legacy"}`,
          ),
        ).size !==
          boundaryReviews.length ||
        boundaryReviews.some(
          (review) => {
            if (
              !validBoundaryFaces.has(review.face) ||
              !review.notes.trim()
            ) {
              return true;
            }
            if (review.classification === "unrelated-crossing") {
              return false;
            }
            const pictureIds = review.evidencePictureIds ?? [];
            const pointIds = review.crossingPointIds ?? [];
            const requiresRelatedObject =
              review.classification === "attachment-interface" ||
              review.classification === "other-object";
            return (
              !validBoundaryClassifications.has(
                review.classification,
              ) ||
              !review.clusterId?.trim() ||
              pictureIds.length !== 2 ||
              new Set(pictureIds).size !== 2 ||
              pointIds.length < 3 ||
              pointIds.length > 32 ||
              pointIds.some(
                (pointId) =>
                  !Number.isInteger(pointId) || pointId < 0,
              ) ||
              new Set(pointIds).size !== pointIds.length ||
              (requiresRelatedObject &&
                !review.relatedObjectId?.trim()) ||
              (review.classification === "target-continuation" &&
                review.relatedObjectId !== undefined)
            );
          },
        )
      ) {
        throw new Error(
          `Scene object ${item.id} reconstruction measurement evidence contains an invalid boundary review.`,
        );
      }
      for (const review of boundaryReviews) {
        if (!review.relatedObjectId) {
          continue;
        }
        if (
          review.relatedObjectId === item.id ||
          !objects.has(review.relatedObjectId)
        ) {
          throw new Error(
            `Scene object ${item.id} boundary review references invalid related object ${review.relatedObjectId}.`,
          );
        }
      }
      if (evidence.final) {
        if ("sharedOverlayPictureIds" in evidence.final) {
          const pictureIds = evidence.final.sharedOverlayPictureIds;
          if (
            !Number.isInteger(evidence.final.modelRevision) ||
            evidence.final.modelRevision < 0 ||
            pictureIds.length < 2 ||
            pictureIds.length > 3 ||
            pictureIds.some(
              (pictureId) => typeof pictureId !== "string" || !pictureId.trim(),
            ) ||
            new Set(pictureIds).size !== pictureIds.length
          ) {
            throw new Error(
              `Scene object ${item.id} shared final evidence needs two or three distinct pictures and a valid model revision.`,
            );
          }
        } else {
          if (!measurement) {
            throw new Error(
              `Scene object ${item.id} orthogonal final evidence requires detailed measurement evidence.`,
            );
          }
          const finalPictureIds = Object.values(
            evidence.final.overlayPictureIds,
          );
          if (
            evidence.final.regionId !== measurement.regionId ||
            !Number.isInteger(evidence.final.modelRevision) ||
            evidence.final.modelRevision < 0
          ) {
            throw new Error(
              `Scene object ${item.id} final evidence must reference the measured region and a valid model revision.`,
            );
          }
          if (
            finalPictureIds.length !== 6 ||
            finalPictureIds.some(
              (pictureId) => typeof pictureId !== "string" || !pictureId.trim(),
            ) ||
            new Set([...measurementPictureIds, ...finalPictureIds]).size !== 18
          ) {
            throw new Error(
              `Scene object ${item.id} detailed final reconstruction evidence must complete eighteen distinct picture IDs.`,
            );
          }
        }
      }
    }
    const uniqueComponentIds = new Set(item.componentIds);
    if (uniqueComponentIds.size !== item.componentIds.length) {
      throw new Error(
        `Scene object ${item.id} contains duplicate CAD component IDs.`,
      );
    }
    for (const componentId of item.componentIds) {
      if (!entityIds.has(componentId)) {
        throw new Error(
          `Scene object ${item.id} references unknown CAD component ${componentId}.`,
        );
      }
    }
    const childObjectIds = item.childObjectIds ?? [];
    if (new Set(childObjectIds).size !== childObjectIds.length) {
      throw new Error(
        `Scene object ${item.id} contains duplicate child object IDs.`,
      );
    }
    if (childObjectIds.length === 1) {
      throw new Error(
        `Merged scene object ${item.id} must contain at least two child objects.`,
      );
    }
    for (const childId of childObjectIds) {
      const child = objects.get(childId);
      if (!child) {
        throw new Error(
          `Scene object ${item.id} references unknown child object ${childId}.`,
        );
      }
      if (child.id === item.id || child.parentObjectId !== item.id) {
        throw new Error(
          `Child object ${childId} must point back to parent ${item.id}.`,
        );
      }
    }
    if (item.parentObjectId) {
      const parent = objects.get(item.parentObjectId);
      if (!parent?.childObjectIds?.includes(item.id)) {
        throw new Error(
          `Parent object ${item.parentObjectId} does not contain child ${item.id}.`,
        );
      }
    }
    const inferredComponentIds = item.inferredComponentIds ?? [];
    if (
      inferredComponentIds.length > 0 &&
      !item.inferenceReason?.trim()
    ) {
      throw new Error(
        `Scene object ${item.id} needs a reason for inferred CAD components.`,
      );
    }
    if (
      new Set(inferredComponentIds).size !== inferredComponentIds.length
    ) {
      throw new Error(
        `Scene object ${item.id} contains duplicate inferred CAD component IDs.`,
      );
    }
    for (const componentId of inferredComponentIds) {
      if (!uniqueComponentIds.has(componentId)) {
        throw new Error(
          `Scene object ${item.id} inferred CAD component ${componentId} must also be linked in componentIds.`,
        );
      }
    }
    if (item.placement) {
      const placement = item.placement;
      const sourcePictureIds = new Set(placement.sourcePictureIds);
      const proxyPictureIds = new Set(placement.proxyPictureIds);
      if (
        sourcePictureIds.size < 2 ||
        sourcePictureIds.size !== placement.sourcePictureIds.length
      ) {
        throw new Error(
          `Scene object ${item.id} placement needs two distinct source pictures.`,
        );
      }
      if (
        proxyPictureIds.size < 2 ||
        proxyPictureIds.size !== placement.proxyPictureIds.length
      ) {
        throw new Error(
          `Scene object ${item.id} placement needs two distinct proxy overlays.`,
        );
      }
      const anchors = new Map(
        placement.anchors.map((anchor) => [anchor.label, anchor]),
      );
      for (const label of ["base", "top", "front", "back"] as const) {
        if (!anchors.has(label)) {
          throw new Error(
            `Scene object ${item.id} placement needs a ${label} anchor.`,
          );
        }
      }
      if (anchors.size !== placement.anchors.length) {
        throw new Error(
          `Scene object ${item.id} placement anchor labels must be unique.`,
        );
      }
      for (const anchor of placement.anchors) {
        this.assertFinite(anchor.point);
        if (!sourcePictureIds.has(anchor.pictureId)) {
          throw new Error(
            `Scene object ${item.id} placement anchor ${anchor.label} must reference a source picture.`,
          );
        }
      }
      const base = anchors.get("base")!;
      const top = anchors.get("top")!;
      if (top.point[2] <= base.point[2]) {
        throw new Error(
          `Scene object ${item.id} placement top anchor must be above its base anchor.`,
        );
      }
      this.assertFinite(placement.principalAxis);
      const axisLength = Math.hypot(...placement.principalAxis);
      const front = anchors.get("front")!;
      const back = anchors.get("back")!;
      const measuredAxis: Vec3 = [
        front.point[0] - back.point[0],
        front.point[1] - back.point[1],
        front.point[2] - back.point[2],
      ];
      const measuredLength = Math.hypot(...measuredAxis);
      if (axisLength <= 1e-6 || measuredLength <= 1e-6) {
        throw new Error(
          `Scene object ${item.id} placement principal axis must be non-zero.`,
        );
      }
      const alignment =
        placement.principalAxis.reduce(
          (sum, value, axis) => sum + value * measuredAxis[axis]!,
          0,
        ) /
        (axisLength * measuredLength);
      if (alignment < Math.cos((20 * Math.PI) / 180)) {
        throw new Error(
          `Scene object ${item.id} placement axis must agree with its back-to-front picks within 20 degrees.`,
        );
      }
      const finalGeometryState =
        item.status === "modeled" || item.status === "validated";
      if (
        !finalGeometryState &&
        !placement.verified &&
        !uniqueComponentIds.has(placement.proxyComponentId)
      ) {
        throw new Error(
          `Scene object ${item.id} placement proxy must remain linked until calibration is verified.`,
        );
      }
      if (
        finalGeometryState &&
        uniqueComponentIds.has(placement.proxyComponentId)
      ) {
        throw new Error(
          `Scene object ${item.id} cannot promote its placement proxy to final geometry. Build final geometry with the assigned method, delete the proxy, and unlink it before marking the object modeled.`,
        );
      }
      if (typeof placement.verified !== "boolean") {
        throw new Error(
          `Scene object ${item.id} placement verified flag must be boolean.`,
        );
      }
    }
    if (
      item.status === "validated" &&
      !["noise", "context", "unresolved"].includes(item.class) &&
      item.componentIds.length === 0 &&
      childObjectIds.length === 0 &&
      !(
        item.class === "opening" &&
        item.regionId &&
        item.relationships.length > 0
      )
    ) {
      throw new Error(
        `Validated scene object ${item.id} must link CAD components; a negative opening may instead link an inspect region and parent relationship.`,
      );
    }
    if (item.status === "excluded" && item.class !== "noise") {
      throw new Error(
        `Only noise objects may be marked excluded (${item.id}).`,
      );
    }
    if (item.class === "noise" && item.representation !== "exclude") {
      throw new Error(
        `Noise object ${item.id} must use exclude representation.`,
      );
    }
  }

  private validateMesh(mesh: MeshState): void {
    this.validateObjectAppearance(mesh);
    if (
      mesh.reference !== undefined &&
      typeof mesh.reference !== "boolean"
    ) {
      throw new Error("Mesh reference flag must be boolean.");
    }
    if (mesh.reconstruction) {
      const provenance = mesh.reconstruction;
      if (
        provenance.method === "screened-poisson" &&
        provenance.scope !== "global" &&
        !provenance.regionId
      ) {
        throw new Error(
          "Regional Poisson mesh provenance requires a region ID.",
        );
      }
      if (
        provenance.scopeFraction !== undefined &&
        (!Number.isFinite(provenance.scopeFraction) ||
          provenance.scopeFraction < 0 ||
          provenance.scopeFraction > 1)
      ) {
        throw new Error(
          "Mesh reconstruction scope fraction must be between 0 and 1.",
        );
      }
      if (provenance.support) {
        const support = provenance.support;
        for (const value of [
          support.confidence,
          support.supportedFaceFraction,
          support.escapedVertexFraction,
          support.retainedFaceFraction,
        ]) {
          if (!Number.isFinite(value) || value < 0 || value > 1) {
            throw new Error(
              "Mesh reconstruction support fractions must be between 0 and 1.",
            );
          }
        }
      }
      if (provenance.sourcePointIds) {
        if (
          provenance.sourcePointIds.length !== mesh.vertices.length ||
          new Set(provenance.sourcePointIds).size !==
            provenance.sourcePointIds.length ||
          provenance.sourcePointIds.some(
            (pointId) => !Number.isInteger(pointId) || pointId < 0,
          )
        ) {
          throw new Error(
            "Exact-point mesh provenance requires one unique non-negative source point ID per vertex.",
          );
        }
        if (provenance.method !== "source-topology" && (
          !provenance.pictureIds ||
          provenance.pictureIds.length < 2 ||
          new Set(provenance.pictureIds).size !==
            provenance.pictureIds.length ||
          provenance.pictureIds.some(
            (pictureId) => pictureId.trim().length === 0,
          )
        )) {
          throw new Error(
            "Exact-point mesh provenance requires at least two unique non-empty picture IDs.",
          );
        }
      }
      if (provenance.sourceFaceIds && (
        provenance.sourceFaceIds.length !== mesh.faces.length ||
        new Set(provenance.sourceFaceIds).size !== provenance.sourceFaceIds.length ||
        provenance.sourceFaceIds.some(id => !Number.isInteger(id) || id < 0) ||
        !provenance.sourceKey || !provenance.sourceTopologyKey
      )) {
        throw new Error("Source-face provenance requires a source identity and one unique non-negative source face ID per face.");
      }
    }
    if (mesh.vertices.length < 3) {
      throw new Error("A mesh requires at least three vertices.");
    }
    if (mesh.faces.length < 1) {
      throw new Error("A mesh requires at least one face.");
    }
    for (const vertex of mesh.vertices) {
      if (vertex.length !== 3) {
        throw new Error("Every mesh vertex must be [x, y, z].");
      }
      this.assertFinite(vertex);
    }
    for (const face of mesh.faces) {
      if (face.length < 3) {
        throw new Error("Every mesh face requires at least three indices.");
      }
      const unique = new Set(face);
      if (unique.size < 3) {
        throw new Error("Mesh faces require at least three distinct vertices.");
      }
      for (const index of face) {
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          index >= mesh.vertices.length
        ) {
          throw new Error(
            `Mesh face index ${index} is outside the vertex array.`,
          );
        }
      }
      const origin = mesh.vertices[face[0]!]!;
      let hasArea = false;
      for (let index = 1; index < face.length - 1; index += 1) {
        const left = mesh.vertices[face[index]!]!;
        const right = mesh.vertices[face[index + 1]!]!;
        if (triangleHasArea(origin, left, right)) {
          hasArea = true;
          break;
        }
      }
      if (!hasArea) {
        throw new Error("Mesh faces cannot be degenerate.");
      }
    }
  }

  private validateObjectAppearance(object: {
    name: string;
    color: string;
    visible: boolean;
  }): void {
    const name = object.name.trim();
    if (!name) {
      throw new Error("Object names cannot be empty.");
    }
    if (name.length > 120) {
      throw new Error("Object names cannot exceed 120 characters.");
    }
    this.normalizeColor(object.color);
    if (typeof object.visible !== "boolean") {
      throw new Error("Object visibility must be boolean.");
    }
  }

  private normalizeColor(color: string): string {
    const normalized = color.trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(normalized)) {
      throw new Error("Object colors must use #RRGGBB hexadecimal format.");
    }
    return normalized;
  }

  private validateVisibility(
    visibility: SceneVisibilityState,
  ): SceneVisibilityState {
    const normalized: SceneVisibilityState = {
      sourceMesh: visibility.sourceMesh ?? false,
      pointCloud: visibility.pointCloud,
      cad: visibility.cad,
      residualHeatmap: visibility.residualHeatmap,
    };
    for (const value of Object.values(normalized)) {
      if (typeof value !== "boolean") {
        throw new Error("Scene visibility values must be boolean.");
      }
    }
    return structuredClone(normalized);
  }

  private touchModel(): void {
    this.modelRevision += 1;
    this.fitEvaluation = undefined;
    this.visibility.residualHeatmap = false;
  }

  private assertFinite(values: readonly number[]): void {
    if (!values.every(Number.isFinite)) {
      throw new Error("CAD values must be finite.");
    }
  }
}
