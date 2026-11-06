import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ChatProvider } from "./chatProviders";

const provider = z.enum(["codex", "claude", "kimi", "opencode", "hermes"]);
const launch = z.strictObject({
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
});
const configuration = z.strictObject({
  defaultProvider: provider.optional(),
  providers: z.strictObject({
    codex: launch.omit({ args: true }).optional(),
    claude: launch.omit({ args: true }).optional(),
    kimi: launch.optional(),
    opencode: launch.optional(),
    hermes: launch.optional(),
  }).optional(),
});

export type LocalChatLaunch = z.infer<typeof launch>;

export function readLocalChatConfig(env: NodeJS.ProcessEnv = process.env): z.infer<typeof configuration> {
  const path = env.CADGROUND_LOCAL_CHAT_CONFIG ?? fileURLToPath(new URL("../../.local/chat.json", import.meta.url));
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch (error) {
    if (!env.CADGROUND_LOCAL_CHAT_CONFIG && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  return configuration.parse(JSON.parse(text));
}

export function localChatLaunch(provider: ChatProvider, env: NodeJS.ProcessEnv): LocalChatLaunch {
  if (env.CADGROUND_LOCAL_MODE !== "1") {
    return {};
  }
  return readLocalChatConfig(env).providers?.[provider] ?? {};
}
