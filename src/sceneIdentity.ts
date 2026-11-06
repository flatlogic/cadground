import type { SceneSourceIdentity } from "./core/types";

export const sceneSourceKey = (source: SceneSourceIdentity): string =>
  `${source.kind}:${source.id}`;

export const sceneStorageId = (source: SceneSourceIdentity): string =>
  `${source.kind}--${encodeURIComponent(source.id).replaceAll(".", "%2E")}`;

export const sceneUrlValue = (source: SceneSourceIdentity): string =>
  source.kind === "builtin" ? source.id : `upload:${source.id}`;

export const sceneKeyFromUrlValue = (value: string): string => {
  if (value.startsWith("upload:")) {
    return `shared-file:${value.slice("upload:".length)}`;
  }
  return `builtin:${value}`;
};
