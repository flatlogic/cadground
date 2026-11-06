// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./uploadPolicy", async (importOriginal) => ({
  ...await importOriginal<typeof import("./uploadPolicy")>(),
  loadUploadPolicy: vi.fn().mockResolvedValue({ tier: "local", sceneExtensions: [".glb", ".ply", ".pcd", ".e57", ".las", ".laz", ".zip"], fileExtensions: null, remoteConversion: false }),
}));
import type { PointCloudUploadProgress, PointCloudUploadResult } from "./CadgroundApp";
import { CodexChat } from "./CodexChat";
import { loadUploadPolicy } from "./uploadPolicy";
import { appendChatFileReferences } from "../chatAttachments";

let chat: CodexChat;
let cloudUpload: ReturnType<typeof vi.fn<(file: File, onProgress: (progress: PointCloudUploadProgress) => void) => Promise<PointCloudUploadResult>>>;
let requests: Array<{ url: URL; init: RequestInit }>;
let failUpload = false;
const access = () => chat as unknown as { attachFile(file: File): Promise<void>; sendMessage(): Promise<void>; messageItem(role: "user", text: string): HTMLElement };

beforeEach(() => {
  vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "local", sceneExtensions: [".glb", ".ply", ".pcd", ".e57", ".las", ".laz"], fileExtensions: null, remoteConversion: false });
  requests = [];
  failUpload = false;
  vi.stubEnv("BASE_URL", "/cadground/");
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    requests.push({ url, init });
    if (url.pathname.endsWith("/project-files")) {
      if (failUpload) return new Response(JSON.stringify({ ok: false, error: "A project file with this name already exists." }), { status: 409 });
      const name = decodeURIComponent((init.headers as Record<string, string>)["X-CADground-Filename"]!);
      return new Response(JSON.stringify({ ok: true, file: { name, path: `files/${name}`, byteLength: 10 } }));
    }
    return new Response(JSON.stringify({ ok: true, thread: { id: "thread-1", preview: "Attached files", turns: [] }, data: [], nextCursor: null }));
  }));
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
  cloudUpload = vi.fn().mockResolvedValue({ name: "scan.ply", sampled: false, pointCount: 4 });
  chat = new CodexChat({ workspaceId: "current-project", launcherHost: document.querySelector("#launcher")!, panelHost: document.querySelector("#panel")!, onOpen: vi.fn(), uploadPointCloud: cloudUpload });
  // Attachment tests start after connection synchronization.
  Object.assign(chat, { connectionUnavailable: false, streamConnected: true });
});
afterEach(() => { chat.dispose(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("project files attached to CADground AI", () => {
  it("blocks Free LAZ attachments before saving or starting conversion", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "free", sceneExtensions: [".glb", ".ply", ".pcd", ".e57"], fileExtensions: [".glb", ".ply", ".pcd", ".e57", ".pdf"], remoteConversion: false });
    await access().attachFile(new File(["laz"], "hotel.laz"));
    expect(requests).toHaveLength(0);
    expect(cloudUpload).not.toHaveBeenCalled();
    expect(document.querySelector("#codex-chat-images")!.textContent).toContain("Pro");
    expect(document.querySelector<HTMLButtonElement>("#codex-chat-send")!.disabled).toBe(true);
  });

  it("blocks a file upload if the policy service is unavailable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(loadUploadPolicy).mockRejectedValue(new Error("Could not check upload formats"));
    await access().attachFile(new File(["pdf"], "notes.pdf"));
    expect(requests).toHaveLength(0);
    expect(document.querySelector("#codex-chat-images")!.textContent).toContain("Could not check upload formats");
  });
  it("offers Attach file and sends a saved PDF reference on an attachment-only message", async () => {
    expect(document.querySelector("#codex-chat-attach")!.textContent).toBe("Attach file");
    expect(document.querySelector("#codex-chat-file")!.hasAttribute("accept")).toBe(false);
    const file = new File(["%PDF-1.4"], "spec [draft].pdf", { type: "application/pdf" });
    await access().attachFile(file);
    expect(requests[0]!.url.pathname).toBe("/cadground/hub/project-files");
    expect(requests[0]!.url.searchParams.get("workspace")).toBe("current-project");
    expect(requests[0]!.init.body).toBe(file);
    expect(document.querySelector("#codex-chat-images")!.textContent).toContain("Ready for agent");
    expect(cloudUpload).not.toHaveBeenCalled();
    await access().sendMessage();
    const sent = JSON.parse(requests[1]!.init.body as string);
    expect(sent).toMatchObject({ message: "", imagePaths: [], filePaths: ["files/spec [draft].pdf"] });
    const link = document.querySelector<HTMLAnchorElement>(".codex-chat-message-content a")!;
    expect(link).not.toBeNull();
    expect(new URL(link.href).pathname).toBe("/cadground/hub/project-files/content");
    expect(new URL(link.href).searchParams.get("workspace")).toBe("current-project");
    expect(new URL(link.href).searchParams.get("path")).toBe("files/spec [draft].pdf");
  });

  it("keeps PLY loading into the scene and also references the durable original in chat", async () => {
    const file = new File(["ply\nformat ascii 1.0\nend_header\n"], "scan.ply");
    await access().attachFile(file);
    expect(cloudUpload).toHaveBeenCalledWith(file, expect.any(Function));
    await access().sendMessage();
    expect(JSON.parse(requests[1]!.init.body as string).filePaths).toEqual(["files/scan.ply"]);
  });

  it("does not send a PLY turn while the point-cloud preview is still loading", async () => {
    let finish!: (result: PointCloudUploadResult) => void;
    cloudUpload.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const attached = access().attachFile(new File(["ply"], "scan.ply"));
    await vi.waitFor(() => expect(cloudUpload).toHaveBeenCalled());
    await access().sendMessage();
    expect(requests).toHaveLength(1);
    finish({ id: "scan", name: "scan.ply", sampled: false, pointCount: 4 });
    await attached;
    await access().sendMessage();
    expect(requests).toHaveLength(2);
  });

  it("blocks sending after a failed upload and keeps the draft", async () => {
    failUpload = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const input = document.querySelector<HTMLTextAreaElement>("#codex-chat-input")!;
    input.value = "Read this document";
    await access().attachFile(new File(["hello"], "notes.txt"));
    expect(document.querySelector<HTMLButtonElement>("#codex-chat-send")!.disabled).toBe(true);
    expect(document.querySelector("#codex-chat-images")!.textContent).toContain("already exists");
    await access().sendMessage();
    expect(requests).toHaveLength(1);
    expect(input.value).toBe("Read this document");
  });

  it("renders stored file references as protected links after a conversation is reopened", () => {
    const content = access().messageItem("user", appendChatFileReferences("Read this", ["/srv/org/workspaces/default/project/files/notes.txt"]));
    const link = content.querySelector<HTMLAnchorElement>("a")!;
    expect(link.classList.contains("is-project-file")).toBe(true);
    expect(new URL(link.href).searchParams.get("workspace")).toBe("current-project");
    expect(new URL(link.href).searchParams.get("path")).toBe("/srv/org/workspaces/default/project/files/notes.txt");
    expect(link.textContent).toBe("Open notes.txt");
  });
  it("blocks sending after a stored scan fails to open and keeps the original and draft", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    cloudUpload.mockRejectedValue(new Error("The point-cloud file is corrupt."));
    const input = document.querySelector<HTMLTextAreaElement>("#codex-chat-input")!;
    input.value = "Measure this scan";
    await access().attachFile(new File(["broken"], "bad.ply"));
    expect(document.querySelector<HTMLButtonElement>("#codex-chat-send")!.disabled).toBe(true);
    expect(document.querySelector("#codex-chat-images")!.textContent).toContain("could not open");
    await access().sendMessage();
    expect(requests).toHaveLength(1);
    expect(input.value).toBe("Measure this scan");
    document.querySelector<HTMLButtonElement>('[aria-label="Remove bad.ply"]')!.click();
    expect(document.querySelector<HTMLButtonElement>("#codex-chat-send")!.disabled).toBe(false);
  });

  it("checks the 1 GiB scene limit before storing an auto-loaded scan", async () => {
    const oversized = new File([], "oversized.ply");
    Object.defineProperty(oversized, "size", { value: 1024 ** 3 + 1 });
    await access().attachFile(oversized);
    expect(requests).toHaveLength(0);
    expect(cloudUpload).not.toHaveBeenCalled();
    expect(document.querySelector("#codex-chat-messages")!.textContent).toContain("1 GiB");
  });

  it.each(["survey.zip", "survey.rwp"])("attaches preservation-only %s without claiming it can open as a scene", async name => {
    await access().attachFile(new File(["preserved source"], name));
    expect(requests).toHaveLength(1);
    expect(cloudUpload).not.toHaveBeenCalled();
    expect(document.querySelector("#codex-chat-images")!.textContent).toContain("Ready for agent");
    expect(document.querySelector("#codex-chat-messages")!.textContent).not.toContain("loaded in the current scene");
  });

  it("keeps ten attachments and refuses the eleventh before uploading it", async () => {
    for (let index = 0; index < 11; index++) {
      await access().attachFile(new File(["notes"], `note-${index}.txt`));
    }
    expect(requests).toHaveLength(10);
    expect(document.querySelectorAll(".codex-chat-composer-image")).toHaveLength(10);
    expect(document.querySelector("#codex-chat-messages")!.textContent).toContain("up to 10 files");
    await access().sendMessage();
    expect(JSON.parse(requests[10]!.init.body as string).filePaths).toHaveLength(10);
  });

  it.each([20 * 1024 ** 2 - 1, 20 * 1024 ** 2, 20 * 1024 ** 2 + 1])("checks a %i-byte image before uploading", async size => {
    class FixtureURL extends URL {
      static createObjectURL() { return "blob:fixture"; }
      static revokeObjectURL() {}
    }
    vi.stubGlobal("URL", FixtureURL);
    const file = new File([], "view.png");
    Object.defineProperty(file, "size", { value: size });
    await access().attachFile(file);
    expect(requests).toHaveLength(size > 20 * 1024 ** 2 ? 0 : 1);
    if (size > 20 * 1024 ** 2) {
      expect(document.querySelector("#codex-chat-messages")!.textContent).toContain("20 MiB");
    }
  });

});
