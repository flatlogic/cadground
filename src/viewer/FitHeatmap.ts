import { BufferAttribute, BufferGeometry, Color, DoubleSide, LineSegments, Matrix4, Mesh, MeshBasicMaterial, Vector3, type Group, type Material, type Points } from "three";
import type { CadgroundSnapshot, FitEvaluationOptions, FitFocusScope } from "../core/types";
import { DEFAULT_TOLERANCE, type FitAnalysis, type PointCloudSample } from "../fit/evaluateFit";
import { SUPPORT_LIMIT, UNMEASURED, type FitReply, type FitRequest, type FitSource, type ScanGeometry, type ModelSurface, type SurfaceDistances } from "../fit/heatmap";

export function scanGeometry(geometry: BufferGeometry, matrix: Matrix4): ScanGeometry {
  const position = geometry.getAttribute("position");
  let positions: Float32Array;
  if (position instanceof BufferAttribute && position.array instanceof Float32Array && position.itemSize === 3 && !position.normalized) {
    positions = position.array;
  } else {
    positions = new Float32Array(position.count * 3);
    const point = new Vector3();
    for (let i = 0; i < position.count; i++) {
      point.fromBufferAttribute(position, i).toArray(positions, i * 3);
    }
  }
  return { positions, indices: geometry.index?.array as ScanGeometry["indices"], matrix: matrix.toArray() };
}

interface Chunk {
  attribute: BufferAttribute;
  entities: Uint32Array;
  completed: number;
}

export type SampleProvider = (signal: AbortSignal) => Promise<PointCloudSample>;

