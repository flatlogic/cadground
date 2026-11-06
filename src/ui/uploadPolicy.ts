import type { UploadPolicy } from "../uploadPolicy";

export async function loadUploadPolicy(url: string): Promise<UploadPolicy> {
  const response = await fetch(url);
  const body = await response.json() as { ok?: boolean; policy?: UploadPolicy; error?: string };
  const policy = body.policy;
  if (!response.ok || !body.ok || !policy ||
    !["free", "pro", "local"].includes(policy.tier) ||
    !Array.isArray(policy.sceneExtensions) || !policy.sceneExtensions.every(extension => typeof extension === "string") ||
    !(policy.fileExtensions === null || (Array.isArray(policy.fileExtensions) && policy.fileExtensions.every(extension => typeof extension === "string"))) ||
    typeof policy.remoteConversion !== "boolean") {
    throw new Error(body.error ?? "Could not check the supported upload formats. Please try again.");
  }
  return policy;
}

export function applyUploadAccept(input: HTMLInputElement, extensions: string[] | null): void {
  if (extensions === null) {
    input.removeAttribute("accept");
  } else {
    input.accept = extensions.join(",");
  }
}
