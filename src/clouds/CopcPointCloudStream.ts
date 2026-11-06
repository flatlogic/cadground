import {
  Box3,
  BufferGeometry,
  Frustum,
  Matrix4,
  Sphere,
  Uint32BufferAttribute,
  Uint8BufferAttribute,
  Vector3,
  Float32BufferAttribute,
} from "three";
import {
  Bounds,
  Copc,
  type Copc as CopcDocument,
  type Getter,
  type Hierarchy,
} from "copc";
import {
  createLazPerf,
  type LazPerf,
} from "laz-perf";
import lazPerfWasmUrl from "laz-perf/lib/web/laz-perf.wasm?url";
import type { PreviewCoordinateTransform, Vec3Tuple } from "../conversion/types";

export interface CopcViewDetailRequest {
  cameraPosition: Vec3Tuple;
  viewProjectionMatrix: number[];
  viewportWidth: number;
  viewportHeight: number;
  verticalFieldOfViewDegrees?: number;
  verticalSpan?: number;
}

export interface CopcPointBatch {
  key: string;
  geometry: BufferGeometry;
  pointIdStart: number;
  pointIdEnd: number;
}

export interface CopcStreamState {
  sourcePointCount: number;
  residentPointCount: number;
  visiblePointCount: number;
  loadedNodeCount: number;
  totalNodeCount: number;
  refining: boolean;
  rangeRequestCount: number;
  fetchedBytes: number;
  lastError?: string;
}

interface CopcNodeRecord {
  key: string;
  depth: number;
  pointIdStart: number;
  pointIdEnd: number;
  node: Hierarchy.Node;
  bounds: Box3;
}

export interface CopcPointCloudStreamOptions {
  url: string;
  coordinateTransform?: PreviewCoordinateTransform;
  onBatch: (batch: CopcPointBatch) => void;
  onEvict: (key: string) => void;
  onVisibility: (keys: ReadonlySet<string>) => void;
  onState: (state: CopcStreamState) => void;
}

const DETAIL_PIXEL_THRESHOLD = 1;
const VISIBLE_POINTS_PER_PIXEL = 2;
const MAX_RESIDENT_POINT_COUNT = 12_000_000;

const parseKey = (key: string): [number, number, number, number] => {
  const values = key.split("-").map(Number);
  if (
    values.length !== 4 ||
    values.some((value) => !Number.isInteger(value) || value < 0)
  ) {
    throw new Error(`Invalid COPC hierarchy key: ${key}`);
  }
  return values as [number, number, number, number];
};

