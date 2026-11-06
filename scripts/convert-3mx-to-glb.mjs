#!/usr/bin/env node

import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";

const execFile = promisify(execFileCallback);

const usage = `
CADground 3MX mesh converter

Usage:
  node scripts/convert-3mx-to-glb.mjs <input.3mz> <output.glb> [options]

Options:
  --translation <x> <y> <z>  Translate the exported mesh in metres
  -h, --help                   Show this help

The converter exports the highest-detail leaf tiles only. It reads the
OpenCTM decoder bundled with the 3MZ package and embeds the original JPEG
textures in the GLB.
`.trim();

const parseArguments = (args) => {
  if (args.includes("-h") || args.includes("--help")) {
    return { help: true };
  }
  if (args.length < 2) {
    throw new Error(usage);
  }
  const options = {
    help: false,
    input: resolve(args[0]),
    output: resolve(args[1]),
    translation: [0, 0, 0],
  };
  for (let index = 2; index < args.length; index += 1) {
    const argument = args[index];
    if (argument !== "--translation") {
      throw new Error(`Unknown option: ${argument}`);
    }
    const values = args.slice(index + 1, index + 4).map(Number);
    if (values.length !== 3 || values.some((value) => !Number.isFinite(value))) {
      throw new Error("--translation requires three finite numbers.");
    }
    options.translation = values;
    index += 3;
  }
  return options;
};

const filesRecursively = async (root) => {
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await filesRecursively(path)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
};

const exactlyOne = (files, suffix, label) => {
  const matches = files.filter((path) => path.toLowerCase().endsWith(suffix));
  if (matches.length !== 1) {
    throw new Error(`Expected one ${label}; found ${matches.length}.`);
  }
  return matches[0];
};

const loadDecoder = async (files) => {
  const lzmaPath = exactlyOne(files, "/ctm/lzma.js", "bundled LZMA decoder");
  const ctmPath = exactlyOne(files, "/ctm/ctm.js", "bundled OpenCTM decoder");
  const context = vm.createContext({
    ArrayBuffer,
    Float32Array,
    Int32Array,
    Math,
    Uint8Array,
    Uint16Array,
    Uint32Array,
  });
  vm.runInContext(await readFile(lzmaPath, "utf8"), context, {
    filename: lzmaPath,
  });
  vm.runInContext(await readFile(ctmPath, "utf8"), context, {
    filename: ctmPath,
  });
  if (!context.CTM?.File || !context.CTM?.Stream) {
    throw new Error("The 3MZ OpenCTM decoder did not initialize.");
  }
  return context.CTM;
};

const parseTile = async (path) => {
  const bytes = await readFile(path);
  if (bytes.subarray(0, 5).toString("ascii") !== "3MXBO") {
    throw new Error(`${path} is not a supported 3MXB tile.`);
  }
  const headerLength = bytes.readUInt32LE(5);
  const headerEnd = 9 + headerLength;
  if (headerEnd > bytes.length) {
    throw new Error(`${path} has a truncated 3MXB header.`);
  }
  const header = JSON.parse(bytes.subarray(9, headerEnd).toString("utf8"));
  if (!Array.isArray(header.nodes) || !Array.isArray(header.resources)) {
    throw new Error(`${path} has an invalid 3MXB header.`);
  }
  let offset = headerEnd;
  const resources = new Map();
  for (const resource of header.resources) {
    if (!Number.isInteger(resource.size) || resource.size < 1) {
      throw new Error(`${path} resource ${resource.id} has an invalid size.`);
    }
    const end = offset + resource.size;
    if (end > bytes.length) {
      throw new Error(`${path} resource ${resource.id} is truncated.`);
    }
    resources.set(resource.id, {
      definition: resource,
      bytes: bytes.subarray(offset, end),
    });
    offset = end;
  }
  if (offset !== bytes.length) {
    throw new Error(`${path} contains unindexed trailing bytes.`);
  }
  return { header, resources };
};

