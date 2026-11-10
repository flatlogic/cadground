export const chatProviders = {
  codex: "Codex",
  claude: "Claude Code",
  kimi: "Kimi Code",
  opencode: "OpenCode",
  hermes: "Hermes Agent",
} as const;

export type ChatProvider = keyof typeof chatProviders;
export type AcpProvider = "kimi" | "opencode" | "hermes";

export function isChatProvider(value: string): value is ChatProvider {
  return Object.hasOwn(chatProviders, value);
}

export interface ChatSettings {
  model?: string;
  modelMode?: "auto" | "custom";
  effort?: string;
}

export interface ChatModelOptions extends ChatSettings {
  defaultModel?: string;
  warning?: string;
  models: Array<{ value: string; name: string; efforts?: string[]; defaultEffort?: string }>;
  efforts: string[];
}

export function modelUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error);
  return /model_not_found|unsupported_model|unknown model|model[^\n]{0,180}(?:not supported|not available|not found|does not exist|do not have access)/i.test(message ?? "");
}
