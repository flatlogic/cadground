import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createConnection } from "node:net";
import type { WorkspaceFileEntry, WorkspaceFileListing } from "../workspaceFiles";

export class WorkspaceFileError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export async function hostedStorageRequest(socketPath: string, request: { action: "status" } | {
  action: "demo"; demoId: string; workspace: string;
}): Promise<Record<string, unknown>> {
  return new Promise((resolveRequest, reject) => {
    const socket = createConnection(socketPath);
    let response = "";
    socket.setTimeout(15_000, () => socket.destroy(new Error("Project storage request timed out.")));
    socket.on("error", error => {
      console.error("[CADground storage]", error);
      reject(new WorkspaceFileError(503, "Project storage is unavailable. Please try again."));
    });
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", chunk => {
      response += chunk.toString("utf8");
      if (response.length > 65_536) {
        socket.destroy(new Error("Invalid project storage response."));
      }
    });
    socket.on("end", () => {
      try {
        const data = JSON.parse(response) as Record<string, unknown>;
        if (data.ok !== true) {
          console.error("[CADground storage]", data.error);
          throw new WorkspaceFileError(503, "Project storage could not complete this request. Please try again.");
        }
        resolveRequest(data);
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
  });
}

export async function hostedStorageStatus(socketPath: string): Promise<{
  tier: "free" | "pro"; storageUsed: number; storageLimit: number; availableBytes: number;
}> {
  const status = await hostedStorageRequest(socketPath, { action: "status" });
  if ((status.tier !== "free" && status.tier !== "pro") ||
      ![status.storageUsed, status.storageLimit, status.availableBytes].every(value =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
      status.storageLimit !== (status.tier === "free" ? 100_000_000 : 50_000_000_000)) {
    throw new WorkspaceFileError(503, "Project storage returned an invalid allowance.");
  }
  return status as { tier: "free" | "pro"; storageUsed: number; storageLimit: number; availableBytes: number };
}

export const workspaceFileBytes = async (root: string, counted = new Set<string>()): Promise<number> => {
  let details;
  try {
    details = await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }
  if (details.isSymbolicLink()) {
    return 0;
  }
  if (!details.isDirectory()) {
    if (details.nlink > 1) {
      const key = `${details.dev}:${details.ino}`;
      if (counted.has(key)) {
        return 0;
      }
      counted.add(key);
    }
    return details.size;
  }
  let names;
  try {
    names = await readdir(root);
  } catch (error) {
    // A completed upload can remove its staging directory after lstat.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }
  let total = 0;
  for (const name of names) {
    total += await workspaceFileBytes(resolve(root, name), counted);
  }
  return total;
};

// Never follow links: even a link inside a workspace can point to another project.
export const resolveWorkspacePath = async (root: string, path: string): Promise<string> => {
  if (isAbsolute(path) || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) {
    throw new WorkspaceFileError(403, "The file path must stay inside this workspace.");
  }
  const parts = path.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === ".." || part === ".")) {
    throw new WorkspaceFileError(403, "The file path must stay inside this workspace.");
  }
  let current = await realpath(root);
  for (const part of parts) {
    current = resolve(current, part);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new WorkspaceFileError(403, "Symbolic links cannot be opened in the file browser.");
    }
  }
  return current;
};

const projectFileCanBeDeleted = (root: string, projectRoot: string, path: string): boolean => {
  const projectPath = relative(projectRoot, resolve(root, path));
  return projectPath !== "" &&
    !isAbsolute(projectPath) &&
    projectPath !== ".." &&
    !projectPath.startsWith(`..${sep}`) &&
    !projectPath.split(sep).includes(".cadground");
};

export const listWorkspaceFiles = async (
  root: string,
  projectRoot: string,
  requestedPath: string,
): Promise<WorkspaceFileListing> => {
  const directory = await resolveWorkspacePath(root, requestedPath);
  if (!(await lstat(directory)).isDirectory()) {
    throw new WorkspaceFileError(400, "Choose a folder to browse.");
  }
  const path = requestedPath.split("/").filter(Boolean).join("/");
  const names = await readdir(directory);
  const entries = await Promise.all(names.map(async (name): Promise<WorkspaceFileEntry | undefined> => {
    let details;
    try {
      details = await lstat(resolve(directory, name));
    } catch (error) {
      // Scene saves and agent outputs can be replaced between readdir and lstat.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
    const entryPath = path ? `${path}/${name}` : name;
    const kind = details.isSymbolicLink() ? "symlink" : details.isDirectory() ? "directory" : "file";
    return {
      name,
      path: entryPath,
      kind,
      byteLength: details.size,
      modifiedAt: details.mtime.toISOString(),
      canDelete: details.isFile() && projectFileCanBeDeleted(root, projectRoot, entryPath),
    };
  }));
  return {
    path,
    uploadsPath: relative(root, resolve(projectRoot, "files")).split(sep).join("/"),
    outputsPath: relative(root, resolve(projectRoot, "outputs")).split(sep).join("/"),
    entries: entries.filter((entry): entry is WorkspaceFileEntry => entry !== undefined)
      .sort((left, right) => Number(right.kind === "directory") - Number(left.kind === "directory") ||
        left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" })),
  };
};

export const resolveWorkspaceFile = async (root: string, path: string): Promise<string> => {
  const file = await resolveWorkspacePath(root, path);
  if (!(await lstat(file)).isFile()) {
    throw new WorkspaceFileError(400, "Choose an individual file.");
  }
  return file;
};

export const deleteWorkspaceFile = async (root: string, projectRoot: string, path: string): Promise<void> => {
  const file = await resolveWorkspaceFile(root, path);
  if (!projectFileCanBeDeleted(root, projectRoot, path)) {
    throw new WorkspaceFileError(403, "This file is managed by CADground and is read-only.");
  }
  await unlink(file);
};
