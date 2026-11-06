import type { AnyShape } from "replicad";
import type { ReplicadLibrary } from "../cad/replicad";
import type { ImportedModelSource, MeshState, Vec3 } from "../core/types";
import { placedModelParts, stepDisplayParts, stepFileDigest } from "../import/modelImport";

export type ReadStepSource = (projectFilePath: string) => Promise<Blob>;

export const placedStepShape = async (
  replicad: ReplicadLibrary, source: ImportedModelSource, components: (MeshState | undefined)[],
  readSource?: ReadStepSource,
): Promise<AnyShape> => {
  if (!readSource) throw new Error(`STEP export requires the original project file ${source.projectFilePath}.`);
  let file: Blob;
  try {
    file = await readSource(source.projectFilePath);
  } catch (error) {
    throw new Error(`Could not read the original STEP file ${source.projectFilePath}. Restore it before exporting.`, { cause: error });
  }
  if (source.sha256 && await stepFileDigest(file) !== source.sha256) {
    throw new Error(`The original STEP file ${source.projectFilePath} has changed. Restore the imported version before exporting.`);
  }
  let shape = await replicad.importSTEP(file);
  try {
    // Also works for older scenes that only recorded placement and the original path.
    const parts = stepDisplayParts(replicad, shape, source.originalName);
    const placed = placedModelParts({ parts }, source);
    const matches = placed.parts.length === components.length && placed.parts.every((expected, i) => {
      const mesh = components[i];
      return mesh && !mesh.reference &&
        mesh.vertices.length === expected.vertices.length && mesh.faces.length === expected.faces.length &&
        expected.faces.every((f, j) => f.length === mesh.faces[j]!.length && f.every((v, k) => v === mesh.faces[j]![k])) &&
        expected.vertices.every((v, j) => v.every((x, k) => Math.abs(x - mesh.vertices[j]![k]!) <= 1e-8));
    });
    if (!matches) {
      throw new Error(`The scene meshes for ${source.originalName} differ from its original STEP geometry. Use STL for the edited meshes or reimport the STEP file.`);
    }
    if (source.sourceUpAxis === "Y") shape = shape.rotate(90, [0, 0, 0], [1, 0, 0]);
    if (source.anchor === "bottom-center") shape = shape.translate(placed.anchor.map(x => -x) as Vec3);
    if (source.scaleToMeters !== 1) shape = shape.scale(source.scaleToMeters, [0, 0, 0]);
    const axes: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (const [i, angle] of (source.rotation ?? []).entries()) {
      if (angle !== 0) shape = shape.rotate(angle, [0, 0, 0], axes[i]!);
    }
    return shape.translate(source.position);
  } catch (error) {
    shape.delete();
    throw error;
  }
};
