import {
  Matrix4,
  Vector3,
  type BufferAttribute,
  type Camera,
  type InterleavedBufferAttribute,
} from "three";
import type {
  PicturePointSample,
  Vec2,
  Vec3,
} from "../core/types";
import {
  SCENE_POINT_RECORD_BYTES,
  scenePointPlyHeader,
} from "./scenePointPlyFormat";

type PositionAttribute = BufferAttribute | InterleavedBufferAttribute;

export interface PointSnapshotSource {
  positions: PositionAttribute;
  matrixWorld: Matrix4;
  colors?: Float32Array;
  fallbackColor?: [number, number, number];
  pointIds?: PositionAttribute;
}

export interface VisiblePointPlyResult {
  bytes: Uint8Array;
  pointCount: number;
  sample: PicturePointSample[];
}

const textEncoder = new TextEncoder();
const LITTLE_ENDIAN = true;
const VISIBLE_RECORD_BYTES = 10 * 4 + 4 + 3;

const plyBytes = (
  header: string,
  recordCount: number,
  recordBytes: number,
  writeRecord: (view: DataView, offset: number, index: number) => void,
): Uint8Array => {
  const headerBytes = textEncoder.encode(header);
  const result = new Uint8Array(
    headerBytes.length + recordCount * recordBytes,
  );
  result.set(headerBytes);
  const view = new DataView(result.buffer);
  for (let index = 0; index < recordCount; index += 1) {
    writeRecord(
      view,
      headerBytes.length + index * recordBytes,
      index,
    );
  }
  return result;
};

const visibleHeader = (pointCount: number): string =>
  `ply
format binary_little_endian 1.0
comment CADground picture-specific visible point snapshot
comment x y z are scene coordinates
comment camera_z and depth are positive in the camera forward direction
comment camera_distance is Euclidean camera-to-point distance
element vertex ${pointCount}
property float x
property float y
property float z
property float camera_x
property float camera_y
property float camera_z
property float pixel_x
property float pixel_y
property float depth
property float camera_distance
property uint point_id
property uchar red
property uchar green
property uchar blue
end_header
`;

const byteColor = (
  source: PointSnapshotSource,
  pointId: number,
): [number, number, number] => {
  if (source.colors) {
    return [
      Math.round(Math.min(Math.max(source.colors[pointId * 3] ?? 0, 0), 1) * 255),
      Math.round(
        Math.min(Math.max(source.colors[pointId * 3 + 1] ?? 0, 0), 1) * 255,
      ),
      Math.round(
        Math.min(Math.max(source.colors[pointId * 3 + 2] ?? 0, 0), 1) * 255,
      ),
    ];
  }
  return source.fallbackColor ?? [23, 101, 132];
};

const writeVec3 = (
  view: DataView,
  offset: number,
  value: Vector3,
): number => {
  view.setFloat32(offset, value.x, LITTLE_ENDIAN);
  view.setFloat32(offset + 4, value.y, LITTLE_ENDIAN);
  view.setFloat32(offset + 8, value.z, LITTLE_ENDIAN);
  return offset + 12;
};

const writeColor = (
  view: DataView,
  offset: number,
  color: [number, number, number],
): void => {
  view.setUint8(offset, color[0]);
  view.setUint8(offset + 1, color[1]);
  view.setUint8(offset + 2, color[2]);
};

export const encodeScenePointPly = (
  source: PointSnapshotSource,
): Uint8Array => {
  const world = new Vector3();
  return plyBytes(
    scenePointPlyHeader(source.positions.count),
    source.positions.count,
    SCENE_POINT_RECORD_BYTES,
    (view, start, pointId) => {
      world
        .fromBufferAttribute(source.positions, pointId)
        .applyMatrix4(source.matrixWorld);
      let offset = writeVec3(view, start, world);
      view.setUint32(offset, pointId, LITTLE_ENDIAN);
      offset += 4;
      writeColor(view, offset, byteColor(source, pointId));
    },
  );
};

interface SampleCandidate {
  score: number;
  sample: PicturePointSample;
}

