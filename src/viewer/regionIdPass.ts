import {
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  GLSL3,
  Material,
  Mesh,
  NearestFilter,
  NoBlending,
  Points,
  RawShaderMaterial,
  Scene,
  Vector4,
  WebGLRenderTarget,
  type Camera,
  type Plane,
  type Texture,
  type WebGLRenderer,
} from "three";
import {
  meshRegionHit,
  regionHitKey,
  type RegionBrushTargets,
  type RegionHit,
  type RegionPickMesh,
} from "./regionPicking";

type PickMaterial = Material & {
  map?: Texture | null;
  alphaMap?: Texture | null;
  alphaTest?: number;
  clippingPlanes?: Plane[] | null;
};

const idMaterial = (
  source: PickMaterial,
  planes: readonly Plane[],
  height: number,
  pointSize = 0,
  perspective = true,
): RawShaderMaterial => {
  if (source.map?.matrixAutoUpdate) source.map.updateMatrix();
  if (source.alphaMap?.matrixAutoUpdate) source.alphaMap.updateMatrix();
  const clipPlanes = [...planes, ...(source.clippingPlanes ?? [])];
  return new RawShaderMaterial({
    glslVersion: GLSL3,
    uniforms: {
      clipPlanes: {
        value: clipPlanes.map(
          (plane) => new Vector4(...plane.normal.toArray(), plane.constant),
        ),
      },
      pointSize: { value: pointSize },
      viewportHeight: { value: height },
      perspective: { value: perspective },
      colorMap: { value: source.map ?? null },
      alphaMap: { value: source.alphaMap ?? null },
      alphaTest: { value: source.alphaTest ?? 0 },
      mapTransform: { value: source.map?.matrix },
      alphaMapTransform: { value: source.alphaMap?.matrix },
    },
    defines: {
      CLIP_COUNT: clipPlanes.length,
      ...(source.map ? { HAS_MAP: 1 } : {}),
      ...(source.alphaMap ? { HAS_ALPHA_MAP: 1 } : {}),
    },
    vertexShader: `
      precision highp float;
      uniform mat4 modelMatrix, viewMatrix, projectionMatrix;
      uniform float pointSize, viewportHeight;
      uniform bool perspective;
      in vec3 position;
      in vec4 pickColor;
      in vec2 uv;
      out vec3 worldPoint;
      out vec2 textureUv;
      flat out vec4 elementColor;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vec4 camera = viewMatrix * world;
        worldPoint = world.xyz;
        textureUv = uv;
        elementColor = pickColor;
        gl_Position = projectionMatrix * camera;
        gl_PointSize = perspective ? max(1.0, pointSize * viewportHeight / max(0.0001, -2.0 * camera.z)) : max(1.0, pointSize);
      }
    `,
    fragmentShader: `
      precision highp float;
      in vec3 worldPoint;
      in vec2 textureUv;
      flat in vec4 elementColor;
      out vec4 outputColor;
      uniform float alphaTest;
      #if CLIP_COUNT > 0
      uniform vec4 clipPlanes[CLIP_COUNT];
      #endif
      #ifdef HAS_MAP
      uniform sampler2D colorMap;
      uniform mat3 mapTransform;
      #endif
      #ifdef HAS_ALPHA_MAP
      uniform sampler2D alphaMap;
      uniform mat3 alphaMapTransform;
      #endif
      void main() {
        #if CLIP_COUNT > 0
        for (int i = 0; i < CLIP_COUNT; i++) {
          if (dot(clipPlanes[i].xyz, worldPoint) + clipPlanes[i].w < 0.0) discard;
        }
        #endif
        float alpha = 1.0;
        #ifdef HAS_MAP
        alpha *= texture(colorMap, (mapTransform * vec3(textureUv, 1.0)).xy).a;
        #endif
        #ifdef HAS_ALPHA_MAP
        alpha *= texture(alphaMap, (alphaMapTransform * vec3(textureUv, 1.0)).xy).g;
        #endif
        if (alpha < alphaTest) discard;
        outputColor = elementColor;
      }
    `,
    side: source.side,
    depthTest: true,
    depthWrite: true,
    blending: NoBlending,
    transparent: false,
    toneMapped: false,
  });
};

