export const MAX_PROJECT_FILE_BYTES = 8 * 1024 * 1024 * 1024;
export const FREE_PROJECT_STORAGE_BYTES = 100 * 1000 * 1000;
export const MAX_CHAT_ATTACHMENTS = 10;
export const MAX_CHAT_IMAGE_BYTES = 20 * 1024 * 1024;

/** File support shared by the trusted runtime and its upload controls. */
export interface UploadPolicy {
  tier: "free" | "pro" | "local";
  sceneExtensions: string[];
  fileExtensions: string[] | null;
  remoteConversion: boolean;
}

export const FREE_SCENE_EXTENSIONS = [".pcd", ".ply", ".glb", ".e57"] as const;
export const MODEL_IMPORT_EXTENSIONS = [".glb", ".ply", ".stl", ".obj", ".step", ".stp", ".ifc"] as const;

export const isModelFile = (name: string): boolean =>
  MODEL_IMPORT_EXTENSIONS.some(extension => name.toLowerCase().endsWith(extension));

export const isProjectModelPath = (path: string): boolean =>
  path.startsWith("files/") && isModelFile(path) && !path.includes("\\") && !path.includes("\0") &&
  path.split("/").every(part => part !== "" && part !== "." && part !== "..");

export const projectSceneExtensions = (policy: UploadPolicy): string[] => {
  const models = MODEL_IMPORT_EXTENSIONS.filter(extension => !uploadRejection(policy, extension));
  return [...new Set([...policy.sceneExtensions, ...models])];
};

const FREE_FILE_EXTENSIONS = [
  ...new Set([...FREE_SCENE_EXTENSIONS, ...MODEL_IMPORT_EXTENSIONS]), ".mtl",
  ".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg",
  ".txt", ".md", ".csv", ".json",
  ".doc", ".docx", ".dotx", ".odt", ".ott", ".rtf",
];
const SCENE_EXTENSIONS = [...FREE_SCENE_EXTENSIONS, ".las", ".laz", ".rwp", ".rwcx", ".db1", ".dmt", ".lay", ".zip"];

export const runtimeUploadPolicy = (env: Record<string, string | undefined>): UploadPolicy => {
  // This root-configured organization binding cannot be supplied by a browser.
  const free = Boolean(env.CADGROUND_FREE_ORGANIZATION_ID);
  return {
    tier: free ? "free" : env.CADGROUND_RUNTIME_KIND === "pro_vm" || env.CADGROUND_CONVERTER_URL ? "pro" : "local",
    sceneExtensions: free ? [...FREE_SCENE_EXTENSIONS] : [...SCENE_EXTENSIONS],
    fileExtensions: free ? [...FREE_FILE_EXTENSIONS] : null,
    remoteConversion: env.CADGROUND_LOCAL_MODE === "1" ? false : !free,
  };
};

export const uploadRejection = (policy: UploadPolicy, name: string, kind: "file" | "scene" = "file"): string | undefined => {
  const dot = name.lastIndexOf(".");
  const extension = dot < 0 ? "" : name.slice(dot).toLowerCase();
  const allowed = kind === "scene" ? policy.sceneExtensions : policy.fileExtensions;
  if (allowed === null || allowed.includes(extension)) {
    return undefined;
  }
  if (policy.tier === "free") {
    return `Free projects support PCD, PLY, GLB and E57 scenes, native CAD files, report templates, PDFs, images and text attachments. ${extension || "This file type"} uploads require Pro. LAS/LAZ server conversion is available on Pro.`;
  }
  return `Unsupported scene format: ${extension || "no extension"}.`;
};

export class UploadPolicyError extends Error {
  readonly status = 403;
}
