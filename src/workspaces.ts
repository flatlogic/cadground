export const DEFAULT_WORKSPACE_ID = "default";
export const MAX_WORKSPACE_ID_LENGTH = 64;

const WORKSPACE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export const normalizeWorkspaceId = (
  value: string | null | undefined,
): string => {
  const normalized = value?.trim().toLowerCase() || DEFAULT_WORKSPACE_ID;
  if (
    normalized.length > MAX_WORKSPACE_ID_LENGTH ||
    !WORKSPACE_ID_PATTERN.test(normalized)
  ) {
    throw new Error(
      "Workspace IDs must contain only lowercase letters, numbers, and hyphens.",
    );
  }
  return normalized;
};

export const workspaceIdFromUrl = (url: string): string =>
  normalizeWorkspaceId(new URL(url).searchParams.get("workspace"));

export const hasWorkspaceInUrl = (url: string): boolean => {
  const workspaceId = new URL(url).searchParams.get("workspace");
  return workspaceId !== null && workspaceId.trim().length > 0;
};

export const urlForWorkspace = (
  url: string,
  workspaceId: string,
): string => {
  const result = new URL(url);
  result.searchParams.set(
    "workspace",
    normalizeWorkspaceId(workspaceId),
  );
  return result.toString();
};

export const browserUrlForWorkspace = (
  currentUrl: string,
  workspaceId: string,
): string => {
  const result = new URL(currentUrl);
  result.searchParams.set(
    "workspace",
    normalizeWorkspaceId(workspaceId),
  );
  result.hash = "";
  return result.toString();
};