// One worker owns the spatial indices for one source, model revision and scope.
// Keep the original colour attributes untouched. Changing a threshold only updates uniforms.
export class FitHeatmap {
  readonly controller = new AbortController();
  readonly tolerance = { value: DEFAULT_TOLERANCE };
  readonly outsideOnly = { value: false };
  readonly revision: number;
  readonly progressive: boolean;
  active = false;
  onModel = false;
  analysis?: FitAnalysis;
  error?: string;
  total = 0;
  completed = 0;
  private readonly worker = new Worker(new URL("../fit/heatmap.worker.ts", import.meta.url), { type: "module" });
  private readonly surfaces = new Map<string, SurfaceDistances>();
  private modelMeshes = new Map<string, { mesh: Mesh; surface: ModelSurface }>();
  private pendingSurface?: string;
  private readonly chunks = new WeakMap<Points, Chunk>();
  private pending?: { cloud: Points; chunk: Chunk };
  private resolve!: (analysis: FitAnalysis) => void;
  private reject!: (error: Error) => void;
  readonly result = new Promise<FitAnalysis>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });

  constructor(
    snapshot: CadgroundSnapshot,
    readonly options: FitEvaluationOptions,
    readonly focus: FitFocusScope | undefined,
    source: FitSource,
    sample: SampleProvider | undefined,
    private readonly clouds: () => Points[],
    private readonly changed: () => void,
    requireModel = true,
  ) {
    this.revision = snapshot.modelRevision;
    this.progressive = Boolean(sample);
    this.tolerance.value = options.tolerance ?? DEFAULT_TOLERANCE;
    this.worker.onerror = event => this.fail(new Error(event.message || "Heatmap worker failed to load."));
    this.worker.onmessageerror = () => this.fail(new Error("Could not read the heatmap worker response."));
    this.worker.onmessage = ({ data }: MessageEvent<FitReply>) => {
      if (this.controller.signal.aborted) {
        return;
      }
      switch (data.kind) {
        case "error":
          this.fail(new Error(data.message));
          return;
        case "sample":
          void sample!(this.controller.signal).then(cloud => {
            if (!this.controller.signal.aborted) {
              this.post({ kind: "sample", cloud });
            }
          }).catch(error => {
            if (!this.controller.signal.aborted) {
              this.fail(error);
            }
          });
          return;
        case "analysis":
          this.analysis = data.analysis;
          this.resolve(data.analysis);
          break;
        case "model": {
          this.pendingSurface = undefined;
          this.surfaces.set(data.key, data.surface);
          const target = this.modelMeshes.get(data.key);
          if (this.active && this.onModel && target) {
            this.applySurface(target.mesh, data.surface);
          }
          break;
        }
        case "points": {
          const { cloud, chunk } = this.pending!;
          this.pending = undefined;
          if (cloud.parent) {
            chunk.attribute.array.set(data.distances, chunk.completed);
            chunk.entities.set(data.entities, chunk.completed);
            chunk.attribute.addUpdateRange(chunk.completed, data.distances.length);
            chunk.attribute.needsUpdate = true;
            chunk.completed += data.distances.length;
          }
          break;
        }
      }
      this.update();
    };
    this.post({ kind: "start", snapshot, options, focus, source, requireModel });
  }

  private post(message: FitRequest, transfer: Transferable[] = []) {
    this.worker.postMessage(message, transfer);
  }

  dispose(message = "Heatmap cancelled.") {
    this.worker.terminate();
    this.controller.abort();
    this.active = false;
    this.pending = undefined;
    this.reject(new Error(message));
  }

  private fail(error: Error) {
    this.error = error.message;
    this.dispose(error.message);
    this.changed();
  }

  update() {
    this.total = 0;
    this.completed = 0;
    if (this.active && this.onModel) {
      this.total = this.modelMeshes.size;
      for (const [key, { surface }] of this.modelMeshes) {
        if (this.surfaces.has(key)) {
          this.completed++;
        } else if (!this.pendingSurface) {
          this.pendingSurface = key;
          this.post({ kind: "model", surface, key });
        }
      }
    } else if (this.active) {
      for (const cloud of this.clouds()) {
        if (!cloud.visible) {
          continue;
        }
        const positions = cloud.geometry.getAttribute("position");
        let chunk = this.chunks.get(cloud);
        if (!chunk) {
          let attribute = cloud.geometry.getAttribute("fitDistance") as BufferAttribute;
          if (!attribute) {
            attribute = new BufferAttribute(new Float32Array(positions.count), 1);
            cloud.geometry.setAttribute("fitDistance", attribute);
          }
          // A reused GPU buffer must lose the previous revision even if the
          // first partial update arrives before the next animation frame.
          attribute.array.fill(UNMEASURED);
          attribute.clearUpdateRanges();
          attribute.addUpdateRange(0, positions.count);
          attribute.needsUpdate = true;
          chunk = { completed: 0, attribute, entities: new Uint32Array(positions.count) };
          this.chunks.set(cloud, chunk);
        }
        this.total += positions.count;
        this.completed += chunk.completed;
        if (this.pending || chunk.completed === positions.count) {
          continue;
        }
        // Keep only one bounded batch in flight. Eviction or a camera change can
        // then deprioritise hidden nodes without queuing a whole cloud of work.
        this.pending = { cloud, chunk };
        const first = chunk.completed;
        const count = Math.min(16384, positions.count - first);
        const xyz = new Float32Array(count * 3);
        cloud.updateWorldMatrix(true, false);
        const point = new Vector3();
        for (let i = 0; i < count; i++) {
          point.fromBufferAttribute(positions, first + i).applyMatrix4(cloud.matrixWorld).toArray(xyz, i * 3);
        }
        const start = (cloud.userData.pointIdStart ?? 0) + first;
        this.post({ kind: "points", positions: xyz, start }, [xyz.buffer]);
      }
    }
    this.changed();
  }

  colourModel(group: Group) {
    this.modelMeshes.clear();
    group.updateWorldMatrix(true, true);
    for (const root of group.children) {
      if (root.userData.regionHelper) {
        continue;
      }
      for (const child of root.children) {
        if (child instanceof LineSegments) {
          child.visible = false;
        }
        if (!(child instanceof Mesh)) {
          continue;
        }
        const faceIds = child.geometry.userData.regionMeshFaceIds;
        const key = JSON.stringify([root.name, faceIds]);
        const geometry = scanGeometry(child.geometry, child.matrixWorld);
        const triangles = (geometry.indices?.length ?? geometry.positions.length / 3) / 3;
        // Bound extra display detail even on dense reconstructions.
        const budget = 300_000 / group.children.length;
        const depth = Math.max(0, Math.min(14, Math.floor(Math.log2(budget / Math.max(1, triangles)))));
        const surface = { ...geometry, id: root.name, faceIds, depth };
        this.modelMeshes.set(key, { mesh: child, surface });
        const material = new MeshBasicMaterial({ side: DoubleSide, clippingPlanes: child.material.clippingPlanes });
        child.material.dispose();
        child.material = material;
        this.shade(material, true);
        const cached = this.surfaces.get(key);
        if (cached) {
          this.applySurface(child, cached);
        } else {
          const count = child.geometry.getAttribute("position").count;
          child.geometry.setAttribute("fitDistance", new BufferAttribute(new Float32Array(count).fill(UNMEASURED), 1));
        }
      }
    }
    this.update();
  }

  private applySurface(mesh: Mesh, surface: SurfaceDistances) {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(surface.positions, 3));
    geometry.setAttribute("fitDistance", new BufferAttribute(surface.distances, 1));
    geometry.userData.regionMeshFaceIds = surface.faceIds;
    mesh.geometry.dispose();
    mesh.geometry = geometry;
  }

  inspect(cloud: Points, index: number) {
    const chunk = this.chunks.get(cloud);
    const distance = chunk?.attribute.getX(index) ?? UNMEASURED;
    const entityId = chunk && distance >= 0
      ? this.analysis?.result.entities[chunk.entities[index]!]!.id : undefined;
    return { distance, entityId };
  }

  shade(material: Material, onModel: boolean) {
    material.customProgramCacheKey = () => onModel ? "fit-model" : "fit-scan";
    material.onBeforeCompile = shader => {
      Object.assign(shader.uniforms, {
        fitTolerance: this.tolerance,
        fitOutsideOnly: this.outsideOnly,
        fitGood: { value: new Color(0x10ac66) },
        fitNear: { value: new Color(0xffbf32) },
        fitFar: { value: new Color(0xf34527) },
        fitBad: { value: new Color(0xb51038) },
        fitUnknown: { value: new Color(0x9ca8b6) },
        fitExcluded: { value: new Color(0x49566d) },
        fitUnsupported: { value: new Color(0x8054d6) },
      });
      shader.vertexShader = "attribute float fitDistance; varying float deviation;\n" +
        shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n deviation = fitDistance;");
      shader.fragmentShader = `
        varying float deviation;
        uniform float fitTolerance;
        uniform bool fitOutsideOnly;
        uniform vec3 fitGood, fitNear, fitFar, fitBad, fitUnknown, fitExcluded, fitUnsupported;
      ` + shader.fragmentShader.replace("#include <color_fragment>", `
        if (fitOutsideOnly && deviation <= fitTolerance) discard;
        float ratio = deviation / fitTolerance;
        if (deviation < -1.5) diffuseColor.rgb = fitExcluded;
        else if (deviation < 0.0) diffuseColor.rgb = fitUnknown;
        else if (ratio <= 1.0) diffuseColor.rgb = fitGood;
        else if (ratio <= 2.0) diffuseColor.rgb = mix(fitNear, fitFar, ratio - 1.0);
        else if (${onModel} && ratio > ${SUPPORT_LIMIT}.0) diffuseColor.rgb = fitUnsupported;
        else diffuseColor.rgb = mix(fitFar, fitBad, clamp((ratio - 2.0) / 2.0, 0.0, 1.0));
      `);
    };
    material.needsUpdate = true;
  }
}
