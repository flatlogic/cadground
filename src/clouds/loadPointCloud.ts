import { sourceMeshInstances } from "../geometry/sourceGeometry";
import {
  BufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  DoubleSide,
  Vector3,
} from "three";
import { PCDLoader } from "three/examples/jsm/loaders/PCDLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";

export interface LoadedPointCloud {
  geometry: BufferGeometry;
  name: string;
  sourceMesh?: Group;
  sourceMeshStatistics?: {
    vertexCount: number;
    faceCount: number;
  };
}

export interface PointCloudTransform {
  scale?: number;
  sourceUpAxis?: "Y" | "Z";
  centerOnGround?: boolean;
}

const extensionOf = (name: string): string => {
  const path = name.split(/[?#]/, 1)[0]!;
  return path.split(".").pop()?.toLowerCase() ?? "";
};

const applyTransform = (
  geometry: BufferGeometry,
  transform?: PointCloudTransform,
): Vector3 => {
  if (transform?.sourceUpAxis === "Y") {
    geometry.rotateX(Math.PI / 2);
  }
  if (transform?.scale !== undefined) {
    geometry.scale(transform.scale, transform.scale, transform.scale);
  }
  if (transform?.centerOnGround) {
    geometry.computeBoundingBox();
    const bounds = geometry.boundingBox;
    if (bounds) {
      const translation = new Vector3(
        -(bounds.min.x + bounds.max.x) / 2,
        -(bounds.min.y + bounds.max.y) / 2,
        -bounds.min.z,
      );
      geometry.translate(translation.x, translation.y, translation.z);
      return translation;
    }
  }
  return new Vector3();
};

const flattenGlbMeshes = (root: Group): BufferGeometry => {
  const instances = sourceMeshInstances(root, true);
  if (instances.length === 0) {
    throw new Error("The GLB contains no renderable triangle mesh.");
  }

  let vertexCount = 0;
  let indexCount = 0;
  let hasVertexColors = true;
  for (const instance of instances) {
    const position = instance.geometry.getAttribute("position")!;
    vertexCount += position.count;
    indexCount += instance.faceCount * 3;
    hasVertexColors &&= Boolean(instance.geometry.getAttribute("color"));
  }
  if (vertexCount >= 2 ** 32) {
    throw new Error("The GLB exceeds CADground's 32-bit vertex limit.");
  }

  const positions = new Float32Array(vertexCount * 3);
  const colors = hasVertexColors
    ? new Float32Array(vertexCount * 3)
    : undefined;
  const indices =
    vertexCount > 65_535
      ? new Uint32Array(indexCount)
      : new Uint16Array(indexCount);
  const point = new Vector3();
  let vertexOffset = 0;
  let indexOffset = 0;
  for (const instance of instances) {
    const sourcePositions = instance.geometry.getAttribute("position")!;
    const sourceColors = instance.geometry.getAttribute("color");
    for (let index = 0; index < sourcePositions.count; index += 1) {
      point
        .fromBufferAttribute(sourcePositions, index)
        .applyMatrix4(instance.matrix);
      const target = (vertexOffset + index) * 3;
      positions[target] = point.x;
      positions[target + 1] = point.y;
      positions[target + 2] = point.z;
      if (colors && sourceColors) {
        colors[target] = sourceColors.getX(index);
        colors[target + 1] = sourceColors.getY(index);
        colors[target + 2] = sourceColors.getZ(index);
      }
    }
    const sourceIndices = instance.geometry.getIndex();
    const sourceIndexCount = instance.faceCount * 3;
    for (let index = 0; index < sourceIndexCount; index += 1) {
      indices[indexOffset + index] =
        vertexOffset + (sourceIndices?.getX(index) ?? index);
    }
    vertexOffset += sourcePositions.count;
    indexOffset += sourceIndexCount;
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  if (colors) {
    geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  }
  if (indexCount > 0) geometry.setIndex(new BufferAttribute(indices, 1));
  return geometry;
};

const parseGlb = async (
  data: ArrayBuffer,
  transform?: PointCloudTransform,
): Promise<
  Pick<LoadedPointCloud, "geometry" | "sourceMesh" | "sourceMeshStatistics">
> => {
  const gltf = await new GLTFLoader().parseAsync(data, "");
  const sourceMesh = new Group();
  sourceMesh.name = "source-mesh";
  sourceMesh.add(gltf.scene);

  const geometry = flattenGlbMeshes(gltf.scene);
  const resolvedTransform: PointCloudTransform = {
    sourceUpAxis: "Y",
    ...transform,
  };
  const translation = applyTransform(geometry, resolvedTransform);
  if (resolvedTransform.sourceUpAxis === "Y") {
    sourceMesh.rotation.x = Math.PI / 2;
  }
  if (resolvedTransform.scale !== undefined) {
    sourceMesh.scale.setScalar(resolvedTransform.scale);
  }
  sourceMesh.position.copy(translation);
  sourceMesh.updateWorldMatrix(true, true);
  geometry.userData.sourceTransform = sourceMesh.matrix.toArray();
  return {
    geometry,
    sourceMesh: geometry.index ? sourceMesh : undefined,
    sourceMeshStatistics: {
      vertexCount: geometry.getAttribute("position").count,
      faceCount:
        (geometry.getIndex()?.count ?? 0) / 3,
    },
  };
};

const parsePointCloud = (
  data: ArrayBuffer,
  name: string,
  transform?: PointCloudTransform,
): LoadedPointCloud => {
  const extension = extensionOf(name);
  let geometry: BufferGeometry;

  if (extension === "pcd") {
    geometry = new PCDLoader().parse(data).geometry;
  } else if (extension === "ply") {
    geometry = new PLYLoader().parse(data);
  } else {
    throw new Error("CADground supports GLB, PCD, and PLY scene files.");
  }

  const translation = applyTransform(geometry, transform);
  const matrix = new Matrix4();
  if (transform?.sourceUpAxis === "Y") matrix.makeRotationX(Math.PI / 2);
  if (transform?.scale !== undefined) matrix.scale(new Vector3().setScalar(transform.scale));
  matrix.setPosition(translation);
  geometry.userData.sourceTransform = matrix.toArray();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  if (geometry.index) {
    geometry.computeVertexNormals();
    const sourceMesh = new Group();
    sourceMesh.userData.sourceTransform = geometry.userData.sourceTransform;
    sourceMesh.add(new Mesh(geometry.clone(), new MeshStandardMaterial({ color: 0xffffff, vertexColors: geometry.hasAttribute("color"), side: DoubleSide, roughness: 1 })));
    return { geometry, name, sourceMesh, sourceMeshStatistics: { vertexCount: geometry.getAttribute("position").count, faceCount: geometry.index.count / 3 } };
  }
  return { geometry, name };
};

export const loadSceneAssetData = async (
  data: ArrayBuffer,
  name: string,
  transform?: PointCloudTransform,
): Promise<LoadedPointCloud> => {
  if (extensionOf(name) === "glb") {
    const parsed = await parseGlb(data, transform);
    parsed.geometry.computeBoundingBox();
    parsed.geometry.computeBoundingSphere();
    return { ...parsed, name };
  }
  return parsePointCloud(data, name, transform);
};

export const loadPointCloudFile = async (
  file: File,
): Promise<LoadedPointCloud> =>
  loadSceneAssetData(await file.arrayBuffer(), file.name);

export const loadSceneAssetUrl = async (
  url: string,
  displayName?: string,
  transform?: PointCloudTransform,
): Promise<LoadedPointCloud> => {
  const sourceUrl = new URL(url, "http://localhost/");
  const projectPath = sourceUrl.searchParams.get("path");
  const sourceName = projectPath
    ? projectPath.split("/").pop()!
    : decodeURIComponent(sourceUrl.pathname.split("/").pop() || "point-cloud.pcd");
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Could not load ${displayName ?? sourceName} (${response.status}).`,
    );
  }
  const parsed = await loadSceneAssetData(
    await response.arrayBuffer(),
    sourceName,
    transform,
  );
  return {
    ...parsed,
    name: displayName ?? parsed.name,
  };
};

export const loadPointCloudUrl = loadSceneAssetUrl;
