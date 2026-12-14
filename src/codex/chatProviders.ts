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

const solModels = [
  { value: "gpt-6.2-sol", name: "Sol 6.2" },
  { value: "gpt-6.1-sol", name: "Sol 6.1" },
] as const;
const astraModels = [
  { value: "gpt-6.3-astra", name: "Astra 6.3" },
  { value: "gpt-6.2-astra", name: "Astra 6.2" },
  { value: "gpt-6-astra", name: "Astra 6" },
] as const;

export function hostedChatModels(env: Record<string, string | undefined>) {
  const free = Boolean(env.CADGROUND_FREE_ORGANIZATION_ID);
  const models: ChatModelOptions["models"] = free
    ? [...solModels, ...astraModels.map(model => ({ ...model, disabledReason: "Upgrade to Pro" }))]
    : [...astraModels, ...solModels];
  const defaultModel = free ? solModels[0].value : astraModels[0].value;
  return { model: defaultModel, defaultModel, models, efforts: [] } satisfies ChatModelOptions;
}

export function modelUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error);
  return /model_not_found|unsupported_model|unknown model|model[^\n]{0,180}(?:not supported|not available|not found|does not exist|do not have access)/i.test(message ?? "");
}
