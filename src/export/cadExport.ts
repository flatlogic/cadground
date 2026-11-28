import { scopedCadDocument, type ExportScope } from "./exportScope";
import type { AnyShape, Shape3D, Wire } from "replicad";
import type { BrowserSceneDocument } from "../bridge/protocol";
import type { ShapeState } from "../core/types";
import { loadReplicad, type ReplicadLibrary } from "../cad/replicad";
import { placedStepShape, type ReadStepSource } from "./importedStep";
import { exactCurvedFace } from "./exactCurvedFace";
import {
  cadTriangleGroups,
  planeSurfaceLoops,
  type CadTriangle,
  type CadTriangleGroup,
} from "./sceneTriangles";

export type CadExportFormat = "step" | "stl";

export interface CadExportResult {
  bytes: Uint8Array;
  extension: CadExportFormat;
  mimeType: string;
}

const deleteShape = (shape: AnyShape, label: string): void => {
  try {
    shape.delete();
  } catch (error) {
    console.error(`Could not release the OpenCascade shape for ${label}.`, error);
  }
};

const clippedExactShape = (
  replicad: ReplicadLibrary,
  state: ShapeState,
): Shape3D | undefined => {
  let shape: Shape3D;
  if (state.kind === "box") {
    const { size } = state.parameters as {
      size: [number, number, number];
    };
    shape = replicad.makeBox(
      [-size[0] / 2, -size[1] / 2, -size[2] / 2],
      [size[0] / 2, size[1] / 2, size[2] / 2],
    );
    const rotation = state.rotation ?? [0, 0, 0];
    if (rotation[0] !== 0) {
      shape = shape.rotate(rotation[0], [0, 0, 0], [1, 0, 0]);
    }
    if (rotation[1] !== 0) {
      shape = shape.rotate(rotation[1], [0, 0, 0], [0, 1, 0]);
    }
    if (rotation[2] !== 0) {
      shape = shape.rotate(rotation[2], [0, 0, 0], [0, 0, 1]);
    }
  } else if (state.kind === "sphere") {
    const { radius } = state.parameters as { radius: number };
    shape = replicad.makeSphere(radius);
  } else {
    const { radius, height } = state.parameters as {
      radius: number;
      height: number;
    };
    shape = replicad.makeCylinder(
      radius,
      height,
      [0, 0, -height / 2],
      [0, 0, 1],
    );
  }
  shape = shape.translate(state.position);
  if (!state.cut) {
    return shape;
  }

  const boundingBox = shape.boundingBox;
  const [minimum, maximum] = boundingBox.bounds;
  boundingBox.delete();
  const cut = state.cut;
  if (
    (cut.keep === "above" && cut.z <= minimum[2]) ||
    (cut.keep === "below" && cut.z >= maximum[2])
  ) {
    return shape;
  }
  if (
    (cut.keep === "above" && cut.z >= maximum[2]) ||
    (cut.keep === "below" && cut.z <= minimum[2])
  ) {
    deleteShape(shape, state.name);
    return undefined;
  }

  const padding = Math.max(
    maximum[0] - minimum[0],
    maximum[1] - minimum[1],
    maximum[2] - minimum[2],
    1,
  );
  const clipMinimum: [number, number, number] = [
    minimum[0] - padding,
    minimum[1] - padding,
    cut.keep === "above" ? cut.z : minimum[2] - padding,
  ];
  const clipMaximum: [number, number, number] = [
    maximum[0] + padding,
    maximum[1] + padding,
    cut.keep === "above" ? maximum[2] + padding : cut.z,
  ];
  const clippingBox = replicad.makeBox(clipMinimum, clipMaximum);
  try {
    const clipped = shape.intersect(clippingBox);
    deleteShape(shape, state.name);
    return clipped;
  } catch (error) {
    deleteShape(shape, state.name);
    throw error;
  } finally {
    deleteShape(clippingBox, `${state.name} clipping box`);
  }
};

const triangleCompound = (
  replicad: ReplicadLibrary,
  group: CadTriangleGroup,
): AnyShape | undefined => {
  if (group.triangles.length === 0) {
    return undefined;
  }
  const faces: AnyShape[] = [];
  try {
    for (const triangle of group.triangles) {
      faces.push(
        replicad.makePolygon([triangle.a, triangle.b, triangle.c]),
      );
    }
    return replicad.makeCompound(faces);
  } catch (error) {
    for (const face of faces) {
      deleteShape(face, group.name);
    }
    throw error;
  }
};

const wireFromLoop = (
  replicad: ReplicadLibrary,
  points: readonly [number, number, number][],
  label: string,
): Wire => {
  const edges = points.map((point, index) =>
    replicad.makeLine(point, points[(index + 1) % points.length]!),
  );
  try {
    return replicad.assembleWire(edges);
  } finally {
    for (const edge of edges) {
      deleteShape(edge, `${label} edge`);
    }
  }
};

const exactPlaneFace = (
  replicad: ReplicadLibrary,
  surface: BrowserSceneDocument["scene"]["surfaces"][number],
): AnyShape => {
  const loops = planeSurfaceLoops(surface);
  if (loops.holes.length === 0) {
    return replicad.makePolygon(loops.outer);
  }
  const outerFace = replicad.makePolygon(loops.outer);
  const holeWires: Wire[] = [];
  try {
    for (const [index, hole] of loops.holes.entries()) {
      holeWires.push(
        wireFromLoop(replicad, hole, `${surface.name} hole ${index + 1}`),
      );
    }
    return replicad.addHolesInFace(outerFace, holeWires);
  } finally {
    deleteShape(outerFace, `${surface.name} outer face`);
    for (const wire of holeWires) {
      deleteShape(wire, `${surface.name} hole wire`);
    }
  }
};

