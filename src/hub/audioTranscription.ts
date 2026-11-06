import type { IncomingMessage } from "node:http";

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const VOICE_TIMEOUT_MS = 60_000;
const TRANSCRIPTION_URL = "https://appwizzy.com/api/ai-proxy/openai/v1/audio/transcriptions";
const AUDIO_EXTENSIONS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/mp4": "mp4",
};

export class VoiceInputError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// Runtime credentials, never browser headers, decide the billable project and
// organization. Dedicated VMs can use AppWizzy's configured organization.
function proxyHeaders(): Record<string, string> {
  const project = process.env.PROJECT_UUID?.trim();
  if (!project || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(project)) {
    throw new VoiceInputError(503, "Voice input is not configured for this environment.");
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${project}`,
    Accept: "application/json",
  };
  const organization = process.env.CADGROUND_ORGANIZATION_ID;
  const signature = process.env.CADGROUND_ORGANIZATION_SIGNATURE;
  if (organization || signature || process.env.CADGROUND_FREE_ORGANIZATION_ID) {
    if (!organization || organization !== organization.trim() || /[\x00-\x1f\x7f]/.test(organization) ||
        !signature || !/^[0-9a-f]{64}$/.test(signature)) {
      throw new VoiceInputError(503, "Voice input organization attribution is not configured.");
    }
    headers["X-Organization-Id"] = organization;
    headers["X-Organization-Signature"] = signature;
  }
  return headers;
}

function readAudio(request: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onError = (error: Error) => {
      cleanup();
      request.resume();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_VOICE_BYTES) {
        onError(new VoiceInputError(413, "The recording is too large. Record a shorter message."));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onAbort = () => onError(signal.reason);
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
}

export async function transcribeAudio(request: IncomingMessage, signal: AbortSignal): Promise<string> {
  if (process.env.CADGROUND_LOCAL_MODE === "1") {
    throw new VoiceInputError(503, "Voice transcription is not available through the local Codex subscription. Use text chat.");
  }
  const mime = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  const extension = AUDIO_EXTENSIONS[mime];
  if (!extension) {
    throw new VoiceInputError(415, "Record audio in WebM or MP4 format.");
  }
  const length = request.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_VOICE_BYTES)) {
    throw new VoiceInputError(413, "The recording is too large. Record a shorter message.");
  }
  const headers = proxyHeaders();
  const audio = await readAudio(request, signal);
  if (audio.length === 0) {
    throw new VoiceInputError(400, "The recording is empty. Please try again.");
  }
  const validContainer = mime === "audio/webm"
    ? audio.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    : audio.length >= 12 && audio.toString("ascii", 4, 8) === "ftyp";
  if (!validContainer) {
    throw new VoiceInputError(400, "The recording is not valid audio. Please try again.");
  }
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(audio)], { type: mime }), `dictation.${extension}`);
  form.set("model", "gpt-4o-mini-transcribe");
  form.set("response_format", "json");
  const response = await fetch(TRANSCRIPTION_URL, {
    method: "POST", headers, body: form, signal, redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 402) {
      throw new VoiceInputError(402, "There are not enough credits to transcribe this recording.");
    }
    if (response.status === 429) {
      throw new VoiceInputError(429, "Too many voice requests. Please try again shortly.");
    }
    if (response.status === 400) {
      throw new VoiceInputError(400, "The recording could not be transcribed. Please try again.");
    }
    if (response.status === 401 || response.status === 403) {
      throw new VoiceInputError(503, "Voice input access is not configured for this environment.");
    }
    throw new VoiceInputError(502, "Speech recognition is unavailable. Please try again.");
  }
  const result = await response.json() as { text?: unknown };
  if (typeof result.text !== "string" || result.text.length > 64_000) {
    throw new VoiceInputError(502, "Speech recognition returned an invalid response. Please try again.");
  }
  const text = result.text.trim();
  if (!text) {
    throw new VoiceInputError(400, "No speech was detected. Please try again.");
  }
  return text;
}
