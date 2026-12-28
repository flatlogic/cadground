import {
  BufferGeometry,
  Group,
  InstancedMesh,
  LoadingManager,
  Material,
  Matrix4,
  Mesh,
  Object3D,
  Texture,
  Vector3,
} from "three";
import type { AnyShape } from "replicad";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { loadReplicad, type ReplicadLibrary } from "../cad/replicad";
import type {
  ImportedModelAnchor,
  ImportedModelFormat,
  ImportedModelPart,
  ImportedModelSource,
  ImportedModelUnit,
  Vec3,
} from "../core/types";
import { triangleHasArea } from "../geometry/triangleDistance";
import { modelRotation } from "../geometry/modelRotation";

export interface ModelBounds {
  min: Vec3;
  max: Vec3;
  size: Vec3;
}

export interface ParsedModelPart extends ImportedModelPart {
  materialName?: string;
  hasTexture: boolean;
}

export interface ParsedModel {
  name: string;
  format: ImportedModelFormat;
  parts: ParsedModelPart[];
  bounds: ModelBounds;
  defaultUnit: ImportedModelUnit;
  defaultUpAxis: "Y" | "Z";
  warnings: string[];
  sha256?: string;
  stepSurfaceArea?: number;
}

export interface ModelPlacement {
  scaleToMeters: number;
  sourceUpAxis: "Y" | "Z";
  anchor: ImportedModelAnchor;
  position: Vec3;
  rotation?: Vec3;
}

const DEFAULT_MESH_COLOR = "#aeb8c4";

export { MODEL_IMPORT_EXTENSIONS } from "../uploadPolicy";

export const MODEL_UNIT_SCALE_TO_METERS: Record<ImportedModelUnit, number> = {
  meters: 1,
  millimeters: 0.001,
  centimeters: 0.01,
  inches: 0.0254,
  feet: 0.3048,
};

const extensionOf = (name: string): string => {
  const extension = name.split(".").pop()?.toLowerCase();
  if (!extension) {
    throw new Error("The selected model file has no extension.");
  }
  return extension;
};

const formatOf = (name: string): ImportedModelFormat => {
  const extension = extensionOf(name);
  if (extension === "stp") {
    return "step";
  }
  if (["glb", "ply", "stl", "obj", "step", "ifc"].includes(extension)) {
    return extension as ImportedModelFormat;
  }
  throw new Error(
    `Unsupported model format .${extension}. Import STEP/STP, IFC, GLB, OBJ, STL, or a mesh PLY.`,
  );
};

const modelName = (filename: string): string => {
  const withoutExtension = filename.replace(/\.[^.]+$/, "").trim();
  return withoutExtension || "Imported model";
};

const materialDetails = (
  material: Material | undefined,
): { color: string; name?: string; hasTexture: boolean } => {
  if (!material) {
    return { color: DEFAULT_MESH_COLOR, hasTexture: false };
  }
  const candidate = material as Material & {
    color?: { getHexString(): string };
    map?: unknown;
  };
  return {
    color: candidate.color
      ? `#${candidate.color.getHexString()}`
      : DEFAULT_MESH_COLOR,
    name: material.name.trim() || undefined,
    hasTexture: Boolean(candidate.map),
  };
};

const geometryPart = (
  geometry: BufferGeometry,
  matrix: Matrix4,
  start: number,
  count: number,
  name: string,
  material: Material | undefined,
  indexPositions = false,
): ParsedModelPart | undefined => {
  const position = geometry.getAttribute("position");
  if (!position || position.count === 0) {
    return undefined;
  }
  const index = geometry.getIndex();
  const availableCount = index?.count ?? position.count;
  const boundedStart = Math.max(0, Math.min(start, availableCount));
  const boundedCount = Math.max(
    0,
    Math.min(count, availableCount - boundedStart),
  );
  const triangleCount = Math.floor(boundedCount / 3);
  if (triangleCount === 0) {
    return undefined;
  }

  const sourceToPartIndex = new Map<number | string, number>();
  const vertices: Vec3[] = [];
  const faces: number[][] = [];
  const point = new Vector3();
  const localIndex = (sourceIndex: number): number => {
    // OBJLoader expands every face corner. Reuse identical coordinates
    // within this part only, without rounding or changing triangle order.
    const key = indexPositions
      ? `${position.getX(sourceIndex)},${position.getY(sourceIndex)},${position.getZ(sourceIndex)}`
      : sourceIndex;
    const existing = sourceToPartIndex.get(key);
    if (existing !== undefined) {
      return existing;
    }
    point.fromBufferAttribute(position, sourceIndex).applyMatrix4(matrix);
    const created = vertices.length;
    vertices.push([point.x, point.y, point.z]);
    sourceToPartIndex.set(key, created);
    return created;
  };
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    const offset = boundedStart + triangle * 3;
    const a = index ? index.getX(offset) : offset;
    const b = index ? index.getX(offset + 1) : offset + 1;
    const c = index ? index.getX(offset + 2) : offset + 2;
    faces.push([localIndex(a), localIndex(b), localIndex(c)]);
  }
  const details = materialDetails(material);
  return {
    name,
    vertices,
    faces,
    color: details.color,
    materialName: details.name,
    hasTexture: details.hasTexture,
  };
};

