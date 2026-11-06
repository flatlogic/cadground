// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./uploadPolicy", async (importOriginal) => ({
  ...await importOriginal<typeof import("./uploadPolicy")>(),
  loadUploadPolicy: vi.fn(),
}));
import { loadUploadPolicy } from "./uploadPolicy";
import type { WorkspaceFileEntry, WorkspaceFileListing } from "../workspaceFiles";
import { WorkspaceFiles } from "./WorkspaceFiles";
vi.mock("./pdfPreview", () => ({ previewPdf: vi.fn().mockResolvedValue(undefined) }));
import { previewPdf } from "./pdfPreview";

let files: WorkspaceFiles;
let panel: HTMLElement;
let fetchMock: ReturnType<typeof vi.fn>;
const entry = (path: string, kind: WorkspaceFileEntry["kind"] = "file"): WorkspaceFileEntry => ({
  path, name: path.split("/").at(-1)!, kind, byteLength: 12,
  modifiedAt: "2026-10-13T10:00:00.000Z", canDelete: kind === "file",
});
const listing = (path: string, entries: WorkspaceFileEntry[]): WorkspaceFileListing => ({
  path, entries, uploadsPath: "project/files", outputsPath: "project/outputs",
});
const reply = (body: unknown) => new Response(JSON.stringify({ ok: true, ...body as object }));
const requestedPaths = () => fetchMock.mock.calls.map(([url]) => new URL(url as string).searchParams.get("path"));

beforeEach(() => {
  vi.stubEnv("BASE_URL", "/cadground/");
  document.body.innerHTML = '<div id="launcher"></div><div id="panel" hidden></div>';
  panel = document.querySelector("#panel")!;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  files = new WorkspaceFiles({
    workspaceId: "fixture", launcherHost: document.querySelector("#launcher")!, panelHost: panel,
    onOpen: vi.fn(),
  });
});

