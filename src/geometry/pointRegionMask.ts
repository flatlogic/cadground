export const POINT_REGION_MASK_ENCODING = "base64-bitset-lsb0-v1" as const;

const POPULATION_COUNT = Uint8Array.from(
  { length: 256 },
  (_, value) => {
    let remaining = value;
    let count = 0;
    while (remaining > 0) {
      count += remaining & 1;
      remaining >>>= 1;
    }
    return count;
  },
);

const requirePointCount = (pointCount: number): void => {
  if (!Number.isInteger(pointCount) || pointCount < 0) {
    throw new Error("Point-mask cloud size must be a non-negative integer.");
  }
};

const requirePointId = (mask: Uint8Array, pointId: number): void => {
  if (
    !Number.isInteger(pointId) ||
    pointId < 0 ||
    pointId >= mask.length * 8
  ) {
    throw new Error(`Point ID ${pointId} is outside this point mask.`);
  }
};

export const pointRegionMaskByteLength = (pointCount: number): number => {
  requirePointCount(pointCount);
  return Math.ceil(pointCount / 8);
};

export const createPointRegionMask = (pointCount: number): Uint8Array =>
  new Uint8Array(pointRegionMaskByteLength(pointCount));

export const pointRegionMaskHas = (
  mask: Uint8Array,
  pointId: number,
): boolean => {
  requirePointId(mask, pointId);
  const byteIndex = pointId >>> 3;
  const bit = 1 << (pointId & 7);
  return (mask[byteIndex]! & bit) !== 0;
};

export const setPointRegionMaskPoint = (
  mask: Uint8Array,
  pointId: number,
  selected: boolean,
): boolean => {
  requirePointId(mask, pointId);
  const byteIndex = pointId >>> 3;
  const bit = 1 << (pointId & 7);
  const previous = mask[byteIndex]!;
  const next = selected ? previous | bit : previous & ~bit;
  if (next === previous) {
    return false;
  }
  mask[byteIndex] = next;
  return true;
};

export const countPointRegionMaskPoints = (
  mask: Uint8Array,
): number => {
  let count = 0;
  for (const value of mask) {
    count += POPULATION_COUNT[value]!;
  }
  return count;
};

export const pointIdsFromRegionMask = (
  mask: Uint8Array,
  pointCount: number,
): number[] => {
  validatePointRegionMask(mask, pointCount);
  const pointIds: number[] = [];
  for (let pointId = 0; pointId < pointCount; pointId += 1) {
    if (pointRegionMaskHas(mask, pointId)) {
      pointIds.push(pointId);
    }
  }
  return pointIds;
};

export const encodePointRegionMask = (mask: Uint8Array): string => {
  const chunks: string[] = [];
  const chunkSize = 32_768;
  for (let offset = 0; offset < mask.length; offset += chunkSize) {
    chunks.push(
      String.fromCharCode(...mask.subarray(offset, offset + chunkSize)),
    );
  }
  return btoa(chunks.join(""));
};

export const decodePointRegionMask = (
  encoded: string,
  pointCount: number,
): Uint8Array => {
  requirePointCount(pointCount);
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new Error("Point-region mask is not valid base64 data.");
  }
  const mask = Uint8Array.from(binary, (character) =>
    character.charCodeAt(0),
  );
  validatePointRegionMask(mask, pointCount);
  return mask;
};

export const validatePointRegionMask = (
  mask: Uint8Array,
  pointCount: number,
): void => {
  const expectedLength = pointRegionMaskByteLength(pointCount);
  if (mask.length !== expectedLength) {
    throw new Error(
      `Point-region mask has ${mask.length} bytes; expected ${expectedLength}.`,
    );
  }
  const trailingBitCount = pointCount & 7;
  if (trailingBitCount === 0 || mask.length === 0) {
    return;
  }
  const allowedBits = (1 << trailingBitCount) - 1;
  if ((mask.at(-1)! & ~allowedBits) !== 0) {
    throw new Error("Point-region mask selects IDs beyond the loaded cloud.");
  }
};
