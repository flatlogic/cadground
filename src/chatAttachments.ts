// Keep references in the stored user message, preserving the agent's project-relative filesystem
// path and the protected download link after the conversation is reopened.
export const appendChatFileReferences = (message: string | undefined, paths: string[]): string => {
  if (paths.length === 0) return message ?? "";
  const references = paths.map(path => `:codex-file-citation{path=${JSON.stringify(path)}}`).join("\n");
  return [message, `Attached project files:\n${references}`].filter(Boolean).join("\n\n");
};
