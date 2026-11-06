export function allowanceFailure(error: unknown): string | undefined {
  const message = typeof error === "string" ? error
    : error && typeof error === "object" ? [
      "message" in error ? error.message : undefined,
      "additionalDetails" in error ? error.additionalDetails : undefined,
    ].filter(value => typeof value === "string").join("\n") : "";
  if (/"error"\s*:\s*"ai_allowance_exhausted"/.test(message)) {
    return "AI work paused: your organization does not have enough available AI balance for the next request. Completed work and files are preserved. Check AI allowance in Cloud → Usage. When funds are available, send a message here to continue; work will not restart automatically.";
  }
  if (/"error"\s*:\s*"ai_allowance_unavailable"/.test(message)) {
    return "AI work paused because the allowance service could not authorize the next request. Completed work and files are preserved. Try again later by sending a message here; work will not restart automatically.";
  }
  return undefined;
}