const partsFromObject = (root: Object3D, indexPositions = false): ParsedModelPart[] => {
  root.updateWorldMatrix(true, true);
  const parts: ParsedModelPart[] = [];
  let unnamedPart = 1;
  root.traverse((object) => {
    if (!(object instanceof Mesh)) {
      return;
    }
    const geometry = object.geometry;
    const position = geometry.getAttribute("position");
    if (!position || position.count === 0) {
      return;
    }
    const materials = Array.isArray(object.material)
      ? object.material
      : [object.material];
    const groups = geometry.groups.length > 0
      ? geometry.groups
      : [
          {
            start: geometry.drawRange.start,
            count: Number.isFinite(geometry.drawRange.count)
              ? geometry.drawRange.count
              : geometry.getIndex()?.count ?? position.count,
            materialIndex: 0,
          },
        ];
    const instances: Matrix4[] = [];
    if (object instanceof InstancedMesh) {
      const instanceMatrix = new Matrix4();
      for (let index = 0; index < object.count; index += 1) {
        object.getMatrixAt(index, instanceMatrix);
        instances.push(
          new Matrix4().multiplyMatrices(object.matrixWorld, instanceMatrix),
        );
      }
    } else {
      instances.push(object.matrixWorld.clone());
    }
    const baseName = object.name.trim() || `Part ${unnamedPart++}`;
    for (let instanceIndex = 0; instanceIndex < instances.length; instanceIndex += 1) {
      for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
        const group = groups[groupIndex]!;
        const material = materials[group.materialIndex ?? 0];
        const suffixes: string[] = [];
        if (instances.length > 1) {
          suffixes.push(`instance ${instanceIndex + 1}`);
        }
        if (groups.length > 1) {
          suffixes.push(material?.name.trim() || `material ${groupIndex + 1}`);
        }
        const part = geometryPart(
          geometry,
          instances[instanceIndex]!,
          group.start,
          group.count,
          suffixes.length > 0 ? `${baseName} · ${suffixes.join(" · ")}` : baseName,
          material,
          indexPositions,
        );
        if (part) {
          parts.push(part);
        }
      }
    }
  });
  if (parts.length === 0) {
    throw new Error("The model contains no renderable triangle mesh.");
  }
  return parts;
};

const singleGeometryPart = (
  geometry: BufferGeometry,
  name: string,
): ParsedModelPart => {
  const position = geometry.getAttribute("position");
  const availableCount = geometry.getIndex()?.count ?? position?.count ?? 0;
  const part = geometryPart(
    geometry,
    new Matrix4(),
    0,
    availableCount,
    name,
    undefined,
  );
  if (!part) {
    throw new Error("The model contains no triangle faces.");
  }
  return part;
};

const plyFaceCount = (data: ArrayBuffer): number => {
  const headerBytes = new Uint8Array(data, 0, Math.min(data.byteLength, 1024 * 1024));
  const header = new TextDecoder("latin1").decode(headerBytes);
  const end = header.indexOf("end_header");
  if (end < 0) {
    throw new Error("The PLY header is missing end_header.");
  }
  const match = /(?:^|\r?\n)element\s+face\s+(\d+)/i.exec(
    header.slice(0, end),
  );
  return match?.[1] ? Number(match[1]) : 0;
};

const calculateBounds = (parts: ImportedModelPart[]): ModelBounds => {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let count = 0;
  for (const part of parts) {
    for (const vertex of part.vertices) {
      count += 1;
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis]!, vertex[axis]!);
        max[axis] = Math.max(max[axis]!, vertex[axis]!);
      }
    }
  }
  if (count === 0) {
    throw new Error("The model contains no vertices.");
  }
  return {
    min,
    max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
  };
};

const defaultSettings = (
  format: ImportedModelFormat,
): { unit: ImportedModelUnit; upAxis: "Y" | "Z" } => {
  if (format === "step" || format === "stl") {
    return { unit: "millimeters", upAxis: "Z" };
  }
  if (format === "glb" || format === "obj" || format === "ifc") {
    return { unit: "meters", upAxis: "Y" };
  }
  return { unit: "meters", upAxis: "Z" };
};

