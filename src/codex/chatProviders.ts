export const chatProviders = {
  codex: "Codex",
  claude: "Claude Code",
  kimi: "Kimi Code",
  opencode: "OpenCode",
  hermes: "Hermes Agent",
} as const;

export type ChatProvider = keyof typeof chatProviders;
export type AcpProvider = "claude" | "kimi" | "opencode" | "hermes";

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
  models: Array<{ value: string; name: string; disabledReason?: string; efforts?: string[]; defaultEffort?: string }>;
  efforts: string[];
}

export function hostedChatModels(env: Record<string, string | undefined>): ChatModelOptions {
  const free = Boolean(env.CADGROUND_FREE_ORGANIZATION_ID);
  const sol = { value: "gpt-6.1-sol", name: "Sol 6.1" };
  const astra = { value: "gpt-6-astra", name: "Astra 6" };
  const models = free ? [sol, { ...astra, disabledReason: "Upgrade to Pro" }] : [astra, sol];
  const defaultModel = free ? sol.value : astra.value;
  return { model: defaultModel, defaultModel, models, efforts: [] };
}

export function modelUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error);
  return /model_not_found|unsupported_model|unknown model|model[^\n]{0,180}(?:not supported|not available|not found|does not exist|do not have access)/i.test(message ?? "");
}