const compareKeys = (left: string, right: string): number => {
  const a = parseKey(left);
  const b = parseKey(right);
  for (let index = 0; index < 4; index += 1) {
    const difference = a[index]! - b[index]!;
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

const linearColorByte = (value: number): number => {
  const srgb = Math.min(1, Math.max(0, value > 255 ? value / 65_535 : value / 255));
  const linear = srgb <= 0.04045
    ? srgb / 12.92
    : ((srgb + 0.055) / 1.055) ** 2.4;
  return Math.round(linear * 255);
};

const localBounds = (
  sourceBounds: readonly number[],
  origin: Vec3Tuple,
): Box3 =>
  new Box3(
    new Vector3(
      sourceBounds[0]! - origin[0],
      sourceBounds[1]! - origin[1],
      sourceBounds[2]! - origin[2],
    ),
    new Vector3(
      sourceBounds[3]! - origin[0],
      sourceBounds[4]! - origin[1],
      sourceBounds[5]! - origin[2],
    ),
  );

export class CopcPointCloudStream {
  private readonly url: string;
  private readonly origin: Vec3Tuple;
  private readonly onBatch: CopcPointCloudStreamOptions["onBatch"];
  private readonly onEvict: CopcPointCloudStreamOptions["onEvict"];
  private readonly onVisibility: CopcPointCloudStreamOptions["onVisibility"];
  private readonly onState: CopcPointCloudStreamOptions["onState"];
  private readonly loadedKeys = new Set<string>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly loadedRecords = new Map<string, CopcNodeRecord>();
  private readonly getter: Getter;
  private document?: CopcDocument;
  private lazPerf?: LazPerf;
  private records: CopcNodeRecord[] = [];
  private decodeQueue = Promise.resolve();
  private activeViewRequest?: CopcViewDetailRequest;
  private activeVisibleKeys = new Set<string>();
  private readonly lastUsed = new Map<string, number>();
  private viewSequence = 0;
  private activeRefinementCount = 0;
  private disposed = false;
  private rangeRequestCount = 0;
  private fetchedBytes = 0;
  private state: CopcStreamState = {
    sourcePointCount: 0,
    residentPointCount: 0,
    visiblePointCount: 0,
    loadedNodeCount: 0,
    totalNodeCount: 0,
    refining: true,
    rangeRequestCount: 0,
    fetchedBytes: 0,
  };

  private constructor(options: CopcPointCloudStreamOptions) {
    this.url = options.url;
    this.origin = options.coordinateTransform?.sourceOrigin ?? [0, 0, 0];
    this.onBatch = options.onBatch;
    this.onEvict = options.onEvict;
    this.onVisibility = options.onVisibility;
    this.onState = options.onState;
    this.getter = async (begin, end) => {
      if (this.disposed) {
        throw new Error("The COPC stream was disposed.");
      }
      const response = await fetch(this.url, {
        headers: { Range: `bytes=${begin}-${end - 1}` },
      });
      if (response.status !== 206) {
        throw new Error(
          `COPC range ${begin}-${end - 1} returned HTTP ${response.status}, not 206.`,
        );
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== end - begin) {
        throw new Error(
          `COPC range ${begin}-${end - 1} returned ${bytes.byteLength} bytes; expected ${end - begin}.`,
        );
      }
      this.rangeRequestCount += 1;
      this.fetchedBytes += bytes.byteLength;
      this.publish();
      return bytes;
    };
  }

  static async create(
    options: CopcPointCloudStreamOptions,
  ): Promise<CopcPointCloudStream> {
    const stream = new CopcPointCloudStream(options);
    await stream.initialize();
    return stream;
  }

  snapshot(): CopcStreamState {
    return structuredClone(this.state);
  }

  sourceBounds(): Box3 {
    if (!this.document) {
      throw new Error("The COPC stream is not initialized.");
    }
    return localBounds(
      [...this.document.header.min, ...this.document.header.max],
      this.origin,
    );
  }

  async loadInitialDetail(): Promise<void> {
    const minimumDepth = Math.min(...this.records.map(({ depth }) => depth));
    const initial = this.records.filter(({ depth }) => depth === minimumDepth);
    this.setVisibleRecords(initial);
    this.state.refining = true;
    this.publish();
    await Promise.all(initial.map((record) => this.ensureLoaded(record)));
    this.state.refining = false;
    this.state.visiblePointCount = this.state.residentPointCount;
    this.publish();
  }

  async refine(
    request: CopcViewDetailRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.document) {
      throw new Error("The COPC stream is not initialized.");
    }
    if (signal?.aborted) {
      return;
    }
    this.activeViewRequest = request;
    const desired = this.desiredRecords(request);
    this.setVisibleRecords(desired);
    this.updateVisibleCount(request);
    this.evictUnusedRecords();
    const pending = desired.filter(({ key }) => !this.loadedKeys.has(key));
    if (pending.length === 0) {
      this.state.refining = this.activeRefinementCount > 0;
      this.publish();
      return;
    }
    this.activeRefinementCount += 1;
    this.state.refining = true;
    this.publish();
    try {
      for (const record of pending) {
        if (signal?.aborted || this.disposed) {
          return;
        }
        await this.ensureLoaded(record);
      }
    } finally {
      this.activeRefinementCount -= 1;
      if (this.activeViewRequest === request) {
        this.updateVisibleCount(request);
      }
      this.state.refining = this.activeRefinementCount > 0;
      this.publish();
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  private async initialize(): Promise<void> {
    try {
      this.lazPerf = await createLazPerf({
        locateFile: (path: string) =>
          path.endsWith(".wasm") ? lazPerfWasmUrl : path,
      });
      this.document = await Copc.create(this.getter);
      const hierarchy = await this.loadHierarchy();
      const nodes = Object.entries(hierarchy)
        .filter(
          (entry): entry is [string, Hierarchy.Node] =>
            entry[1] !== undefined && entry[1].pointCount > 0,
        )
        .sort(([left], [right]) => compareKeys(left, right));
      let pointIdStart = 0;
      this.records = nodes.map(([key, node]) => {
        const tuple = parseKey(key);
        const pointIdEnd = pointIdStart + node.pointCount;
        const record: CopcNodeRecord = {
          key,
          depth: tuple[0],
          pointIdStart,
          pointIdEnd,
          node,
          bounds: localBounds(
            Bounds.stepTo(this.document!.info.cube, tuple),
            this.origin,
          ),
        };
        pointIdStart = pointIdEnd;
        return record;
      });
      if (pointIdStart !== this.document.header.pointCount) {
        throw new Error(
          `COPC hierarchy contains ${pointIdStart.toLocaleString()} points; the LAS header records ${this.document.header.pointCount.toLocaleString()}.`,
        );
      }
      if (pointIdStart >= 2 ** 32 - 1) {
        throw new Error(
          "This COPC exceeds CADground's stable 32-bit point-ID space.",
        );
      }
      this.state = {
        ...this.state,
        sourcePointCount: pointIdStart,
        totalNodeCount: this.records.length,
      };
      this.publish();
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  private async loadHierarchy(): Promise<Hierarchy.Node.Map> {
    if (!this.document) {
      throw new Error("The COPC stream is not initialized.");
    }
    const nodes: Hierarchy.Node.Map = {};
    const pages = [this.document.info.rootHierarchyPage];
    const visited = new Set<string>();
    while (pages.length > 0) {
      const page = pages.shift()!;
      const id = `${page.pageOffset}:${page.pageLength}`;
      if (visited.has(id)) {
        continue;
      }
      visited.add(id);
      const subtree = await Copc.loadHierarchyPage(this.getter, page);
      Object.assign(nodes, subtree.nodes);
      for (const child of Object.values(subtree.pages)) {
        if (child) {
          pages.push(child);
        }
      }
    }
    return nodes;
  }

  private desiredRecords(request: CopcViewDetailRequest): CopcNodeRecord[] {
    if (!this.document) {
      return [];
    }
    const frustum = new Frustum().setFromProjectionMatrix(
      new Matrix4().fromArray(request.viewProjectionMatrix),
    );
    const camera = new Vector3().fromArray(request.cameraPosition);
    const minimumDepth = Math.min(...this.records.map(({ depth }) => depth));
    const candidates = this.records
      .filter((record) => {
        if (!frustum.intersectsBox(record.bounds)) {
          return false;
        }
        if (record.depth === minimumDepth) {
          return true;
        }
        const spacing =
          this.document!.info.spacing / 2 ** Math.max(0, record.depth - 1);
        let projectedSpacing: number;
        if (request.verticalSpan !== undefined) {
          projectedSpacing =
            spacing * request.viewportHeight / request.verticalSpan;
        } else {
          const fov = request.verticalFieldOfViewDegrees;
          if (fov === undefined) {
            throw new Error(
              "Perspective COPC refinement requires a vertical field of view.",
            );
          }
          const distance = Math.max(
            record.bounds.distanceToPoint(camera),
            spacing,
          );
          const pixelsPerMeter =
            request.viewportHeight /
            (2 * Math.tan((fov * Math.PI) / 360) * distance);
          projectedSpacing = spacing * pixelsPerMeter;
        }
        return projectedSpacing >= DETAIL_PIXEL_THRESHOLD;
      })
      .sort((left, right) => {
        const depth = left.depth - right.depth;
        if (depth !== 0) {
          return depth;
        }
        return (
          left.bounds.distanceToPoint(camera) -
          right.bounds.distanceToPoint(camera)
        );
      });
    const pointBudget = Math.max(
      1,
      Math.floor(
        request.viewportWidth *
        request.viewportHeight *
        VISIBLE_POINTS_PER_PIXEL,
      ),
    );
    const selected: CopcNodeRecord[] = [];
    let selectedPointCount = 0;
    for (const record of candidates) {
      if (selected.length > 0 && selectedPointCount >= pointBudget) {
        break;
      }
      selected.push(record);
      selectedPointCount += record.node.pointCount;
    }
    return selected;
  }

  private setVisibleRecords(records: CopcNodeRecord[]): void {
    this.activeVisibleKeys = new Set(records.map(({ key }) => key));
    this.viewSequence += 1;
    for (const { key } of records) {
      this.lastUsed.set(key, this.viewSequence);
    }
    this.onVisibility(this.activeVisibleKeys);
  }

  private updateVisibleCount(_request: CopcViewDetailRequest): void {
    this.state.visiblePointCount = [...this.loadedRecords.values()]
      .filter(({ key }) => this.activeVisibleKeys.has(key))
      .reduce((total, { node }) => total + node.pointCount, 0);
  }

  private evictUnusedRecords(): void {
    if (this.state.residentPointCount <= MAX_RESIDENT_POINT_COUNT) {
      return;
    }
    const candidates = [...this.loadedRecords.values()]
      .filter(({ key }) => !this.activeVisibleKeys.has(key))
      .sort(
        (left, right) =>
          (this.lastUsed.get(left.key) ?? 0) -
          (this.lastUsed.get(right.key) ?? 0),
      );
    for (const record of candidates) {
      if (this.state.residentPointCount <= MAX_RESIDENT_POINT_COUNT) {
        break;
      }
      this.loadedKeys.delete(record.key);
      this.loadedRecords.delete(record.key);
      this.lastUsed.delete(record.key);
      this.state.residentPointCount -= record.node.pointCount;
      this.state.loadedNodeCount = this.loadedKeys.size;
      this.onEvict(record.key);
    }
  }

  private ensureLoaded(record: CopcNodeRecord): Promise<void> {
    if (this.loadedKeys.has(record.key)) {
      return Promise.resolve();
    }
    const running = this.loading.get(record.key);
    if (running) {
      return running;
    }
    const operation = this.decodeQueue.then(() => this.loadRecord(record));
    this.decodeQueue = operation.catch(() => undefined);
    this.loading.set(record.key, operation);
    void operation.finally(() => {
      this.loading.delete(record.key);
    });
    return operation;
  }

  private async loadRecord(record: CopcNodeRecord): Promise<void> {
    if (!this.document || this.disposed) {
      return;
    }
    try {
      await new Promise<void>((resolveFrame) =>
        requestAnimationFrame(() => resolveFrame()),
      );
      const view = await Copc.loadPointDataView(
        this.getter,
        this.document,
        record.node,
        {
          lazPerf: this.lazPerf,
          include: ["X", "Y", "Z", "Red", "Green", "Blue", "Intensity"],
        },
      );
      const positions = new Float32Array(record.node.pointCount * 3);
      const colors = new Uint8Array(record.node.pointCount * 3);
      const pointIds = new Uint32Array(record.node.pointCount);
      const x = view.getter("X");
      const y = view.getter("Y");
      const z = view.getter("Z");
      const hasRgb =
        view.dimensions.Red !== undefined &&
        view.dimensions.Green !== undefined &&
        view.dimensions.Blue !== undefined;
      const red = hasRgb ? view.getter("Red") : undefined;
      const green = hasRgb ? view.getter("Green") : undefined;
      const blue = hasRgb ? view.getter("Blue") : undefined;
      const intensity = view.dimensions.Intensity
        ? view.getter("Intensity")
        : undefined;
      for (let index = 0; index < record.node.pointCount; index += 1) {
        const offset = index * 3;
        positions[offset] = x(index) - this.origin[0];
        positions[offset + 1] = y(index) - this.origin[1];
        positions[offset + 2] = z(index) - this.origin[2];
        if (red && green && blue) {
          colors[offset] = linearColorByte(red(index));
          colors[offset + 1] = linearColorByte(green(index));
          colors[offset + 2] = linearColorByte(blue(index));
        } else {
          const shade = linearColorByte(intensity ? intensity(index) : 180);
          colors[offset] = shade;
          colors[offset + 1] = shade;
          colors[offset + 2] = shade;
        }
        pointIds[index] = record.pointIdStart + index;
      }
      const geometry = new BufferGeometry();
      geometry.setAttribute(
        "position",
        new Float32BufferAttribute(positions, 3),
      );
      geometry.setAttribute("color", new Uint8BufferAttribute(colors, 3, true));
      geometry.setAttribute("point_id", new Uint32BufferAttribute(pointIds, 1));
      geometry.boundingBox = record.bounds.clone();
      geometry.boundingSphere = record.bounds.getBoundingSphere(new Sphere());
      geometry.userData.copcNodeKey = record.key;
      geometry.userData.pointIdStart = record.pointIdStart;
      geometry.userData.pointIdEnd = record.pointIdEnd;
      this.loadedKeys.add(record.key);
      this.loadedRecords.set(record.key, record);
      this.state.residentPointCount += record.node.pointCount;
      this.state.loadedNodeCount = this.loadedKeys.size;
      if (this.activeViewRequest) {
        this.updateVisibleCount(this.activeViewRequest);
      }
      this.onBatch({
        key: record.key,
        geometry,
        pointIdStart: record.pointIdStart,
        pointIdEnd: record.pointIdEnd,
      });
      this.evictUnusedRecords();
      this.publish();
    } catch (error) {
      this.fail(error);
      throw error;
    }
  }

  private fail(error: unknown): void {
    const message = error instanceof Error
      ? error.message
      : "COPC refinement failed.";
    this.state.lastError = message;
    this.state.refining = false;
    this.publish();
    console.error("CADground COPC refinement failed.", error);
  }

  private publish(): void {
    this.state.rangeRequestCount = this.rangeRequestCount;
    this.state.fetchedBytes = this.fetchedBytes;
    this.onState(this.snapshot());
  }
}