const exportStep = async (
  document: BrowserSceneDocument,
  readSource?: ReadStepSource,
): Promise<CadExportResult> => {
  const replicad = await loadReplicad();
  const shapes: Array<{
    shape: AnyShape;
    name: string;
    color: string;
  }> = [];
  try {
    for (const state of document.scene.shapes) {
      const shape = clippedExactShape(replicad, state);
      if (shape) {
        shapes.push({ shape, name: state.name, color: state.color });
      }
    }
    for (const state of document.scene.surfaces) {
      shapes.push({
        shape: state.kind === "plane"
          ? exactPlaneFace(replicad, state)
          : exactCurvedFace(replicad, state),
        name: state.name,
        color: state.color,
      });
    }
    const meshes = new Map(document.scene.meshes.map(mesh => [mesh.id, mesh]));
    const exactMeshIds = new Set<string>();
    for (const object of document.scene.objects ?? []) {
      if (object.importedModel?.format !== "step") continue;
      const components = object.componentIds.map(id => meshes.get(id));
      const shape = await placedStepShape(replicad, object.importedModel, components, readSource);
      shapes.push({ shape, name: object.name, color: object.color });
      for (const id of object.componentIds) exactMeshIds.add(id);
    }
    const triangleGroups = cadTriangleGroups({
      shapes: [],
      surfaces: [],
      meshes: document.scene.meshes.filter(mesh => !exactMeshIds.has(mesh.id)),
    });
    for (const group of triangleGroups) {
      const shape = triangleCompound(replicad, group);
      if (shape) {
        shapes.push({ shape, name: group.name, color: group.color });
      }
    }
    if (shapes.length === 0) {
      throw new Error(
        "The scene has no reconstructed CAD geometry to export. Reference meshes are not included.",
      );
    }
    let blob: Blob;
    try {
      blob = replicad.exportSTEP(shapes, { modelUnit: "M", unit: "MM" });
    } finally {
      // OpenCascade shares this setting between writers and readers in the same process.
      replicad.getOC().Interface_Static.SetCVal("xstep.cascade.unit", "MM");
    }
    return {
      bytes: new Uint8Array(await blob.arrayBuffer()),
      extension: "step",
      mimeType: "model/step",
    };
  } finally {
    for (const entry of shapes) {
      deleteShape(entry.shape, entry.name);
    }
  }
};

const allTriangles = (document: BrowserSceneDocument): CadTriangle[] =>
  cadTriangleGroups(document.scene).flatMap((group) => group.triangles);

const writeStlVector = (
  view: DataView,
  offset: number,
  vector: readonly number[],
  scale: number,
): number => {
  view.setFloat32(offset, vector[0]! * scale, true);
  view.setFloat32(offset + 4, vector[1]! * scale, true);
  view.setFloat32(offset + 8, vector[2]! * scale, true);
  return offset + 12;
};

const triangleNormal = (triangle: CadTriangle): [number, number, number] => {
  const ab = [
    triangle.b[0] - triangle.a[0],
    triangle.b[1] - triangle.a[1],
    triangle.b[2] - triangle.a[2],
  ];
  const ac = [
    triangle.c[0] - triangle.a[0],
    triangle.c[1] - triangle.a[1],
    triangle.c[2] - triangle.a[2],
  ];
  const normal: [number, number, number] = [
    ab[1]! * ac[2]! - ab[2]! * ac[1]!,
    ab[2]! * ac[0]! - ab[0]! * ac[2]!,
    ab[0]! * ac[1]! - ab[1]! * ac[0]!,
  ];
  const length = Math.hypot(...normal);
  return [normal[0] / length, normal[1] / length, normal[2] / length];
};

const exportStl = (document: BrowserSceneDocument): CadExportResult => {
  const triangles = allTriangles(document);
  if (triangles.length === 0) {
    throw new Error(
      "The scene has no reconstructed CAD geometry to export. Reference meshes are not included.",
    );
  }
  if (triangles.length > 0xffff_ffff) {
    throw new Error("The reconstructed scene exceeds the STL triangle limit.");
  }
  const buffer = new ArrayBuffer(84 + triangles.length * 50);
  const bytes = new Uint8Array(buffer);
  const header = new TextEncoder().encode(
    "CADground binary STL · millimeters",
  );
  bytes.set(header.subarray(0, 80));
  const view = new DataView(buffer);
  view.setUint32(80, triangles.length, true);
  let offset = 84;
  for (const triangle of triangles) {
    offset = writeStlVector(view, offset, triangleNormal(triangle), 1);
    offset = writeStlVector(view, offset, triangle.a, 1_000);
    offset = writeStlVector(view, offset, triangle.b, 1_000);
    offset = writeStlVector(view, offset, triangle.c, 1_000);
    view.setUint16(offset, 0, true);
    offset += 2;
  }
  return {
    bytes,
    extension: "stl",
    mimeType: "model/stl",
  };
};

export const exportCadScene = async (
  document: BrowserSceneDocument,
  format: CadExportFormat,
  readSource?: ReadStepSource,
  scope?: ExportScope,
): Promise<CadExportResult> => {
  if (scope) {
    document = scopedCadDocument(document, scope);
  }
  if (format === "step") {
    return exportStep(document, readSource);
  }
  if (format === "stl") {
    return exportStl(document);
  }
  throw new Error(`Unsupported CAD export format: ${String(format)}.`);
};
