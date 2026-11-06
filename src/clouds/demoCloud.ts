import {
  BufferGeometry,
  Float32BufferAttribute,
} from "three";

const random = (() => {
  let seed = 0x7f4a7c15;
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = value + Math.imul(value ^ (value >>> 7), 61 | value) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
})();

const noise = (amount: number): number => (random() - 0.5) * amount;

export const createDemoPointCloud = (): BufferGeometry => {
  const positions: number[] = [];
  const colors: number[] = [];

  const addPoint = (
    x: number,
    y: number,
    z: number,
    color: [number, number, number],
  ) => {
    positions.push(x, y, z);
    colors.push(...color);
  };

  // A slightly noisy scanned sphere.
  for (let index = 0; index < 12_000; index += 1) {
    const vertical = random() * 2 - 1;
    const angle = random() * Math.PI * 2;
    const radial = Math.sqrt(1 - vertical * vertical);
    const radius = 1.8 + noise(0.045);
    const x = radius * radial * Math.cos(angle) + noise(0.012);
    const y = radius * radial * Math.sin(angle) + noise(0.012);
    const z = 3 + radius * vertical + noise(0.012);
    const brightness = 0.78 + ((vertical + 1) / 2) * 0.18;
    addPoint(x, y, z, [
      0.06 * brightness,
      0.32 * brightness,
      0.48 * brightness,
    ]);
  }

  // A pedestal sampled on all six faces.
  const halfX = 1.7;
  const halfY = 1.7;
  const halfZ = 0.6;
  const centerZ = 0.6;

  for (let index = 0; index < 5_500; index += 1) {
    const face = Math.floor(random() * 6);
    let x = (random() * 2 - 1) * halfX;
    let y = (random() * 2 - 1) * halfY;
    let z = centerZ + (random() * 2 - 1) * halfZ;

    if (face === 0 || face === 1) {
      x = face === 0 ? -halfX : halfX;
    } else if (face === 2 || face === 3) {
      y = face === 2 ? -halfY : halfY;
    } else {
      z = centerZ + (face === 4 ? -halfZ : halfZ);
    }

    addPoint(
      x + noise(0.025),
      y + noise(0.025),
      z + noise(0.025),
      [0.18, 0.34, 0.42],
    );
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
};