export const encodeVisiblePointPly = (
  source: PointSnapshotSource,
  visiblePointIds: readonly number[],
  camera: Camera,
  width: number,
  height: number,
  sampleLimit = 1_024,
  visiblePixels?: readonly Vec2[],
): VisiblePointPlyResult => {
  const validIds: number[] = [];
  const validPixels: Array<Vec2 | undefined> = [];
  let sampleMinimumX = width;
  let sampleMaximumX = 0;
  let sampleMinimumY = height;
  let sampleMaximumY = 0;
  let explicitPixelCount = 0;
  for (let index = 0; index < visiblePointIds.length; index += 1) {
    const pointId = visiblePointIds[index]!;
    if (
      !Number.isInteger(pointId) ||
      pointId < 0 ||
      pointId >= source.positions.count
    ) {
      continue;
    }
    const pixel = visiblePixels?.[index];
    validIds.push(pointId);
    validPixels.push(pixel);
    if (pixel) {
      explicitPixelCount += 1;
      sampleMinimumX = Math.min(sampleMinimumX, pixel[0]);
      sampleMaximumX = Math.max(sampleMaximumX, pixel[0]);
      sampleMinimumY = Math.min(sampleMinimumY, pixel[1]);
      sampleMaximumY = Math.max(sampleMaximumY, pixel[1]);
    }
  }
  if (explicitPixelCount === 0) {
    sampleMinimumX = 0;
    sampleMaximumX = width;
    sampleMinimumY = 0;
    sampleMaximumY = height;
  }
  const sampleWidth = Math.max(sampleMaximumX - sampleMinimumX, 1);
  const sampleHeight = Math.max(sampleMaximumY - sampleMinimumY, 1);
  const sampleAspect = Math.min(
    16,
    Math.max(1 / 16, sampleWidth / sampleHeight),
  );
  const columns = Math.max(
    1,
    Math.ceil(Math.sqrt(sampleLimit * sampleAspect)),
  );
  const rows = Math.max(1, Math.ceil(sampleLimit / columns));
  const candidates = new Map<number, SampleCandidate>();
  const world = new Vector3();
  const cameraPoint = new Vector3();
  const projected = new Vector3();

  const bytes = plyBytes(
    visibleHeader(validIds.length),
    validIds.length,
    VISIBLE_RECORD_BYTES,
    (view, start, recordIndex) => {
      const localPointId = validIds[recordIndex]!;
      const pointId = source.pointIds
        ? source.pointIds.getX(localPointId)
        : localPointId;
      world
        .fromBufferAttribute(source.positions, localPointId)
        .applyMatrix4(source.matrixWorld);
      cameraPoint.copy(world).applyMatrix4(camera.matrixWorldInverse);
      projected.copy(world).project(camera);
      const visiblePixel = validPixels[recordIndex];
      const pixelX =
        visiblePixel?.[0] ?? ((projected.x + 1) / 2) * width;
      const pixelY =
        visiblePixel?.[1] ?? ((1 - projected.y) / 2) * height;
      const depth = -cameraPoint.z;
      const cameraDistance = Math.hypot(
        cameraPoint.x,
        cameraPoint.y,
        depth,
      );
      const color = byteColor(source, localPointId);

      let offset = writeVec3(view, start, world);
      view.setFloat32(offset, cameraPoint.x, LITTLE_ENDIAN);
      view.setFloat32(offset + 4, cameraPoint.y, LITTLE_ENDIAN);
      view.setFloat32(offset + 8, depth, LITTLE_ENDIAN);
      offset += 12;
      view.setFloat32(offset, pixelX, LITTLE_ENDIAN);
      view.setFloat32(offset + 4, pixelY, LITTLE_ENDIAN);
      view.setFloat32(offset + 8, depth, LITTLE_ENDIAN);
      offset += 12;
      view.setFloat32(offset, cameraDistance, LITTLE_ENDIAN);
      offset += 4;
      view.setUint32(offset, pointId, LITTLE_ENDIAN);
      offset += 4;
      writeColor(view, offset, color);

      if (sampleLimit <= 0) {
        return;
      }
      const column = Math.min(
        columns - 1,
        Math.max(
          0,
          Math.floor(
            ((pixelX - sampleMinimumX) / sampleWidth) * columns,
          ),
        ),
      );
      const row = Math.min(
        rows - 1,
        Math.max(
          0,
          Math.floor(
            ((pixelY - sampleMinimumY) / sampleHeight) * rows,
          ),
        ),
      );
      const cellCenterX =
        sampleMinimumX + ((column + 0.5) / columns) * sampleWidth;
      const cellCenterY =
        sampleMinimumY + ((row + 0.5) / rows) * sampleHeight;
      const score =
        (pixelX - cellCenterX) ** 2 +
        (pixelY - cellCenterY) ** 2;
      const key = row * columns + column;
      const current = candidates.get(key);
      if (!current || score < current.score) {
        candidates.set(key, {
          score,
          sample: {
            pointId,
            pixel: [pixelX, pixelY],
            depth,
            cameraDistance,
            cameraPoint: [
              cameraPoint.x,
              cameraPoint.y,
              depth,
            ],
            worldPoint: world.toArray() as Vec3,
            color,
          },
        });
      }
    },
  );

  const sample = [...candidates.entries()]
    .sort(([left], [right]) => left - right)
    .slice(0, sampleLimit)
    .map(([, candidate]) => candidate.sample);
  return {
    bytes,
    pointCount: validIds.length,
    sample,
  };
};
