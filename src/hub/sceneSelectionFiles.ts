import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { RegionSelection } from "../core/types";
import { resolveWorkspacePath } from "./workspaceFiles";

const projectPath = (path: string, outputsOnly = false): void => {
  const parts = path.split("/");
  if (
    !(outputsOnly
      ? parts[0] === "outputs"
      : ["files", "outputs"].includes(parts[0]!)) ||
    parts.length < 2 ||
    parts.some(
      (part) =>
        !part || part.startsWith(".") || /[\\:\u0000-\u001f\u007f]/.test(part),
    )
  ) {
    throw new Error(
      `Use a project-relative path under ${outputsOnly ? "outputs/" : "files/ or outputs/"}, without links or traversal.`,
    );
  }
};

export const readSelectionFile = async (
  root: string,
  path: string,
): Promise<RegionSelection> => {
  projectPath(path);
  const canonical = await resolveWorkspacePath(root, path);
  const handle = await open(
    canonical,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const details = await handle.stat();
    if (
      !details.isFile() ||
      details.nlink !== 1 ||
      details.size > 64 * 1024 * 1024
    )
      throw new Error(
        "Selection files must be regular JSON files smaller than 64 MiB.",
      );
    const selection = JSON.parse(
      await handle.readFile("utf8"),
    ) as RegionSelection;
    if (
      !selection ||
      typeof selection !== "object" ||
      "project_file_path" in selection ||
      ("kind" in selection && selection.kind === "unassigned")
    ) {
      throw new Error(
        "A selection file must contain exact IDs or encoded membership, not another file or a dynamic remainder.",
      );
    }
    return selection;
  } finally {
    await handle.close();
  }
};

export const writeSceneOutput = async (
  root: string,
  path: string,
  bytes: Uint8Array,
): Promise<void> => {
  projectPath(path, true);
  const parts = dirname(path).split("/");
  let current = "";
  for (const part of parts) {
    const parent = await resolveWorkspacePath(root, current);
    await mkdir(resolve(parent, part), { recursive: true });
    current = current ? `${current}/${part}` : part;
    await resolveWorkspacePath(root, current);
  }
  const parent = await resolveWorkspacePath(root, dirname(path));
  const handle = await open(resolve(parent, basename(path)), "wx", 0o600);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
};

export const writeSelectionAsset = async (
  root: string,
  value: unknown,
): Promise<{ projectFilePath: string; url: string }> => {
  const bytes = Buffer.from(JSON.stringify(value));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const projectFilePath = `outputs/analysis/selection-assets/${hash}.json`;
  try {
    await writeSceneOutput(root, projectFilePath, bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const file = await resolveWorkspacePath(root, projectFilePath);
    if (
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex") !== hash
    )
      throw new Error(
        "A cached selection asset was modified; remove it before retrying.",
      );
  }
  return {
    projectFilePath,
    url: `/project-files/content?path=${encodeURIComponent(projectFilePath)}`,
  };
};