export const stepDisplayParts = (
  replicad: ReplicadLibrary, shape: AnyShape, name: string,
): ParsedModelPart[] => {
  const meshPart = (
    candidate: typeof shape,
    partName: string,
  ): ParsedModelPart => {
    const mesh = candidate.mesh({ tolerance: 0.1, angularTolerance: 0.25 });
    const vertices: Vec3[] = [];
    for (let index = 0; index < mesh.vertices.length; index += 3) {
      vertices.push([
        mesh.vertices[index]!,
        mesh.vertices[index + 1]!,
        mesh.vertices[index + 2]!,
      ]);
    }
    const faces: number[][] = [];
    for (let index = 0; index < mesh.triangles.length; index += 3) {
      faces.push([
        mesh.triangles[index]!,
        mesh.triangles[index + 1]!,
        mesh.triangles[index + 2]!,
      ]);
    }
    if (vertices.length === 0 || faces.length === 0) {
      throw new Error(`STEP part ${partName} contains no tessellatable shape.`);
    }
    return {
      name: partName,
      vertices,
      faces,
      color: DEFAULT_MESH_COLOR,
      hasTexture: false,
    };
  };
  const solidShapes = [...replicad.iterTopo(shape.wrapped, "solid")];
  if (solidShapes.length <= 1) {
    return [meshPart(shape, name)];
  }
  return solidShapes.map((wrapped, index) => {
    const solid = replicad.cast(wrapped);
    try {
      return meshPart(solid, `${name} · Part ${index + 1}`);
    } finally {
      solid.delete();
    }
  });
};

export const stepFileDigest = async (file: Blob): Promise<string> => {
  const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
};

export const parseModelFile = async (file: File): Promise<ParsedModel> => {
  if (file.size === 0) {
    throw new Error("The selected model file is empty.");
  }
  const format = formatOf(file.name);
  const name = modelName(file.name);
  const warnings: string[] = [];
  let parts: ParsedModelPart[];
  let sha256: string | undefined;
  let stepSurfaceArea: number | undefined;
  if (format === "glb") {
    const manager = new LoadingManager();
    manager.setURLModifier(url => {
      if (!url.startsWith("data:") && !url.startsWith("blob:")) {
        throw new Error("Import a self-contained GLB with embedded geometry.");
      }
      return url;
    });
    const loader = new GLTFLoader(manager);
    // Model components store material colors. The scan layer renders original textures.
    loader.register(parser => {
      parser.assignTexture = async (parameters, slot) => {
        const texture = new Texture();
        parameters[slot] = texture;
        return texture;
      };
      return { name: "CADgroundModelMaterials" };
    });
    const gltf = await loader.parseAsync(await file.arrayBuffer(), "");
    parts = partsFromObject(gltf.scene);
  } else if (format === "obj") {
    const object = new OBJLoader().parse(await file.text()) as Group & { materialLibraries: string[] };
    parts = partsFromObject(object, true);
    if (object.materialLibraries.length > 0) {
      warnings.push(`External OBJ materials are not imported (${object.materialLibraries.join(", ")}). Geometry uses default colors. Use a GLB with embedded materials to retain material colors.`);
    }
  } else if (format === "ply") {
    const data = await file.arrayBuffer();
    if (plyFaceCount(data) === 0) {
      throw new Error(
        "This PLY is a point cloud, not a surface mesh. Use File → Open / convert for point clouds.",
      );
    }
    parts = [singleGeometryPart(new PLYLoader().parse(data), name)];
  } else if (format === "stl") {
    parts = [
      singleGeometryPart(new STLLoader().parse(await file.arrayBuffer()), name),
    ];
  } else if (format === "ifc") {
    const { parseIfc } = await import("./ifcImport");
    parts = await parseIfc(file);
  } else {
    const replicad = await loadReplicad();
    const shape = await replicad.importSTEP(file);
    try {
      parts = stepDisplayParts(replicad, shape, name);
      sha256 = await stepFileDigest(file);
      if (replicad.isShape3D(shape) || shape instanceof replicad.Face) {
        stepSurfaceArea = replicad.measureArea(shape);
      }
    } finally {
      shape.delete();
    }
  }
  const defaults = defaultSettings(format);
  return {
    name,
    format,
    parts,
    bounds: calculateBounds(parts),
    sha256,
    stepSurfaceArea,
    defaultUnit: defaults.unit,
    defaultUpAxis: defaults.upAxis,
    warnings,
  };
};

const convertUpAxis = (vertex: Vec3, sourceUpAxis: "Y" | "Z"): Vec3 => {
  if (sourceUpAxis === "Y") {
    return [vertex[0], -vertex[2], vertex[1]];
  }
  return [...vertex] as Vec3;
};

