export interface WorkspaceFileEntry {
  name: string;
  path: string;
  kind: "file" | "directory" | "symlink";
  byteLength: number;
  modifiedAt: string;
  canDelete: boolean;
}

export interface WorkspaceFileListing {
  path: string;
  uploadsPath: string;
  outputsPath: string;
  entries: WorkspaceFileEntry[];
}

export const MAX_FILE_PREVIEW_BYTES = 1024 * 1024;
