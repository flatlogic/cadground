import {
  BufferGeometry,
  Float32BufferAttribute,
  LoadingManager,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Vector3,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { BrowserSceneDocument } from "../bridge/protocol";
import type { RegionElementMembership } from "../core/types";
import { loadSceneAssetData } from "../clouds/loadPointCloud";
import {
  geometryTriangles,
  sourceMeshInstances,
  sourceSelectionMasks,
  objectSourceSelectionMasks,
  sourceRemovedPoints,
  sourceTopologyKey,
  type SourceMeshInstance,
} from "../geometry/sourceGeometry";
import {
  objectEffectiveVisibility,
  objectRegionElements,
  regionElements,
  regionVolumeExclusions,
  componentColor,
  validateRegionOwnership,
} from "../geometry/regionMembership";
import { pointRegionMaskHas } from "../geometry/pointRegionMask";
import { pointInsideSpatialVolume } from "../geometry/spatialVolume";
import { sceneSourceKey } from "../sceneIdentity";
import { cadTriangleGroups } from "./sceneTriangles";
import {
  excludedElements,
  scopedCadDocument,
  type ExportScope,
} from "./exportScope";

interface GlbJson {
  asset: { version: string; generator?: string };
  buffers?: Array<{ byteLength: number; uri?: string }>;
  bufferViews?: Array<{
    buffer: number;
    byteOffset?: number;
    byteLength: number;
  }>;
  images?: Array<{
    bufferView?: number;
    uri?: string;
    mimeType?: string;
    name?: string;
  }>;
  materials?: Array<Record<string, unknown>>;
  textures?: Array<Record<string, unknown>>;
  samplers?: Array<Record<string, unknown>>;
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  [key: string]: unknown;
}
export interface GlbSource {
  bytes: Uint8Array;
  name: string;
  coordinateSpace?: "scene";
}
export interface GlbExportResult {
  bytes: Uint8Array;
  extension: "glb";
  mimeType: string;
  counts: {
    sourceFaces: number;
    sourcePoints: number;
    cadTriangles: number;
    meshes: number;
  };
}

export const parseGlbContainer = (
  bytes: Uint8Array,
): { json: GlbJson; binary: Uint8Array } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.length < 20 ||
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== bytes.length
  ) {
    throw new Error("Expected a complete GLB 2 file.");
  }
  let json: GlbJson | undefined;
  let binary = new Uint8Array();
  for (let offset = 12; offset < bytes.length; ) {
    const length = view.getUint32(offset, true);
    const kind = view.getUint32(offset + 4, true);
    if (offset + 8 + length > bytes.length)
      throw new Error("Truncated GLB chunk.");
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (kind === 0x4e4f534a)
      json = JSON.parse(new TextDecoder().decode(data)) as GlbJson;
    if (kind === 0x004e4942) binary = new Uint8Array(data);
    offset += 8 + length;
  }
  if (!json) throw new Error("GLB JSON chunk is missing.");
  return { json, binary };
};

export const packGlb = (
  json: Record<string, unknown>,
  binary: Uint8Array,
): Uint8Array => {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonSize = Math.ceil(jsonBytes.length / 4) * 4;
  const binarySize = Math.ceil(binary.length / 4) * 4;
  const bytes = new Uint8Array(28 + jsonSize + binarySize);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, jsonSize, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(32, 20, 20 + jsonSize);
  bytes.set(jsonBytes, 20);
  view.setUint32(20 + jsonSize, binarySize, true);
  view.setUint32(24 + jsonSize, 0x004e4942, true);
  bytes.set(binary, 28 + jsonSize);
  return bytes;
};

const dataUri = (uri: string): Uint8Array => {
  const match = /^data:[^,]*;base64,([A-Za-z0-9+/=\s]+)$/.exec(uri);
  if (!match)
    throw new Error(
      "GLB export requires embedded buffers and textures; external resource URLs are not supported.",
    );
  return Uint8Array.from(atob(match[1]!), (char) => char.charCodeAt(0));
};

