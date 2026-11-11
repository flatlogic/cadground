import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { PointCloudTransform } from "../clouds/loadPointCloud";
import { createDemoPointCloud } from "../clouds/demoCloud";
import { ADDITIONAL_DEMO_SCENES, DEMO_SCENES, demoSceneById, type DemoSceneDefinition } from "../demoScenes";
import { convertPointCloud } from "../conversion/convertPointCloud";
import type { PointCloudConversionCatalogEntry, PointCloudConversionManifest, PointCloudConversionResult } from "../conversion/types";
import type { BrowserSceneSource } from "../bridge/protocol";
import { resolveWorkspacePath, WorkspaceFileError } from "./workspaceFiles";

export interface ProjectSetup {
  initialized: boolean;
  source?: BrowserSceneSource;
  scene?: string;
  demoId?: string;
}
interface ProjectDemoMarker {
  version: 1;
  demoId: string;
  name: string;
  pointCloudFile: string;
  meshFile?: string;
  transform?: PointCloudTransform;
}

export interface PreparedProjectDemo {
  setup: ProjectSetup;
  conversion: PointCloudConversionResult;
  metadata: NonNullable<PointCloudConversionCatalogEntry["projectDemo"]>;
}
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const demoDirectory = (root: string, id: string): string => resolve(root, "project", "files", `demo-${id}`);
const localUrl = (id: string, name: string): string => `/project-files/content?path=${encodeURIComponent(`files/demo-${id}/${name}`)}`;

