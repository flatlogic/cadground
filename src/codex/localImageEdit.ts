import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { CodexAppServerClient } from "./CodexAppServerClient";
import type { CodexThreadItem, CodexTurn } from "./types";

// Consume the generated image from the protocol. The model does not need shell
// access to copy an image out of Codex's generated_images directory.
export async function localImageEdit(cwd: string, inputPath: string, prompt: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const inputUrl = `data:image/png;base64,${(await readFile(inputPath)).toString('base64')}`;
  signal?.throwIfAborted();
  let resolveImage!: (path: string) => void;
  let rejectImage!: (error: unknown) => void;
  const image = new Promise<string>((resolve, reject) => { resolveImage = resolve; rejectImage = reject; });
  let explanation = "Codex completed without generating an image.";
  const client = new CodexAppServerClient({ cwd, env: process.env, launch: spawn, sceneTools: false,
    onEvent(event) {
      if (event.kind === "status" && event.status === "error") rejectImage(new Error(event.message));
      if (event.kind !== "notification") return;
      if (event.method === "item/completed") {
        const item = event.params.item as CodexThreadItem;
        if (item.type === "agentMessage" && item.text) explanation = item.text;
        if (item.type === "imageGeneration") {
          if (typeof item.savedPath === "string" && item.status === "completed") resolveImage(item.savedPath);
          else rejectImage(new Error(`Codex image generation failed: ${JSON.stringify(item.failure ?? item.status)}`));
        }
      }
      if (event.method === "turn/completed") {
        const turn = event.params.turn as CodexTurn;
        rejectImage(new Error(turn.error ? JSON.stringify(turn.error) : explanation));
      }
    },
  });
  const abort = () => rejectImage(signal?.reason ?? new Error("Image editing canceled."));
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => rejectImage(new Error("Codex image editing exceeded the ten-minute limit.")), 10 * 60_000);
  try {
    const start = async () => {
      const { thread } = await client.request<{ thread: { id: string } }>("thread/start", {
        cwd, ephemeral: true, model: process.env.CADGROUND_CODEX_MODEL,
        approvalPolicy: "never", sandbox: "read-only",
      });
      await client.request("turn/start", { threadId: thread.id, input: [
        { type: "text", text: prompt, text_elements: [] }, { type: "image", url: inputUrl },
      ], effort: process.env.CADGROUND_CODEX_REASONING_EFFORT ?? "medium" });
    };
    const [, savedPath] = await Promise.all([start(), image]);
    return await readFile(savedPath);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    await client.stop(true);
  }
}