/** Uses the same glTF traversal and triangle conversion as the scan loader; no image decoding is required. */
export const loadGlbExportSource = async (
  source: GlbSource,
  transform?: number[],
) => {
  const { json, binary } = parseGlbContainer(source.bytes);
  for (const buffer of json.buffers ?? []) {
    if (buffer.uri) dataUri(buffer.uri);
  }
  const manager = new LoadingManager();
  manager.setURLModifier((uri) => {
    if (!uri.startsWith("data:") && !uri.startsWith("blob:"))
      throw new Error("GLB must contain embedded geometry.");
    return uri;
  });
  const loader = new GLTFLoader(manager);
  loader.register(() => ({
    name: "CADgroundExportMaterials",
    loadMaterial: async (index: number) => {
      const material = new MeshStandardMaterial();
      material.userData.sourceMaterial = index;
      return material;
    },
  }));
  const gltf = await loader.parseAsync(new Uint8Array(source.bytes).buffer, "");
  const rootTransform = transform
    ? new Matrix4().fromArray(transform)
    : new Matrix4().makeRotationX(Math.PI / 2);
  const instances = sourceMeshInstances(gltf.scene, true);
  for (const instance of instances) {
    if (
      (instance.mesh as Mesh & { isSkinnedMesh?: boolean }).isSkinnedMesh ||
      Object.keys(instance.geometry.morphAttributes).length
    ) {
      throw new Error(
        "Animated/skinned source geometry cannot be exported as an exact static selection.",
      );
    }
    instance.matrix.premultiply(rootTransform);
  }
  return { json, binary, instances, geometry: analysisGeometry(instances) };
};

export const analysisGeometry = (
  instances: SourceMeshInstance[],
): BufferGeometry => {
  const points: number[] = [];
  const indices: number[] = [];
  const colors: number[] = [];
  const hasColors = instances.some((instance) =>
    instance.geometry.hasAttribute("color"),
  );
  const point = new Vector3();
  for (const instance of instances) {
    const positions = instance.geometry.getAttribute("position");
    for (let id = 0; id < positions.count; id += 1) {
      point.fromBufferAttribute(positions, id).applyMatrix4(instance.matrix);
      points.push(point.x, point.y, point.z);
      if (hasColors) {
        const color = instance.geometry.getAttribute("color");
        colors.push(
          color ? color.getX(id) : 1,
          color ? color.getY(id) : 1,
          color ? color.getZ(id) : 1,
        );
      }
    }
    if (instance.faceCount > 0)
      for (const face of geometryTriangles(instance.geometry))
        indices.push(...face.map((id) => id + instance.vertexStart));
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(points, 3));
  if (hasColors)
    geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  if (indices.length) geometry.setIndex(indices);
  return geometry;
};