const generatedPly = (): Buffer => {
  const geometry = createDemoPointCloud();
  try {
    const points = geometry.getAttribute("position");
    const colors = geometry.getAttribute("color");
    const header = Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${points.count}\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n`);
    const bytes = Buffer.alloc(points.count * 15);
    for (let i = 0; i < points.count; i += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        bytes.writeFloatLE(points.getComponent(i, axis), i * 15 + axis * 4);
        bytes.writeUInt8(Math.round(colors.getComponent(i, axis) * 255), i * 15 + 12 + axis);
      }
    }
    return Buffer.concat([header, bytes]);
  } finally {
    geometry.dispose();
  }
};

// All paths in the marker and conversion manifest are relative to the copied
// directory. Moving data/ to a different Free/Pro runtime needs no source library.
export const readProjectDemo = async (root: string): Promise<PreparedProjectDemo | undefined> => {
  let prepared: PreparedProjectDemo | undefined;
  const entries = await readdir(resolve(root, "project/files"), { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.name.startsWith("demo-") || !entry.isDirectory()) {
      continue;
    }
    const demoId = entry.name.slice(5);
    const directory = demoDirectory(root, demoId);
    let marker: ProjectDemoMarker;
    try {
      const path = await resolveWorkspacePath(root, `project/files/demo-${demoId}/.cadground/setup.json`);
      marker = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (missing(error)) {
        continue;
      }
      throw error;
    }
    if (marker.version !== 1 || marker.demoId !== demoId || !/^[a-z0-9-]+$/.test(demoId) || prepared ||
        typeof marker.name !== "string" || !marker.name ||
        typeof marker.pointCloudFile !== "string" || basename(marker.pointCloudFile) !== marker.pointCloudFile ||
        (marker.meshFile !== undefined && (typeof marker.meshFile !== "string" || basename(marker.meshFile) !== marker.meshFile))) {
      throw new Error("The project demo initialization record is invalid.");
    }
    const outputDirectory = resolve(directory, ".cadground", "conversion");
    const manifestPath = await resolveWorkspacePath(root, `project/files/demo-${demoId}/.cadground/conversion/manifest.json`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.schemaVersion !== 1 || manifest.status !== "ready" || !manifest.preview) {
      throw new Error("The initialized demo has no ready scene conversion.");
    }
    const previewPath = await resolveWorkspacePath(root, `project/files/demo-${demoId}/.cadground/conversion/${manifest.preview.path}`);
    const id = `project-demo-${demoId}`;
    const source: BrowserSceneSource = { kind: "shared-file", id, name: manifest.preview.name };
    // The immutable conversion preview is the same geometry consumed by MCP.
    // Original files are user-deletable; deleting them must not disable the hub.
    const metadata: PreparedProjectDemo["metadata"] = {
      demoId, name: marker.name,
      pointCloudUrl: `/clouds/${encodeURIComponent(id)}/${encodeURIComponent(manifest.preview.name)}`,
      transform: marker.transform,
    };
    for (const filename of [marker.pointCloudFile, marker.meshFile]) {
      if (!filename) {
        continue;
      }
      try {
        await resolveWorkspacePath(root, `project/files/demo-${demoId}/${filename}`);
        if (filename === marker.meshFile) {
          metadata.meshUrl = localUrl(demoId, filename);
        }
      } catch (error) {
        if (!missing(error)) {
          throw error;
        }
        const warning = filename === marker.meshFile
          ? `The project source mesh ${filename} was deleted. The saved point cloud remains available.`
          : `The project source point cloud ${filename} was deleted. CADground is using its preserved conversion copy.`;
        manifest.warnings.push(warning);
        console.warn(`[CADground project ${demoId}] ${warning}`);
      }
    }
    prepared = {
      setup: { initialized: true, demoId, source, scene: `upload:${id}` },
      conversion: { outputDirectory, manifestPath, manifest, previewPath, previewName: manifest.preview.name },
      metadata,
    };
  }
  return prepared;
};

export const prepareProjectDemo = async (
  root: string,
  publicRoot: string,
  demo: DemoSceneDefinition,
  deployedLibraryRoot = "/opt/cadground/scenes",
): Promise<PreparedProjectDemo> => {
  if (!DEMO_SCENES.includes(demo) && !ADDITIONAL_DEMO_SCENES.includes(demo) && demoSceneById(demo.id) !== demo) {
    throw new WorkspaceFileError(400, "Choose one of the available demo scenes.");
  }
  await resolveWorkspacePath(root, "project/files");
  await mkdir(resolve(root, "project/.cadground"), { recursive: true });
  await resolveWorkspacePath(root, "project/.cadground");
  const directory = demoDirectory(root, demo.id);
  try {
    await lstat(directory);
    throw new WorkspaceFileError(409, "Files for this demo already exist; the project was not overwritten.");
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }
  }
  const staging = resolve(root, "project/.cadground", `.setup-${randomUUID()}`);
  await mkdir(staging);
  try {
    const urls = [demo.url, demo.previewSourceUrl, demo.licenseNoticeUrl, demo.conversionManifestUrl].filter((url): url is string => Boolean(url));
    for (const url of urls) {
      if (!url.startsWith("/scenes/")) {
        throw new Error("The demo asset must belong to the deployed scene library.");
      }
      // Deployment owns this one library mount (public/scenes -> /opt/... ).
      // Beneath it, the normal resolver still rejects every linked asset/path.
      const library = demo.downloadArchive && process.env.CADGROUND_DATA_DIR
        ? deployedLibraryRoot
        : publicRoot;
      const scenesRoot = await realpath(resolve(library, "scenes"));
      const relativeAsset = url.slice("/scenes/".length);
      const [topDirectory, ...assetParts] = relativeAsset.split("/");
      let assetRoot = scenesRoot;
      let assetPath = relativeAsset;
      const topPath = resolve(scenesRoot, topDirectory!);
      if ((await lstat(topPath)).isSymbolicLink()) {
        // Pro releases can expose only the selected library folders. Trust a
        // folder alias solely when it targets the configured deployment library;
        // arbitrary aliases and linked individual assets remain forbidden.
        const actual = await realpath(topPath);
        const approved = await realpath(resolve(deployedLibraryRoot, topDirectory!));
        if (actual !== approved) {
          throw new WorkspaceFileError(403, "The demo folder is outside the deployed scene library.");
        }
        assetRoot = approved;
        assetPath = assetParts.join("/");
      }
      const source = await resolveWorkspacePath(assetRoot, assetPath);
      if (!(await lstat(source)).isFile()) {
        throw new Error("The selected demo asset is outside the demo library.");
      }
      await copyFile(source, resolve(staging, basename(url)), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
    const inputName = demo.previewSourceUrl ? basename(demo.previewSourceUrl) : demo.url ? basename(demo.url) : "sphere-pedestal.ply";
    if (!demo.url) {
      await writeFile(resolve(staging, inputName), generatedPly(), { flag: "wx" });
    }
    const metadataRoot = resolve(staging, ".cadground");
    await mkdir(metadataRoot);
    if (demo.conversionManifestUrl) {
      const manifest: PointCloudConversionManifest = JSON.parse(await readFile(resolve(staging, basename(demo.conversionManifestUrl)), "utf8"));
      const input = resolve(staging, inputName);
      const sourcePath = `source/${inputName}`;
      if (manifest.schemaVersion !== 1 || manifest.status !== "ready" ||
          manifest.preview?.format !== "COPC" || manifest.preview.sampled ||
          manifest.preview.pointCount !== demo.progressivePointCloud?.sourcePointCount ||
          manifest.preview.path !== sourcePath || manifest.source.files.length !== 1 ||
          manifest.source.files[0]?.path !== sourcePath ||
          manifest.preview.byteLength !== (await lstat(input)).size) {
        throw new Error(`The prepared point cloud for ${demo.title} is invalid.`);
      }
      const conversion = resolve(metadataRoot, "conversion");
      await mkdir(resolve(conversion, "source"), { recursive: true });
      await copyFile(input, resolve(conversion, sourcePath), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      await writeFile(resolve(conversion, "manifest.json"), `${JSON.stringify(manifest)}\n`, { flag: "wx" });
    } else {
      await convertPointCloud({ inputPath: resolve(staging, inputName), outputDirectory: resolve(metadataRoot, "conversion"), sourceStrategy: "copy" });
    }
    const marker: ProjectDemoMarker = {
      version: 1, demoId: demo.id, name: demo.name, pointCloudFile: inputName,
      meshFile: demo.url?.endsWith(".glb") ? basename(demo.url) : undefined,
      transform: demo.transform,
    };
    await writeFile(resolve(metadataRoot, "setup.json"), `${JSON.stringify(marker)}\n`, { flag: "wx" });
    await rename(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (demo.downloadArchive && missing(error)) {
      throw new WorkspaceFileError(404, `${demo.title} needs the optional sample download. Extract ${demo.downloadArchive} into the repository as described in README.md, then choose the scene again.`);
    }
    throw error;
  }
  const prepared = await readProjectDemo(root);
  if (!prepared) {
    throw new Error("The project demo was copied but its initialization record is missing.");
  }
  return prepared;
};