const existingChildPath = async (tilePath, child, rootDirectory) => {
  const relativeToTile = resolve(dirname(tilePath), child);
  try {
    const details = await stat(relativeToTile);
    if (details.isFile()) {
      return relativeToTile;
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
  const relativeToRoot = resolve(rootDirectory, child);
  const details = await stat(relativeToRoot);
  if (!details.isFile()) {
    throw new Error(`3MX child is not a file: ${relativeToRoot}`);
  }
  return relativeToRoot;
};

class BinaryBuffer {
  constructor() {
    this.parts = [];
    this.byteLength = 0;
  }

  append(bytes) {
    const padding = (4 - (this.byteLength % 4)) % 4;
    if (padding > 0) {
      this.parts.push(Buffer.alloc(padding));
      this.byteLength += padding;
    }
    const result = {
      byteOffset: this.byteLength,
      byteLength: bytes.byteLength,
    };
    this.parts.push(bytes);
    this.byteLength += bytes.byteLength;
    return result;
  }

  finish() {
    const padding = (4 - (this.byteLength % 4)) % 4;
    if (padding > 0) {
      this.parts.push(Buffer.alloc(padding));
      this.byteLength += padding;
    }
    return Buffer.concat(this.parts, this.byteLength);
  }
}

const typedArrayBytes = (array) =>
  Buffer.from(array.buffer, array.byteOffset, array.byteLength);

const positionBounds = (positions) => {
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < positions.length; index += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis], positions[index + axis]);
      maximum[axis] = Math.max(maximum[axis], positions[index + axis]);
    }
  }
  return { minimum, maximum };
};

