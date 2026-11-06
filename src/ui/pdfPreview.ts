import { getDocument, GlobalWorkerOptions, type RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { appAssetUrl } from "../runtimeUrls";

GlobalWorkerOptions.workerSrc = workerUrl;

// Native PDF frames are blocked by the editor sandbox. Render pages locally
// without changing the editor sandbox or the protected file response headers.
export async function previewPdf(content: HTMLElement, url: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`PDF request failed: HTTP ${response.status}`);
  }
  const data = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  const loading = getDocument({
    data,
    enableXfa: false,
    cMapUrl: appAssetUrl("assets/pdf/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: appAssetUrl("assets/pdf/standard_fonts/"),
    wasmUrl: appAssetUrl("assets/pdf/wasm/"),
  });
  let rendering: RenderTask | undefined;
  const release = () => {
    rendering?.cancel();
    void loading.destroy().catch((error: unknown) => console.error("Could not release the PDF preview.", error));
  };
  signal.addEventListener("abort", release, { once: true });
  try {
    const pdf = await loading.promise;
    signal.throwIfAborted();
    const controls = document.createElement("nav");
    controls.className = "workspace-files-pdf-controls";
    controls.setAttribute("aria-label", "PDF pages");
    const previous = document.createElement("button");
    previous.type = "button";
    previous.textContent = "Previous page";
    const next = document.createElement("button");
    next.type = "button";
    next.textContent = "Next page";
    const status = document.createElement("span");
    status.setAttribute("role", "status");
    const view = document.createElement("div");
    controls.append(previous, status, next);
    content.replaceChildren(controls, view);
    let currentPage = 1;
    const showPage = async (number: number) => {
      previous.disabled = true;
      next.disabled = true;
      status.textContent = `Loading page ${number}…`;
      const page = await pdf.getPage(number);
      signal.throwIfAborted();
      const size = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2, 1600 / Math.max(size.width, size.height)) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `PDF page ${number} of ${pdf.numPages}`);
      rendering = page.render({ canvas, viewport });
      await rendering.promise;
      signal.throwIfAborted();
      view.replaceChildren(canvas);
      currentPage = number;
      status.textContent = `Page ${number} of ${pdf.numPages}`;
      previous.disabled = number === 1;
      next.disabled = number === pdf.numPages;
    };
    const pageFailed = (error: unknown) => {
      if (signal.aborted) {
        return;
      }
      console.error("Could not render the PDF page.", error);
      content.textContent = "This PDF could not be previewed. Download it to open it in a PDF reader.";
      release();
    };
    previous.addEventListener("click", () => void showPage(currentPage - 1).catch(pageFailed));
    next.addEventListener("click", () => void showPage(currentPage + 1).catch(pageFailed));
    await showPage(1);
  } catch (error) {
    signal.removeEventListener("abort", release);
    release();
    throw error;
  }
}