export const createRegionIdMesh = (
  entry: RegionPickMesh,
  colorForFace: (face: number) => number[],
  planes: readonly Plane[],
  height: number,
): Mesh => {
  const source = entry.mesh.geometry;
  const geometry = source.index ? source.toNonIndexed() : source.clone();
  const colors: number[] = [];
  for (
    let face = 0;
    face < geometry.getAttribute("position").count / 3;
    face += 1
  ) {
    const color = colorForFace(face);
    colors.push(...color, ...color, ...color);
  }
  geometry.setAttribute("pickColor", new Float32BufferAttribute(colors, 4));
  if (!geometry.hasAttribute("uv"))
    geometry.setAttribute(
      "uv",
      new Float32BufferAttribute(
        new Float32Array(geometry.getAttribute("position").count * 2),
        2,
      ),
    );
  const sourceMaterials = Array.isArray(entry.mesh.material)
    ? entry.mesh.material
    : [entry.mesh.material];
  const materials = sourceMaterials.map((material) =>
    idMaterial(material, planes, height),
  );
  const mesh = new Mesh(
    geometry,
    Array.isArray(entry.mesh.material) ? materials : materials[0],
  );
  mesh.matrixAutoUpdate = false;
  mesh.matrix.copy(entry.mesh.matrixWorld);
  mesh.frustumCulled = false;
  return mesh;
};

/** A single shared depth buffer prevents picking points through visible mesh/CAD surfaces. */
export const renderRegionIds = (
  renderer: WebGLRenderer,
  camera: Camera,
  width: number,
  height: number,
  meshes: readonly RegionPickMesh[],
  clouds: readonly Points[],
  targets: RegionBrushTargets,
  planes: readonly Plane[],
  pointSize: number,
): { rgba: Uint8Array; hits: RegionHit[] } => {
  const hits: RegionHit[] = [];
  const ids = new Map<string, number>();
  const encode = (hit?: RegionHit): number[] => {
    if (!hit) {
      return [0, 0, 0, 0];
    }
    const key = regionHitKey(hit);
    let id = ids.get(key);
    if (id === undefined) {
      hits.push(hit);
      id = hits.length;
      ids.set(key, id);
    }
    return [
      id & 255,
      (id >>> 8) & 255,
      (id >>> 16) & 255,
      (id >>> 24) & 255,
    ].map((value) => value / 255);
  };
  const scene = new Scene();
  const geometries: BufferGeometry[] = [];
  const materials: RawShaderMaterial[] = [];
  const target = new WebGLRenderTarget(width, height, {
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: true,
  });
  const previousTarget = renderer.getRenderTarget();
  const previousColor = renderer.getClearColor(new Color());
  const previousAlpha = renderer.getClearAlpha();
  try {
    for (const entry of meshes) {
      const mesh = createRegionIdMesh(
        entry,
        (face) => encode(meshRegionHit(entry, face, targets)),
        planes,
        height,
      );
      geometries.push(mesh.geometry);
      materials.push(
        ...((Array.isArray(mesh.material)
          ? mesh.material
          : [mesh.material]) as RawShaderMaterial[]),
      );
      scene.add(mesh);
    }
    for (const cloud of clouds) {
      const geometry = cloud.geometry.clone();
      const count = geometry.getAttribute("position").count;
      const pointIds = geometry.getAttribute("point_id");
      const colors: number[] = [];
      for (let index = 0; index < count; index += 1) {
        colors.push(
          ...encode(
            targets.points
              ? { kind: "point", id: pointIds?.getX(index) ?? index }
              : undefined,
          ),
        );
      }
      geometry.setAttribute("pickColor", new Float32BufferAttribute(colors, 4));
      geometry.setAttribute(
        "uv",
        new Float32BufferAttribute(new Float32Array(count * 2), 2),
      );
      geometries.push(geometry);
      const material = idMaterial(
        cloud.material as Material,
        planes,
        height,
        pointSize,
        camera.projectionMatrix.elements[11] === -1,
      );
      materials.push(material);
      const points = new Points(geometry, material);
      points.matrixAutoUpdate = false;
      points.matrix.copy(cloud.matrixWorld);
      points.frustumCulled = false;
      scene.add(points);
    }
    renderer.setRenderTarget(target);
    renderer.setClearColor(0, 0);
    renderer.clear(true, true, true);
    renderer.render(scene, camera);
    const rgba = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, rgba);
    return { rgba, hits };
  } finally {
    renderer.setRenderTarget(previousTarget);
    renderer.setClearColor(previousColor, previousAlpha);
    for (const geometry of geometries) {
      geometry.dispose();
    }
    for (const material of materials) {
      material.dispose();
    }
    target.dispose();
  }
};
