const paddedLength = (length: number): number => Math.ceil(length / 4) * 4;

export const createMinimalGlb = (): Uint8Array => {
  const binaryLength = 42;
  const paddedBinaryLength = paddedLength(binaryLength);
  const binary = new Uint8Array(paddedBinaryLength);
  const binaryView = new DataView(binary.buffer);
  const positions = [
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ];
  for (let index = 0; index < positions.length; index += 1) {
    binaryView.setFloat32(index * 4, positions[index]!, true);
  }
  binaryView.setUint16(36, 0, true);
  binaryView.setUint16(38, 1, true);
  binaryView.setUint16(40, 2, true);

  const document = {
    asset: {
      version: "2.0",
      generator: "CADground test fixture",
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [0.05, 0.55, 0.75, 1],
          metallicFactor: 0,
          roughnessFactor: 0.8,
        },
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: 3,
        type: "SCALAR",
        min: [0],
        max: [2],
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 },
    ],
    buffers: [{ byteLength: binaryLength }],
  };
  const encodedJson = new TextEncoder().encode(JSON.stringify(document));
  const paddedJsonLength = paddedLength(encodedJson.byteLength);
  const totalLength = 12 + 8 + paddedJsonLength + 8 + paddedBinaryLength;
  const glb = new Uint8Array(totalLength);
  const view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLength, true);
  view.setUint32(12, paddedJsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  glb.fill(0x20, 20, 20 + paddedJsonLength);
  glb.set(encodedJson, 20);
  const binaryChunkOffset = 20 + paddedJsonLength;
  view.setUint32(binaryChunkOffset, paddedBinaryLength, true);
  view.setUint32(binaryChunkOffset + 4, 0x004e4942, true);
  glb.set(binary, binaryChunkOffset + 8);
  return glb;
};
