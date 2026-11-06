import type { SceneSourceIdentity } from "./core/types";

export const sceneSourceKey = (source: SceneSourceIdentity): string =>
  `${source.kind}:${source.id}`;

export const sceneUrlValue = (source: SceneSourceIdentity): string => {
  if (source.kind === "builtin") {
    return source.id;
  }
  return source.kind === "model" ? sceneSourceKey(source) : `upload:${source.id}`;
};

export const sceneKeyFromUrlValue = (value: string): string => {
  if (value.startsWith("upload:")) {
    return `shared-file:${value.slice("upload:".length)}`;
  }
  if (value.startsWith("model:")) {
    return value;
  }
  return `builtin:${value}`;
};
