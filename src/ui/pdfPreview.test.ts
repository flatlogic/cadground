// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pdfjs-dist", () => ({ getDocument: vi.fn(), GlobalWorkerOptions: {} }));
import { getDocument } from "pdfjs-dist";
import { previewPdf } from "./pdfPreview";

let content: HTMLElement;
let controller: AbortController;
let render: ReturnType<typeof vi.fn>;
let cancel: ReturnType<typeof vi.fn>;
let destroy: ReturnType<typeof vi.fn>;
let getPage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("BASE_URL", "/cadground/");
  content = document.createElement("div");
  controller = new AbortController();
  cancel = vi.fn();
  destroy = vi.fn().mockResolvedValue(undefined);
  render = vi.fn().mockReturnValue({ promise: Promise.resolve(), cancel });
  getPage = vi.fn().mockResolvedValue({
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }), render,
  });
  vi.mocked(getDocument).mockReturnValue({
    promise: Promise.resolve({ numPages: 2, getPage }), destroy,
  } as unknown as ReturnType<typeof getDocument>);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("%PDF fixture")));
});

afterEach(() => {
  controller.abort();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("sandbox-compatible PDF preview", () => {
  it("uses the authorized URL, bounds the canvas, and lets users read all pages", async () => {
    const url = "/cadground/hub/workspace-files/content?workspace=own&editorSession=fixture&path=report.pdf";
    await previewPdf(content, url, controller.signal);
    expect(fetch).toHaveBeenCalledWith(url, { signal: controller.signal });
    expect(getDocument).toHaveBeenCalledWith(expect.objectContaining({ enableXfa: false }));
    const buttons = content.querySelectorAll("button");
    expect(buttons[0]!.disabled).toBe(true);
    expect(buttons[1]!.disabled).toBe(false);
    expect(content.textContent).toContain("Page 1 of 2");
    expect(content.querySelector("canvas")!.width).toBe(1200);
    expect(content.querySelector("canvas")!.height).toBe(1600);
    buttons[1]!.click();
    await vi.waitFor(() => expect(content.textContent).toContain("Page 2 of 2"));
    expect(buttons[0]!.disabled).toBe(false);
    expect(buttons[1]!.disabled).toBe(true);
    expect(getPage).toHaveBeenNthCalledWith(2, 2);
    buttons[0]!.click();
    await vi.waitFor(() => expect(content.textContent).toContain("Page 1 of 2"));
    controller.abort();
    expect(cancel).toHaveBeenCalled();
    expect(destroy).toHaveBeenCalled();
  });

  it("does not parse a denied file response", async () => {
    vi.mocked(getDocument).mockClear();
    vi.mocked(fetch).mockResolvedValue(new Response("Access denied", { status: 403 }));
    await expect(previewPdf(content, "/denied.pdf", controller.signal)).rejects.toThrow("HTTP 403");
    expect(getDocument).not.toHaveBeenCalled();
    expect(content.children).toHaveLength(0);
  });

  it("releases a pending document and cannot replace the next file after cancellation", async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(getDocument).mockClear();
    vi.mocked(getDocument).mockReturnValue({
      promise: new Promise((resolve) => { finish = resolve; }), destroy,
    } as unknown as ReturnType<typeof getDocument>);
    const pending = previewPdf(content, "/report.pdf", controller.signal);
    await vi.waitFor(() => expect(getDocument).toHaveBeenCalled());
    controller.abort();
    content.textContent = "Next file";
    finish({ numPages: 2, getPage });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(destroy).toHaveBeenCalled();
    expect(content.textContent).toBe("Next file");
  });

  it("shows a readable failure when a later page cannot render", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await previewPdf(content, "/report.pdf", controller.signal);
    getPage.mockRejectedValueOnce(new Error("Malformed page"));
    content.querySelectorAll("button")[1]!.click();
    await vi.waitFor(() => expect(content.textContent).toContain("Download it to open it"));
    expect(error).toHaveBeenCalledWith("Could not render the PDF page.", expect.any(Error));
    expect(destroy).toHaveBeenCalled();
  });
});