afterEach(() => {
  files.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("project Files navigation", () => {
  it("blocks dropped LAZ on Free before issuing a project upload", async () => {
    vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "free", sceneExtensions: [".glb", ".ply", ".pcd", ".e57"], fileExtensions: [".glb", ".ply", ".pcd", ".e57", ".pdf"], remoteConversion: false });
    const upload = vi.fn();
    vi.stubGlobal("XMLHttpRequest", upload);
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValue(reply(listing("project/files", [])));
    const event = new Event("drop", { cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["laz"], "hotel.laz")] } });
    panel.dispatchEvent(event);
    await vi.waitFor(() => expect(panel.querySelector("#files-status")!.textContent).toContain("Pro"));
    expect(upload).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(fetchMock.mock.calls[0]![0]).pathname).toContain("/workspace-files");
    expect(panel.querySelector<HTMLButtonElement>("#files-upload")!.disabled).toBe(false);
  });

  it("keeps file uploads blocked when policy loading fails", async () => {
    vi.mocked(loadUploadPolicy).mockRejectedValue(new Error("Could not check upload formats"));
    panel.querySelector<HTMLButtonElement>("#files-upload")!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-error")!.textContent).toContain("Could not check upload formats"));
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("opens the full workspace tree and keeps managed files read-only", async () => {
    fetchMock.mockImplementation((url: string) => new URL(url).pathname.endsWith("/content")
      ? Promise.resolve(new Response('{"name":"Current project"}'))
      : Promise.resolve(reply(listing("", [
        entry("project", "directory"), entry("scenes", "directory"),
        { ...entry("workspace.json"), canDelete: false },
      ]))));
    files.open();
    await vi.waitFor(() => expect(panel.querySelectorAll(".workspace-files-entry")).toHaveLength(3));
    expect(requestedPaths()).toEqual([""]);
    expect([...panel.querySelectorAll(".workspace-files-entry strong")].map(item => item.textContent)).toEqual(["project", "scenes", "workspace.json"]);
    expect([...panel.querySelectorAll("[data-folder]")].map((button) => button.textContent)).toEqual(["All files", "Uploads", "Outputs"]);
    expect(panel.querySelector("#files-breadcrumbs")!.textContent).toBe("All files");
    expect(panel.querySelector('[aria-label="Delete workspace.json"]')).toBeNull();
    panel.querySelectorAll<HTMLButtonElement>(".workspace-files-entry")[2]!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-preview-content pre")!.textContent).toContain("Current project"));
    expect(panel.querySelector("#files-open")).toBeNull();
  });

  it("browses saved scene files and returns to the full tree using breadcrumbs and shortcuts", async () => {
    fetchMock.mockImplementation((url: string) => {
      const path = new URL(url).searchParams.get("path")!;
      if (new URL(url).pathname.endsWith("/content")) {
        return Promise.resolve(new Response('{"surfaces":[{"type":"plane"}]}'));
      }
      const entries = path === "" ? [entry("scenes", "directory")] :
        path === "scenes" ? [entry("scenes/demo", "directory")] :
        path === "scenes/demo" ? [{ ...entry("scenes/demo/latest.json"), canDelete: false }] :
        path === "project/files" ? [entry("project/files/demo-e1", "directory")] :
        path === "project/outputs" ? [entry("project/outputs/reports", "directory")] : [];
      return Promise.resolve(reply(listing(path, entries)));
    });
    files.open();
    await vi.waitFor(() => expect(panel.querySelector(".workspace-files-entry")).not.toBeNull());
    panel.querySelector<HTMLButtonElement>(".workspace-files-entry")!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-breadcrumbs")!.textContent).toBe("All files / scenes"));
    panel.querySelector<HTMLButtonElement>(".workspace-files-entry")!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-breadcrumbs")!.textContent).toBe("All files / scenes / demo"));
    panel.querySelector<HTMLButtonElement>(".workspace-files-entry")!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-preview-content pre")!.textContent).toContain("plane"));
    expect(panel.querySelector('[aria-label="Delete latest.json"]')).toBeNull();
    panel.querySelector<HTMLButtonElement>("#files-breadcrumbs button")!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-breadcrumbs")!.textContent).toBe("All files"));
    panel.querySelector<HTMLButtonElement>('[data-folder="uploads"]')!.click();
    await vi.waitFor(() => expect(panel.querySelector(".workspace-files-entry strong")!.textContent).toBe("demo-e1"));
    panel.querySelector<HTMLButtonElement>(".workspace-files-entry")!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-breadcrumbs")!.textContent).toBe("All files / project / files / demo-e1"));
    const calls = fetchMock.mock.calls.length;
    files.close();
    files.open();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(calls + 1));
    expect(requestedPaths().at(-1)).toBe("project/files/demo-e1");
    panel.querySelector<HTMLButtonElement>('[data-folder="outputs"]')!.click();
    await vi.waitFor(() => expect(panel.querySelector(".workspace-files-entry strong")!.textContent).toBe("reports"));
    panel.querySelector<HTMLButtonElement>(".workspace-files-entry")!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-breadcrumbs")!.textContent).toBe("All files / project / outputs / reports"));
    panel.querySelector<HTMLButtonElement>('[data-folder="root"]')!.click();
    await vi.waitFor(() => expect(panel.querySelector("#files-breadcrumbs")!.textContent).toBe("All files"));
  });

  it("retains image, PDF and user JSON previews plus Downloads inside the project", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (new URL(url).pathname.endsWith("/content")) {
        return Promise.resolve(new Response('{"survey":"uploaded by user"}'));
      }
      if (new URL(url).searchParams.get("path") === "") {
        return Promise.resolve(reply(listing("", [entry("project", "directory")])));
      }
      return Promise.resolve(reply(listing("project/files", [
        entry("project/files/view.png"), entry("project/files/notes.pdf"), entry("project/files/survey.json"),
      ])));
    });
    files.open();
    await vi.waitFor(() => expect(panel.querySelector(".workspace-files-entry strong")!.textContent).toBe("project"));
    panel.querySelector<HTMLButtonElement>('[data-folder="uploads"]')!.click();
    await vi.waitFor(() => expect(panel.querySelectorAll(".workspace-files-entry")).toHaveLength(3));
    const rows = panel.querySelectorAll<HTMLButtonElement>(".workspace-files-entry");
    rows[0]!.click();
    expect(panel.querySelector<HTMLImageElement>("#files-preview-content img")!.src).toContain("path=project%2Ffiles%2Fview.png");
    rows[1]!.click();
    await vi.waitFor(() => expect(previewPdf).toHaveBeenCalled());
    const [content, pdfUrl, signal] = vi.mocked(previewPdf).mock.calls.at(-1)!;
    expect(content).toBe(panel.querySelector("#files-preview-content"));
    expect(pdfUrl).toContain("path=project%2Ffiles%2Fnotes.pdf");
    expect(panel.querySelector("#files-preview-content iframe")).toBeNull();
    expect(signal.aborted).toBe(false);
    rows[2]!.click();
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(panel.querySelector("#files-preview-content pre")!.textContent).toContain("uploaded by user"));
    const download = new URL(panel.querySelector<HTMLAnchorElement>("#files-download")!.href);
    expect(download.searchParams.get("path")).toBe("project/files/survey.json");
    expect(download.searchParams.get("download")).toBe("1");
    expect(download.searchParams.get("workspace")).toBe("fixture");
    const link = panel.querySelector<HTMLAnchorElement>("#files-download")!;
    expect(link.hasAttribute("download")).toBe(false);
    expect(link.target).toBe(document.querySelector<HTMLIFrameElement>("iframe[data-cadground-download]")!.name);
  });
  it("uploads valid files in a mixed batch and names the rejected file", async () => {
    vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "free", sceneExtensions: [".ply"], fileExtensions: [".pdf"], remoteConversion: false });
    const access = files as unknown as { uploadFile(file: File): Promise<void>; upload(files: File[]): Promise<void> };
    const upload = vi.spyOn(access, "uploadFile").mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(reply(listing("project/files", [entry("project/files/brief.pdf")])));
    const valid = new File(["%PDF"], "brief.pdf");
    await access.upload([new File(["archive"], "source.zip"), valid]);
    expect(upload).toHaveBeenCalledExactlyOnceWith(valid);
    expect(panel.querySelector("#files-status")!.textContent).toContain("Uploaded 1 of 2");
    expect(panel.querySelector("#files-status")!.textContent).toContain("source.zip");
  });

  it("rejects an oversized file before transmission while accepting other files", async () => {
    vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "local", sceneExtensions: [".ply"], fileExtensions: null, remoteConversion: false });
    const access = files as unknown as { uploadFile(file: File): Promise<void>; upload(files: File[]): Promise<void> };
    const upload = vi.spyOn(access, "uploadFile").mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(reply(listing("project/files", [])));
    const oversized = new File([], "oversized.txt");
    Object.defineProperty(oversized, "size", { value: 8 * 1024 ** 3 + 1 });
    const accepted = new File(["notes"], "notes.txt");
    await access.upload([oversized, accepted]);
    expect(upload).toHaveBeenCalledExactlyOnceWith(accepted);
    expect(panel.querySelector("#files-status")!.textContent).toContain("oversized.txt");
    expect(panel.querySelector("#files-status")!.textContent).toContain("8 GiB");
  });

  it("keeps successful files and names a failed transfer before a safe retry", async () => {
    vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "local", sceneExtensions: [], fileExtensions: null, remoteConversion: false });
    const access = files as unknown as { uploadFile(file: File): Promise<void>; upload(files: File[]): Promise<void> };
    const upload = vi.spyOn(access, "uploadFile").mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("The upload connection failed.")).mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValue(reply(listing("project/files", [])));
    const batch = ["first.txt", "retry.txt", "last.txt"].map(name => new File([name], name));
    await access.upload(batch);
    expect(upload).toHaveBeenCalledTimes(3);
    expect(panel.querySelector("#files-status")!.textContent).toContain("Uploaded 2 of 3");
    expect(panel.querySelector("#files-status")!.textContent).toContain("retry.txt: The upload connection failed.");
    await access.upload([batch[1]!]);
    expect(upload).toHaveBeenCalledTimes(4);
    expect(upload).toHaveBeenLastCalledWith(batch[1]);
    expect(panel.querySelector("#files-status")!.textContent).toContain("Uploaded 1 of 1");
  });

});