const writeGlb = async (output, document, binary) => {
  document.buffers = [{ byteLength: binary.byteLength }];
  const jsonSource = Buffer.from(JSON.stringify(document), "utf8");
  const jsonPadding = (4 - (jsonSource.byteLength % 4)) % 4;
  const json = Buffer.concat([jsonSource, Buffer.alloc(jsonPadding, 0x20)]);
  const totalLength = 12 + 8 + json.byteLength + 8 + binary.byteLength;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(json.byteLength, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  const binaryHeader = Buffer.alloc(8);
  binaryHeader.writeUInt32LE(binary.byteLength, 0);
  binaryHeader.writeUInt32LE(0x004e4942, 4);
  await writeFile(
    output,
    Buffer.concat([header, jsonHeader, json, binaryHeader, binary], totalLength),
  );
};

const convert = async (input, output, translation) => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cadground-3mx-"));
  try {
    await execFile("unzip", ["-qq", input, "-d", temporaryDirectory]);
    const files = await filesRecursively(temporaryDirectory);
    const scenePath = exactlyOne(files, ".3mx", "3MX scene document");
    const scene = JSON.parse(await readFile(scenePath, "utf8"));
    const layers = scene.layers?.filter((layer) => layer.type === "meshPyramid");
    if (!layers || layers.length === 0) {
      throw new Error("The 3MZ package has no mesh-pyramid layer.");
    }
    if (layers.length !== 1) {
      throw new Error(
        `The converter requires one mesh-pyramid layer; found ${layers.length}.`,
      );
    }
    const CTM = await loadDecoder(files);
    const tiles = new Map();
    const queue = [resolve(dirname(scenePath), layers[0].root)];
    const rootDirectory = dirname(queue[0]);
    while (queue.length > 0) {
      const tilePath = queue.pop();
      if (tiles.has(tilePath)) {
        continue;
      }
      const tile = await parseTile(tilePath);
      tiles.set(tilePath, tile);
      for (const node of tile.header.nodes) {
        for (const child of node.children ?? []) {
          queue.push(await existingChildPath(tilePath, child, rootDirectory));
        }
      }
    }

    const binary = new BinaryBuffer();
    const document = {
      asset: {
        version: "2.0",
        generator: "CADground 3MX leaf-tile converter",
      },
      extensionsUsed: ["KHR_materials_unlit"],
      scene: 0,
      scenes: [{ name: scene.name ?? basename(input), nodes: [0] }],
      nodes: [
        {
          name: scene.name ?? basename(input),
          children: [],
          translation,
        },
      ],
      meshes: [],
      materials: [],
      textures: [],
      images: [],
      samplers: [
        {
          magFilter: 9729,
          minFilter: 9987,
          wrapS: 10497,
          wrapT: 10497,
        },
      ],
      bufferViews: [],
      accessors: [],
      extras: {
        sourceFormat: "3MX",
        sourceSrs: layers[0].SRS,
        sourceSrsOrigin: layers[0].SRSOrigin,
        exportedLod: "highest-detail leaf tiles",
      },
    };
    const materials = new Map();
    let triangleCount = 0;
    let vertexCount = 0;

    const addBufferView = (bytes, target) => {
      const location = binary.append(bytes);
      const index = document.bufferViews.length;
      document.bufferViews.push({
        buffer: 0,
        ...location,
        ...(target ? { target } : {}),
      });
      return index;
    };
    const addAccessor = (bufferView, componentType, count, type, bounds) => {
      const index = document.accessors.length;
      document.accessors.push({
        bufferView,
        byteOffset: 0,
        componentType,
        count,
        type,
        ...(bounds ? { min: bounds.minimum, max: bounds.maximum } : {}),
      });
      return index;
    };

    const materialFor = (tilePath, textureId, textureResource) => {
      const key = `${tilePath}\0${textureId}`;
      const existing = materials.get(key);
      if (existing !== undefined) {
        return existing;
      }
      if (!textureResource) {
        throw new Error(`${tilePath} is missing texture ${textureId}.`);
      }
      if (textureResource.definition.format !== "jpg") {
        throw new Error(
          `${tilePath} texture ${textureId} uses unsupported format ${textureResource.definition.format}.`,
        );
      }
      const imageBufferView = addBufferView(textureResource.bytes);
      const imageIndex = document.images.length;
      document.images.push({
        name: `${basename(tilePath)}:${textureId}`,
        bufferView: imageBufferView,
        mimeType: "image/jpeg",
      });
      const textureIndex = document.textures.length;
      document.textures.push({ sampler: 0, source: imageIndex });
      const materialIndex = document.materials.length;
      document.materials.push({
        name: `${basename(tilePath)}:${textureId}`,
        doubleSided: true,
        extensions: { KHR_materials_unlit: {} },
        pbrMetallicRoughness: {
          baseColorTexture: { index: textureIndex },
          metallicFactor: 0,
          roughnessFactor: 1,
        },
      });
      materials.set(key, materialIndex);
      return materialIndex;
    };

    for (const [tilePath, tile] of tiles) {
      const leafResourceIds = new Set();
      for (const node of tile.header.nodes) {
        if ((node.children ?? []).length === 0) {
          for (const resourceId of node.resources ?? []) {
            leafResourceIds.add(resourceId);
          }
        }
      }
      for (const resourceId of leafResourceIds) {
        const resource = tile.resources.get(resourceId);
        if (!resource) {
          throw new Error(`${tilePath} is missing resource ${resourceId}.`);
        }
        if (resource.definition.type !== "geometryBuffer") {
          continue;
        }
        if (resource.definition.format !== "ctm") {
          throw new Error(
            `${tilePath} geometry ${resourceId} uses unsupported format ${resource.definition.format}.`,
          );
        }
        const file = new CTM.File(
          new CTM.Stream(
            new Uint8Array(
              resource.bytes.buffer,
              resource.bytes.byteOffset,
              resource.bytes.byteLength,
            ),
          ),
        );
        const positions = new Float32Array(file.body.vertices);
        const indices = new Uint32Array(file.body.indices);
        const sourceUvs = file.body.uvMaps?.[0]?.uv;
        if (!sourceUvs) {
          throw new Error(`${tilePath} geometry ${resourceId} has no UV map.`);
        }
        const uvs = new Float32Array(sourceUvs.length);
        for (let index = 0; index < sourceUvs.length; index += 2) {
          uvs[index] = sourceUvs[index];
          uvs[index + 1] = 1 - sourceUvs[index + 1];
        }
        const textureId = resource.definition.texture;
        if (!textureId) {
          throw new Error(`${tilePath} geometry ${resourceId} has no texture.`);
        }
        const positionView = addBufferView(typedArrayBytes(positions), 34962);
        const uvView = addBufferView(typedArrayBytes(uvs), 34962);
        const indexView = addBufferView(typedArrayBytes(indices), 34963);
        const bounds = positionBounds(positions);
        const positionAccessor = addAccessor(
          positionView,
          5126,
          positions.length / 3,
          "VEC3",
          bounds,
        );
        const uvAccessor = addAccessor(uvView, 5126, uvs.length / 2, "VEC2");
        const indexAccessor = addAccessor(
          indexView,
          5125,
          indices.length,
          "SCALAR",
        );
        const material = materialFor(
          tilePath,
          textureId,
          tile.resources.get(textureId),
        );
        const meshIndex = document.meshes.length;
        document.meshes.push({
          name: `${basename(tilePath)}:${resourceId}`,
          primitives: [
            {
              attributes: { POSITION: positionAccessor, TEXCOORD_0: uvAccessor },
              indices: indexAccessor,
              material,
              mode: 4,
            },
          ],
        });
        const nodeIndex = document.nodes.length;
        document.nodes.push({ mesh: meshIndex });
        document.nodes[0].children.push(nodeIndex);
        vertexCount += positions.length / 3;
        triangleCount += indices.length / 3;
      }
    }
    if (document.meshes.length === 0) {
      throw new Error("The 3MX scene has no leaf-tile geometry.");
    }
    const bytes = binary.finish();
    await writeGlb(output, document, bytes);
    console.log(
      JSON.stringify(
        {
          output,
          tiles: tiles.size,
          meshParts: document.meshes.length,
          materials: document.materials.length,
          vertices: vertexCount,
          triangles: triangleCount,
          byteLength: (await stat(output)).size,
          translation,
          sourceSrs: layers[0].SRS,
          sourceSrsOrigin: layers[0].SRSOrigin,
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
};

try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
  } else {
    await convert(options.input, options.output, options.translation);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