export const placedModelParts = (
  model: Pick<ParsedModel, "parts">,
  placement: ModelPlacement,
): { parts: ImportedModelPart[]; bounds: ModelBounds; anchor: Vec3; omittedFaces: number } => {
  if (!Number.isFinite(placement.scaleToMeters) || placement.scaleToMeters <= 0) {
    throw new Error("Model scale must be a positive number.");
  }
  if (placement.position.some((value) => !Number.isFinite(value))) {
    throw new Error("Model placement coordinates must be finite numbers.");
  }
  const angles = placement.rotation ?? [0, 0, 0];
  if (angles.some(value => !Number.isFinite(value))) {
    throw new Error("Model rotation angles must be finite numbers.");
  }
  const rotation = modelRotation(angles);
  const axisConverted = model.parts.map((part) => ({
    name: part.name,
    color: part.color,
    ...(part.ifc && { ifc: part.ifc }),
    faces: part.faces.map((face) => [...face]),
    vertices: part.vertices.map((vertex) =>
      convertUpAxis(vertex, placement.sourceUpAxis),
    ),
  }));
  const convertedBounds = calculateBounds(axisConverted);
  const anchor: Vec3 =
    placement.anchor === "bottom-center"
      ? [
          (convertedBounds.min[0] + convertedBounds.max[0]) / 2,
          (convertedBounds.min[1] + convertedBounds.max[1]) / 2,
          convertedBounds.min[2],
        ]
      : [0, 0, 0];
  const point = new Vector3();
  const parts = axisConverted.map((part) => ({
    ...part,
    vertices: part.vertices.map(([x, y, z]): Vec3 => {
      point.set(x - anchor[0], y - anchor[1], z - anchor[2])
        .multiplyScalar(placement.scaleToMeters).applyQuaternion(rotation);
      return [point.x + placement.position[0], point.y + placement.position[1], point.z + placement.position[2]];
    }),
  }));
  let omittedFaces = 0;
  for (const part of parts) {
    const faces = part.faces.filter(([a, b, c]) =>
      triangleHasArea(part.vertices[a!]!, part.vertices[b!]!, part.vertices[c!]!));
    if (faces.length === part.faces.length) {
      continue;
    }
    omittedFaces += part.faces.length - faces.length;
    // Removed triangles must not contribute unused vertices to bounds and measurements.
    const vertices: Vec3[] = [];
    const indices = new Map<number, number>();
    part.faces = faces.map(face => face.map(index => {
      const previous = indices.get(index);
      if (previous !== undefined) {
        return previous;
      }
      const next = vertices.length;
      vertices.push(part.vertices[index]!);
      indices.set(index, next);
      return next;
    }));
    part.vertices = vertices;
  }
  const displayParts = parts.filter(part => part.faces.length > 0);
  if (displayParts.length === 0) {
    throw new Error("The model has no triangles large enough to display at this scale.");
  }
  return { parts: displayParts, bounds: calculateBounds(displayParts), anchor, omittedFaces };
};

export type ModelImportOptions = Partial<Pick<ImportedModelSource,
  "unit" | "scaleMultiplier" | "sourceUpAxis" | "anchor" | "position" | "rotation">> & { name?: string };

export const prepareImportedModel = (
  model: ParsedModel, originalName: string, projectFilePath: string, options: ModelImportOptions,
) => {
  const unit = options.unit ?? model.defaultUnit;
  const scaleMultiplier = options.scaleMultiplier ?? 1;
  const source: ImportedModelSource = {
    format: model.format, originalName, projectFilePath, unit, scaleMultiplier,
    scaleToMeters: MODEL_UNIT_SCALE_TO_METERS[unit] * scaleMultiplier,
    sourceUpAxis: options.sourceUpAxis ?? model.defaultUpAxis,
    anchor: options.anchor ?? "bottom-center", position: options.position ?? [0, 0, 0],
    ...(options.rotation && { rotation: options.rotation }),
    ...(model.sha256 && { sha256: model.sha256 }),
  };
  if (model.stepSurfaceArea !== undefined) {
    source.stepSurfaceAreaM2 = model.stepSurfaceArea * source.scaleToMeters ** 2;
  }
  const { parts, bounds, omittedFaces } = placedModelParts(model, source);
  const warnings = [...model.warnings];
  if (omittedFaces) {
    warnings.push(`Omitted ${omittedFaces} display triangles below the mesh area tolerance. The project retains the original file.`);
  }
  if (model.parts.some(part => part.hasTexture)) {
    warnings.push("Model components use material colors. The original file retains its textures.");
  }
  if (warnings.length) {
    source.importWarnings = warnings;
  }
  return { name: options.name?.trim() || model.name, source, parts, bounds };
};

export const modelDimensions = (
  model: ParsedModel,
  scaleToMeters: number,
  sourceUpAxis: "Y" | "Z",
): Vec3 => {
  const converted = model.parts.map((part) => ({
    ...part,
    vertices: part.vertices.map((vertex) => convertUpAxis(vertex, sourceUpAxis)),
  }));
  return calculateBounds(converted).size.map(
    (value) => value * scaleToMeters,
  ) as Vec3;
};