export const exportGlbScene = async (
  document: BrowserSceneDocument,
  scope: ExportScope,
  source?: GlbSource,
  includeSource = true,
): Promise<GlbExportResult> => {
  const views: Array<{
    buffer: number;
    byteOffset: number;
    byteLength: number;
  }> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const parts: Uint8Array[] = [];
  let byteLength = 0;
  const append = (bytes: Uint8Array): number => {
    const padding = (4 - (byteLength % 4)) % 4;
    parts.push(new Uint8Array(padding), bytes);
    byteLength += padding;
    views.push({
      buffer: 0,
      byteOffset: byteLength,
      byteLength: bytes.byteLength,
    });
    byteLength += bytes.byteLength;
    return views.length - 1;
  };
  const accessor = (
    values: number[],
    size: number,
    indices = false,
  ): number => {
    const array = indices ? new Uint32Array(values) : new Float32Array(values);
    const entry: Record<string, unknown> = {
      bufferView: append(new Uint8Array(array.buffer)),
      componentType: indices ? 5125 : 5126,
      count: values.length / size,
      type: ["", "SCALAR", "VEC2", "VEC3", "VEC4"][size],
    };
    if (size === 3) {
      entry.min = [0, 1, 2].map((axis) =>
        values.reduce(
          (min, value, i) => (i % 3 === axis ? Math.min(min, value) : min),
          Infinity,
        ),
      );
      entry.max = [0, 1, 2].map((axis) =>
        values.reduce(
          (max, value, i) => (i % 3 === axis ? Math.max(max, value) : max),
          -Infinity,
        ),
      );
    }
    accessors.push(entry);
    return accessors.length - 1;
  };
  const nodes: Array<Record<string, unknown> & { children?: number[] }> = [
    {
      name: "CADground (meters)",
      matrix: new Matrix4().makeRotationX(-Math.PI / 2).toArray(),
      children: [],
    },
  ];
  const meshes: Array<Record<string, unknown>> = [];
  const materials: Array<Record<string, unknown>> = [];
  const objectNodes = new Map<string, number>();
  for (const object of document.scene.objects) {
    objectNodes.set(object.id, nodes.length);
    nodes.push({
      name: object.name,
      extras: { cadgroundObjectId: object.id },
      children: [],
    });
  }
  for (const object of document.scene.objects) {
    const parent = object.parentObjectId
      ? objectNodes.get(object.parentObjectId)!
      : 0;
    nodes[parent]!.children!.push(objectNodes.get(object.id)!);
  }
  const addMesh = (
    name: string,
    primitive: Record<string, unknown>,
    matrix?: Matrix4,
    owner?: string,
  ): void => {
    const node = nodes.length;
    nodes.push({
      name,
      mesh: meshes.length,
      ...(matrix ? { matrix: matrix.toArray() } : {}),
    });
    meshes.push({ name, primitives: [primitive] });
    nodes[owner ? objectNodes.get(owner)! : 0]!.children!.push(node);
  };
  const counts = {
    sourceFaces: 0,
    sourcePoints: 0,
    cadTriangles: 0,
    meshes: 0,
  };
  const output: GlbJson = {
    asset: { version: "2.0", generator: "CADground" },
    scenes: [{ nodes: [0] }],
    scene: 0,
    nodes,
    meshes,
    materials,
    bufferViews: views,
    accessors,
  };
  const retainedSourceFaces = new Set<number>();
  let sourceExcludedFaces: Uint8Array | undefined;
  const scene = document.scene;
  const meshVisible = scope === "all" || scene.visibility.sourceMesh;
  const pointsVisible = scope === "all" || scene.visibility.pointCloud;
  const sourceVisible = includeSource && (meshVisible || pointsVisible);
  if (source && sourceVisible) {
    let geometry: BufferGeometry;
    let instances: SourceMeshInstance[];
    if (/\.glb$/i.test(source.name)) {
      const loaded = await loadGlbExportSource(
        source,
        scene.pointCloud.sourceTransform,
      );
      geometry = loaded.geometry;
      instances = loaded.instances;
      materials.push(...structuredClone(loaded.json.materials ?? []));
      output.textures = structuredClone(loaded.json.textures ?? []);
      output.samplers = structuredClone(loaded.json.samplers ?? []);
      output.images = (loaded.json.images ?? []).map((image) => {
        let data: Uint8Array;
        if (image.uri) {
          data = dataUri(image.uri);
        } else {
          const view = loaded.json.bufferViews?.[image.bufferView!];
          if (!view) throw new Error("GLB image buffer is missing.");
          const buffer = loaded.json.buffers?.[view.buffer];
          const bytes = buffer?.uri ? dataUri(buffer.uri) : loaded.binary;
          data = bytes.subarray(
            view.byteOffset ?? 0,
            (view.byteOffset ?? 0) + view.byteLength,
          );
        }
        const mimeType =
          image.mimeType ?? /^data:([^;,]+)/.exec(image.uri ?? "")?.[1];
        if (!mimeType) throw new Error("Embedded image has no MIME type.");
        return { name: image.name, mimeType, bufferView: append(data) };
      });
      output.extensionsUsed = (loaded.json.extensionsUsed ?? []).filter(
        (name) =>
          name.startsWith("KHR_materials_") ||
          name === "KHR_texture_transform" ||
          name === "KHR_texture_basisu" ||
          name === "EXT_texture_webp" ||
          name === "EXT_texture_avif",
      );
      output.extensionsRequired = (loaded.json.extensionsRequired ?? []).filter(
        (name) => output.extensionsUsed!.includes(name),
      );
    } else {
      const loaded = await loadSceneAssetData(
        new Uint8Array(source.bytes).buffer,
        source.name,
      );
      geometry = loaded.geometry;
      if (
        source.coordinateSpace !== "scene" &&
        scene.pointCloud.sourceTransform
      )
        geometry.applyMatrix4(
          new Matrix4().fromArray(scene.pointCloud.sourceTransform),
        );
      instances = geometry.index
        ? [
            {
              mesh: new Mesh(geometry),
              geometry,
              matrix: new Matrix4(),
              instance: 0,
              vertexStart: 0,
              faceStart: 0,
              faceCount: geometry.index.count / 3,
            },
          ]
        : [];
    }
    if (
      geometry.getAttribute("position").count !== scene.pointCloud.pointCount ||
      (scene.pointCloud.topology?.topologyKey &&
        scene.pointCloud.topology.topologyKey !== sourceTopologyKey(geometry))
    ) {
      throw new Error(
        "The original source no longer matches the saved geometry identity.",
      );
    }
    validateRegionOwnership(scene.objects, scene.regions, geometry);
    const sourceKey = sceneSourceKey(document.source);
    const excluded = sourceSelectionMasks(
      excludedElements(document),
      geometry,
      sourceKey,
    );
    sourceExcludedFaces = excluded.faces;
    const hiddenObjects =
      scope === "all"
        ? []
        : scene.objects.filter(
            (object) => !objectEffectiveVisibility(object, scene.objects),
          );
    const hidden = objectSourceSelectionMasks(
      hiddenObjects,
      scene.regions,
      geometry,
      sourceKey,
    );
    const owners = scene.objects.map((object) => ({
      object,
      masks: sourceSelectionMasks(
        objectRegionElements(object, scene.regions),
        geometry,
        sourceKey,
      ),
    }));
    const volumes = regionVolumeExclusions(scene.regions).map(
      (region) => region.volume,
    );
    const position = geometry.getAttribute("position");
    const excludedPoint = (id: number): boolean =>
      volumes.some((volume) =>
        pointInsideSpatialVolume(
          [position.getX(id), position.getY(id), position.getZ(id)],
          volume,
        ),
      );
    const defaultMaterial = (): number => {
      materials.push({
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0,
          roughnessFactor: 1,
        },
        doubleSided: true,
      });
      return materials.length - 1;
    };
    const attributeNames: Record<string, string> = {
      position: "POSITION",
      normal: "NORMAL",
      tangent: "TANGENT",
      uv: "TEXCOORD_0",
      uv1: "TEXCOORD_1",
      uv2: "TEXCOORD_2",
      uv3: "TEXCOORD_3",
      color: "COLOR_0",
    };
    for (const instance of instances) {
      if (!meshVisible || instance.faceCount === 0) continue;
      const byOwner = new Map<string, number[]>();
      let faceId = instance.faceStart;
      for (const triangle of geometryTriangles(instance.geometry)) {
        if (
          !pointRegionMaskHas(excluded.faces, faceId) &&
          !pointRegionMaskHas(hidden.faces, faceId) &&
          !triangle.some((id) => excludedPoint(id + instance.vertexStart))
        ) {
          const owner =
            owners.find((owner) =>
              pointRegionMaskHas(owner.masks.faces, faceId),
            )?.object.id ?? "";
          const ids = byOwner.get(owner) ?? [];
          ids.push(...triangle);
          byOwner.set(owner, ids);
          counts.sourceFaces += 1;
          retainedSourceFaces.add(faceId);
        }
        faceId += 1;
      }
      for (const [owner, ids] of byOwner) {
        const unique = [...new Set(ids)];
        const mapping = new Map(unique.map((id, i) => [id, i]));
        const attributes: Record<string, number> = {};
        for (const [name, attr] of Object.entries(
          instance.geometry.attributes,
        )) {
          const semantic =
            attributeNames[name] ??
            (name.startsWith("_") ? name.toUpperCase() : undefined);
          if (
            !semantic ||
            attr.count !== instance.geometry.getAttribute("position").count
          )
            continue;
          const values: number[] = [];
          for (const id of unique)
            for (let c = 0; c < attr.itemSize; c += 1)
              values.push(attr.getComponent(id, c));
          attributes[semantic] = accessor(values, attr.itemSize);
        }
        const mat = Array.isArray(instance.mesh.material)
          ? instance.mesh.material[0]!
          : instance.mesh.material;
        const material =
          typeof mat.userData.sourceMaterial === "number"
            ? mat.userData.sourceMaterial
            : defaultMaterial();
        addMesh(
          owner
            ? scene.objects.find((object) => object.id === owner)!.name
            : source.name,
          {
            attributes,
            indices: accessor(
              ids.map((id) => mapping.get(id)!),
              1,
              true,
            ),
            material,
            mode: 4,
          },
          instance.matrix,
          owner || undefined,
        );
      }
    }
    const pointOnlyIds = new Set(
      instances
        .filter((instance) => instance.faceCount === 0)
        .flatMap((instance) =>
          Array.from(
            { length: instance.geometry.getAttribute("position").count },
            (_, id) => id + instance.vertexStart,
          ),
        ),
    );
    if (
      pointsVisible &&
      (!meshVisible || !geometry.index || pointOnlyIds.size > 0)
    ) {
      const byOwner = new Map<string, number[]>();
      const excludedPoints = sourceRemovedPoints(geometry, excluded);
      const hiddenPoints = sourceRemovedPoints(geometry, hidden);
      for (let id = 0; id < position.count; id += 1) {
        if (meshVisible && geometry.index && !pointOnlyIds.has(id)) continue;
        if (
          pointRegionMaskHas(excludedPoints, id) ||
          pointRegionMaskHas(hiddenPoints, id) ||
          excludedPoint(id)
        )
          continue;
        const owner =
          owners.find((owner) => pointRegionMaskHas(owner.masks.points, id))
            ?.object.id ?? "";
        const ids = byOwner.get(owner) ?? [];
        ids.push(id);
        byOwner.set(owner, ids);
      }
      for (const [owner, ids] of byOwner) {
        const attributes: Record<string, number> = {};
        for (const name of ["position", "color"]) {
          const attr = geometry.getAttribute(name);
          if (!attr) continue;
          attributes[attributeNames[name]!] = accessor(
            ids.flatMap((id) =>
              Array.from({ length: attr.itemSize }, (_, c) =>
                attr.getComponent(id, c),
              ),
            ),
            attr.itemSize,
          );
        }
        addMesh(
          source.name,
          { attributes, mode: 0, material: defaultMaterial() },
          undefined,
          owner || undefined,
        );
        counts.sourcePoints += ids.length;
      }
    }
    geometry.dispose();
    for (const instance of instances) instance.geometry.dispose();
  } else if (!source && sourceVisible && scene.pointCloud.pointCount > 0) {
    throw new Error(
      "The original source is required for GLB export. Progressive COPC export is not supported.",
    );
  }
  const cad = scopedCadDocument(document, scope);
  for (const mesh of cad.scene.meshes) {
    if (mesh.reconstruction?.method !== "source-topology") continue;
    const original = scene.meshes.find(
      (candidate) => candidate.id === mesh.id,
    )!;
    const provenance = original.reconstruction!;
    if (
      provenance.sourceKey &&
      provenance.sourceKey !== sceneSourceKey(document.source)
    )
      continue;
    if (
      provenance.sourceTopologyKey &&
      scene.pointCloud.topology?.topologyKey &&
      provenance.sourceTopologyKey !== scene.pointCloud.topology.topologyKey
    ) {
      throw new Error(
        `Source extraction ${mesh.name} has stale topology; recreate it before exporting.`,
      );
    }
    if (!provenance.sourceFaceIds) {
      if (retainedSourceFaces.size)
        throw new Error(
          `Recreate source extraction ${mesh.name} before combined GLB export; its legacy record has no exact source-face mapping.`,
        );
      continue;
    }
    // Scoped CAD filtering may remove polygons; resolve original IDs by their unchanged vertex lists.
    const idsByFace = new Map(
      original.faces.map((face, index) => [
        face.join(","),
        provenance.sourceFaceIds![index]!,
      ]),
    );
    mesh.faces = mesh.faces.filter((face) => {
      const id = idsByFace.get(face.join(","))!;
      return (
        !retainedSourceFaces.has(id) &&
        !(sourceExcludedFaces && pointRegionMaskHas(sourceExcludedFaces, id))
      );
    });
  }
  for (const group of cadTriangleGroups(cad.scene)) {
    if (!group.triangles.length) continue;
    const color = parseInt(
      componentColor(group.id, group.color, scene.objects).replace("#", ""),
      16,
    );
    // Stored CAD colors are sRGB; glTF material factors are linear.
    const linear = (channel: number): number =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    materials.push({
      pbrMetallicRoughness: {
        baseColorFactor: [
          linear(((color >> 16) & 255) / 255),
          linear(((color >> 8) & 255) / 255),
          linear((color & 255) / 255),
          1,
        ],
        metallicFactor: 0,
        roughnessFactor: 0.8,
      },
      doubleSided: true,
    });
    const positions = group.triangles.flatMap((triangle) => [
      ...triangle.a,
      ...triangle.b,
      ...triangle.c,
    ]);
    const owner = scene.objects.find(
      (object) =>
        object.componentIds.includes(group.id) ||
        objectRegionElements(object, scene.regions).some(
          (item) => item.kind === "components" && item.ids.includes(group.id),
        ),
    );
    addMesh(
      group.name,
      {
        attributes: { POSITION: accessor(positions, 3) },
        material: materials.length - 1,
        mode: 4,
      },
      undefined,
      owner?.id,
    );
    counts.cadTriangles += group.triangles.length;
  }
  counts.meshes = meshes.length;
  if (!meshes.length)
    throw new Error("No eligible geometry remains in this export scope.");
  const binary = new Uint8Array(byteLength);
  let offset = 0;
  for (const part of parts) {
    binary.set(part, offset);
    offset += part.byteLength;
  }
  output.buffers = [{ byteLength }];
  return {
    bytes: packGlb(output, binary),
    extension: "glb",
    mimeType: "model/gltf-binary",
    counts,
  };
};
