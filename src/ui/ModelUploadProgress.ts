import "./model-upload-progress.scss";
import type { PointCloudUploadProgress } from "./CadgroundApp";

const bytesLabel = (bytes: number): string => {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

export class ModelUploadProgress {
  private readonly panel = document.createElement("section");
  private readonly title: HTMLElement;
  private readonly filename: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly bar: HTMLProgressElement;
  private readonly dismiss: HTMLButtonElement;

  constructor(host: HTMLElement) {
    this.panel.className = "model-upload-progress";
    this.panel.hidden = true;
    this.panel.setAttribute("aria-label", "Model upload progress");
    this.panel.innerHTML = `
      <div class="model-upload-progress-heading">
        <strong role="status" aria-live="polite" aria-atomic="true"></strong>
        <button type="button" class="quiet-button" hidden>Dismiss</button>
      </div>
      <p class="model-upload-progress-filename"></p>
      <ol aria-label="Import steps"><li>Upload</li><li>Prepare</li><li>Open</li></ol>
      <progress max="100" aria-label="Uploading model file"></progress>
      <p class="model-upload-progress-detail"></p>
    `;
    this.title = this.panel.querySelector("strong")!;
    this.filename = this.panel.querySelector(".model-upload-progress-filename")!;
    this.detail = this.panel.querySelector(".model-upload-progress-detail")!;
    this.bar = this.panel.querySelector("progress")!;
    this.dismiss = this.panel.querySelector("button")!;
    this.dismiss.addEventListener("click", () => { this.panel.hidden = true; });
    host.append(this.panel);
  }

  start(file: File): void {
    this.filename.textContent = file.name;
    this.filename.title = file.name;
    this.detail.removeAttribute("role");
    this.dismiss.hidden = true;
    this.bar.hidden = false;
    this.panel.hidden = false;
    this.update({ phase: "uploading", message: "Uploading", percent: 0, loadedBytes: 0, totalBytes: file.size });
  }

  update(progress: PointCloudUploadProgress): void {
    this.panel.dataset.phase = progress.phase;
    const step = { uploading: 0, processing: 1, loading: 2 }[progress.phase];
    this.panel.querySelectorAll("li").forEach((item, index) => {
      item.classList.toggle("is-complete", index < step);
      if (index === step) {
        item.setAttribute("aria-current", "step");
      } else {
        item.removeAttribute("aria-current");
      }
    });
    const title = {
      uploading: "Uploading model · Step 1 of 3",
      processing: "Preparing model · Step 2 of 3",
      loading: "Opening scene · Step 3 of 3",
    }[progress.phase];
    // Announce phase changes without repeating the same title on every byte event.
    if (this.title.textContent !== title) {
      this.title.textContent = title;
    }
    this.bar.setAttribute("aria-label", title);
    if (progress.phase === "uploading" && progress.percent !== undefined) {
      this.bar.value = progress.percent;
      const size = progress.loadedBytes !== undefined && progress.totalBytes !== undefined
        ? ` · ${bytesLabel(progress.loadedBytes)} / ${bytesLabel(progress.totalBytes)}`
        : "";
      this.detail.textContent = `${progress.percent}%${size} · Keep this tab open.`;
    } else {
      this.bar.removeAttribute("value");
      this.detail.textContent = {
        processing: "File uploaded. Preparing it for display can take a few minutes for large models. Keep this tab open.",
        loading: "Preparing the first view of your model. Keep this tab open.",
        uploading: "Sending your file. Keep this tab open.",
      }[progress.phase];
    }
  }

  complete(): void {
    this.panel.dataset.phase = "complete";
    this.title.textContent = "Model ready";
    this.detail.textContent = "Your model is open. The original file is saved in this project.";
    this.bar.value = 100;
    this.bar.setAttribute("aria-label", "Model ready");
    this.panel.querySelectorAll("li").forEach((item) => {
      item.classList.add("is-complete");
      item.removeAttribute("aria-current");
    });
    this.dismiss.hidden = false;
  }

  fail(message: string): void {
    this.panel.dataset.phase = "error";
    this.title.textContent = "Could not open model";
    this.detail.setAttribute("role", "alert");
    this.detail.textContent = message;
    this.bar.hidden = true;
    this.dismiss.hidden = false;
  }
}
