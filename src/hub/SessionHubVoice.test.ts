import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionHub } from "./SessionHub";
import { MAX_VOICE_BYTES } from "./audioTranscription";

const localFetch = globalThis.fetch;
const project = "11000000-0000-4000-8000-000000000001";
const audio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);

describe("protected voice transcription", () => {
  let hub: SessionHub;
  let root: string;
  const upstream = vi.fn<typeof fetch>();
  const post = (body: BodyInit = audio, headers: Record<string, string> = {}) => localFetch(`${hub.origin}/voice/transcriptions`, {
    method: "POST", body,
    headers: { Origin: hub.origin, "Content-Type": "audio/webm;codecs=opus", ...headers },
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cadground-voice-"));
    hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"), undefined,
      join(root, "conversions"), join(root, "poisson"), join(root, "geometry"), undefined,
      "default", join(root, "data"), undefined, join(root, "builtin"));
    await hub.start();
    vi.stubEnv("PROJECT_UUID", project);
    vi.stubEnv("CADGROUND_ORGANIZATION_ID", "");
    vi.stubEnv("CADGROUND_ORGANIZATION_SIGNATURE", "");
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "");
    upstream.mockReset();
    upstream.mockResolvedValue(Response.json({ text: "  Покажи крышу здания.  ", usage: { input_tokens: 10 } }));
    vi.stubGlobal("fetch", upstream);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await hub.stop();
    await rm(root, { recursive: true, force: true });
  });

  it("sends multipart audio with runtime attribution, ignoring browser credentials and tenant", async () => {
    vi.stubEnv("CADGROUND_ORGANIZATION_ID", "own-org");
    vi.stubEnv("CADGROUND_ORGANIZATION_SIGNATURE", "a".repeat(64));
    const response = await post(audio, { Authorization: "Bearer malicious", "X-Organization-Id": "other-org", "X-Organization-Signature": "bad" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, text: "Покажи крышу здания." });
    const [url, options] = upstream.mock.calls[0]!;
    expect(url).toBe("https://appwizzy.com/api/ai-proxy/openai/v1/audio/transcriptions");
    expect(options).toMatchObject({ redirect: "error", headers: { Authorization: `Bearer ${project}`, "X-Organization-Id": "own-org", "X-Organization-Signature": "a".repeat(64) } });
    const form = options!.body as FormData;
    expect(form.get("model")).toBe("gpt-4o-mini-transcribe");
    expect(form.get("response_format")).toBe("json");
    expect(Buffer.from(await (form.get("file") as File).arrayBuffer())).toEqual(audio);
    expect((form.get("file") as File).name).toBe("dictation.webm");
    expect(await readdir(join(root, "data/project/files"))).toEqual([]);
    expect(await readdir(join(root, "data/project/outputs"))).toEqual([]);
  });

  it("uses the dedicated VM's project and accepts Safari MP4 audio", async () => {
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypM4A "), Buffer.from([0, 0, 0, 0])]);
    expect((await post(mp4, { "Content-Type": "audio/mp4;codecs=mp4a.40.2" })).status).toBe(200);
    const options = upstream.mock.calls[0]![1]!;
    expect(options.headers).toEqual({ Authorization: `Bearer ${project}`, Accept: "application/json" });
    expect(((options.body as FormData).get("file") as File).name).toBe("dictation.mp4");
  });

  it.each([undefined, "https://evil.example", "null"])("rejects missing or nonlocal Origin %s before contacting AppWizzy", async (origin) => {
    const response = await localFetch(`${hub.origin}/voice/transcriptions`, {
      method: "POST", body: audio, headers: { "Content-Type": "audio/webm", ...(origin ? { Origin: origin } : {}) },
    });
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects GET and never starts an agent turn", async () => {
    expect((await localFetch(`${hub.origin}/voice/transcriptions`)).status).toBe(405);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    [Buffer.alloc(0), "audio/webm", 400],
    [Buffer.from("not audio"), "audio/webm", 400],
    [audio, "application/json", 415],
    [Buffer.alloc(MAX_VOICE_BYTES + 1), "audio/webm", 413],
  ])("rejects invalid or oversized audio without sending it upstream", async (body, mime, status) => {
    expect((await post(body, { "Content-Type": mime })).status).toBe(status);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("enforces the size limit for chunked requests without Content-Length", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${hub.origin}/voice/transcriptions`, {
        method: "POST", headers: { Origin: hub.origin, "Content-Type": "audio/webm" },
      }, (response) => { response.resume(); resolve(response.statusCode!); });
      request.on("error", reject);
      request.write(audio);
      request.end(Buffer.alloc(MAX_VOICE_BYTES));
    });
    expect(status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("fails closed when runtime credentials or shared attribution are missing", async () => {
    vi.stubEnv("PROJECT_UUID", "");
    expect((await post()).status).toBe(503);
    vi.stubEnv("PROJECT_UUID", project);
    vi.stubEnv("CADGROUND_FREE_ORGANIZATION_ID", "own-org");
    expect((await post()).status).toBe(503);
    vi.stubEnv("CADGROUND_ORGANIZATION_ID", "own-org");
    vi.stubEnv("CADGROUND_ORGANIZATION_SIGNATURE", "invalid");
    expect((await post()).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([402, 429, 401, 403, 500])("returns a safe actionable error for AppWizzy status %s", async (status) => {
    upstream.mockResolvedValue(Response.json({ error: { message: "private key details" } }, { status }));
    const response = await post();
    expect(response.status).toBe(status === 401 || status === 403 ? 503 : status === 500 ? 502 : status);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).not.toContain("private key");
    expect(body.error).not.toContain(project);
  });

  it.each([{ text: "" }, { text: 42 }, { text: "x".repeat(64_001) }])("rejects empty or malformed transcription", async (body) => {
    upstream.mockResolvedValue(Response.json(body));
    expect((await post()).status).toBe(body.text === "" ? 400 : 502);
  });

  it("limits concurrent work and frees the slot after completion", async () => {
    let complete!: (response: Response) => void;
    upstream.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const first = post();
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
    expect((await post()).status).toBe(429);
    complete(Response.json({ text: "First" }));
    expect((await first).status).toBe(200);
    expect((await post()).status).toBe(200);
  });

  it("aborts upstream work when the browser disconnects and releases the slot", async () => {
    let upstreamSignal: AbortSignal | undefined;
    upstream.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      upstreamSignal = options!.signal!;
      upstreamSignal.addEventListener("abort", () => reject(upstreamSignal!.reason), { once: true });
    }));
    const controller = new AbortController();
    const first = localFetch(`${hub.origin}/voice/transcriptions`, {
      method: "POST", body: audio, headers: { Origin: hub.origin, "Content-Type": "audio/webm" }, signal: controller.signal,
    }).catch((error: Error) => error);
    await vi.waitFor(() => expect(upstreamSignal).toBeDefined());
    controller.abort();
    await first;
    await vi.waitFor(() => expect(upstreamSignal!.aborted).toBe(true));
    expect((await post()).status).toBe(200);
  });

  it("bounds slow upstream requests and returns a retryable timeout", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    upstream.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true });
    }));
    const pending = post();
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
    expect(timeout).toHaveBeenCalledWith(60_000);
    deadline.abort(new DOMException("test timeout", "TimeoutError"));
    const response = await pending;
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ ok: false, error: "Speech recognition timed out. Please try again." });
    timeout.mockRestore();
    expect((await post()).status).toBe(200);
  });
});
