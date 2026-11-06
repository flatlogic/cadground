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
  effort?: string;
}

export interface ChatModelOptions extends ChatSettings {
  models: Array<{ value: string; name: string; efforts?: string[] }>;
  efforts: string[];
}
