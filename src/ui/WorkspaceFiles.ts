import { documentationLink } from "./documentationLink";
import "./workspaceFiles.scss";
import { MAX_PROJECT_FILE_BYTES, uploadRejection, type UploadPolicy } from "../uploadPolicy";
import { applyUploadAccept, loadUploadPolicy } from "./uploadPolicy";
import { sessionHubUrl } from "../runtimeUrls";
import { urlForWorkspace } from "../workspaces";
import { MAX_FILE_PREVIEW_BYTES, type WorkspaceFileEntry, type WorkspaceFileListing } from "../workspaceFiles";
import { bindProjectDownload } from "./projectDownloads";

interface WorkspaceFilesOptions {
  workspaceId: string;
  launcherHost: HTMLElement;
  panelHost: HTMLElement;
  onOpen: () => void;
}

const folderIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5h7l2 3h9v12H3z"/></svg>';
const fileIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8M8 17h6"/></svg>';
const deleteIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/></svg>';

const fileSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 3);
  return `${(bytes / 1024 ** unit).toFixed(1)} ${["B", "KB", "MB", "GB"][unit]}`;
};

export class WorkspaceFiles {
  private readonly launcher: HTMLButtonElement;
  private path = "";
  private listing?: WorkspaceFileListing;
  private selected?: WorkspaceFileEntry;
  private refreshTimer?: number;
  private listingRequest?: AbortController;
  private previewRequest?: AbortController;
  private uploadRequest?: XMLHttpRequest;
  private busy = false;
  private disposed = false;

  constructor(private readonly options: WorkspaceFilesOptions) {
    this.launcher = document.createElement("button");
    this.launcher.id = "toggle-files-dock";
    this.launcher.className = "tool-rail-button";
    this.launcher.type = "button";
    this.launcher.title = "Project files";
    this.launcher.setAttribute("aria-controls", options.panelHost.id);
    this.launcher.setAttribute("aria-expanded", "false");
    this.launcher.innerHTML = `${fileIcon}<span>Files</span>`;
    options.launcherHost.append(this.launcher);
    options.panelHost.classList.add("workspace-files");
    options.panelHost.setAttribute("aria-label", "Project files");
    options.panelHost.innerHTML = `
      <header class="workspace-files-header">
        <div><h2>Files ${documentationLink("files-and-exports.html#files", "Project files and downloads")}</h2><p>Your project files and AI outputs</p></div>
        <div class="workspace-files-toolbar">
          <button id="files-upload" class="primary-button" type="button">↑ Upload files</button>
          <input id="files-input" type="file" multiple hidden />
          <button id="files-refresh" type="button" aria-label="Refresh files">↻</button>
        </div>
        <button id="files-close" type="button" aria-label="Close files">×</button>
        <div class="cg-help-links" aria-label="Prepare your files">
          ${documentationLink("capture.html", "Capture your data", true)}
          ${documentationLink("prepare-files.html#formats", "Supported formats", true)}
        </div>
      </header>
      <div class="workspace-files-body">
      <section class="workspace-files-browser" aria-label="Browse project files">
      <nav class="workspace-files-shortcuts" aria-label="Project folders">
        <button type="button" data-folder="root">All files</button>
        <button type="button" data-folder="uploads">Uploads</button>
        <button type="button" data-folder="outputs">Outputs</button>
      </nav>
      <nav id="files-breadcrumbs" class="workspace-files-breadcrumbs" aria-label="File location"></nav>
      <p id="files-error" class="workspace-files-error" role="alert" hidden></p>
      <p id="files-status" class="workspace-files-status" role="status" hidden></p>
      <input id="files-filter" class="workspace-files-filter" type="search" placeholder="Filter this folder…" aria-label="Filter files" />
      <div class="workspace-files-columns" aria-hidden="true"><span>Name</span><span>Size</span><span>Modified</span></div>
      <div id="files-list" class="workspace-files-list" aria-label="Files and folders"></div>
      <p class="workspace-files-footer">Drop files here to upload. Uploads are available to the agent.</p>
      </section>
      <div id="files-preview-empty" class="workspace-files-preview-empty">
        ${fileIcon}<h3>Select a file to preview</h3><p>Browse your project files and AI outputs.</p>
      </div>
      <section id="files-preview" class="workspace-files-preview" aria-label="File preview" hidden>
        <div class="workspace-files-preview-heading">
          <strong id="files-preview-name"></strong>
          <button id="files-preview-close" type="button" aria-label="Close file preview">×</button>
        </div>
        <div class="workspace-files-preview-actions">
          <a id="files-download">Download</a>
        </div>
        <div id="files-preview-content" class="workspace-files-preview-content"></div>
      </section>
      </div>
      <dialog id="files-delete-dialog" aria-labelledby="files-delete-title" aria-describedby="files-delete-warning">
        <h3 id="files-delete-title">Delete file?</h3>
        <p id="files-delete-warning"></p>
        <button id="files-delete-cancel" type="button" autofocus>Cancel</button>
        <button id="files-delete-confirm" type="button">Delete file</button>
      </dialog>
    `;
    this.element("#files-delete-cancel").addEventListener("click", () =>
      this.element<HTMLDialogElement>("#files-delete-dialog").close());
    bindProjectDownload(this.element<HTMLAnchorElement>("#files-download"));
    this.launcher.addEventListener("click", () => {
      if (options.panelHost.hidden) {
        this.open();
      } else {
        this.close();
      }
    });
    this.element("#files-close").addEventListener("click", () => this.close());
    this.element("#files-refresh").addEventListener("click", () => void this.loadDirectory(this.path));
    this.element("#files-upload").addEventListener("click", () => {
      void this.chooseFiles();
    });
    this.element<HTMLInputElement>("#files-input").addEventListener("change", (event) => {
      const input = event.target as HTMLInputElement;
      const files = [...input.files!];
      input.value = "";
      void this.upload(files);
    });
    this.element("#files-filter").addEventListener("input", () => this.renderList());
    this.element("#files-preview-close").addEventListener("click", () => this.closePreview());
    for (const button of options.panelHost.querySelectorAll<HTMLButtonElement>("[data-folder]")) {
      button.addEventListener("click", () => {
        if (!this.listing) {
          return;
        }
        const path = button.dataset.folder === "uploads" ? this.listing.uploadsPath :
          button.dataset.folder === "outputs" ? this.listing.outputsPath : "";
        void this.loadDirectory(path);
      });
    }
    options.panelHost.addEventListener("dragover", (event) => {
      if (event.dataTransfer?.types.includes("Files")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = this.busy ? "none" : "copy";
      }
    });
    options.panelHost.addEventListener("drop", (event) => {
      event.preventDefault();
      void this.upload([...event.dataTransfer!.files]);
    });
  }

  open(): void {
    this.options.onOpen();
    this.options.panelHost.hidden = false;
    this.launcher.setAttribute("aria-expanded", "true");
    void this.loadDirectory(this.path);
    window.clearInterval(this.refreshTimer);
    this.refreshTimer = window.setInterval(() => {
      if (!document.hidden && !this.listingRequest && !this.busy) {
        void this.loadDirectory(this.path, true);
      }
    }, 5000);
  }

  close(): void {
    const dialog = this.element<HTMLDialogElement>("#files-delete-dialog");
    if (dialog.open) dialog.close();
    this.options.panelHost.hidden = true;
    this.launcher.setAttribute("aria-expanded", "false");
    window.clearInterval(this.refreshTimer);
    this.listingRequest?.abort();
  }

  dispose(): void {
    this.disposed = true;
    this.close();
    this.previewRequest?.abort();
    this.uploadRequest?.abort();
    this.launcher.remove();
    this.options.panelHost.replaceChildren();
  }

  private async loadDirectory(path: string, background = false): Promise<void> {
    this.listingRequest?.abort();
    const request = new AbortController();
    this.listingRequest = request;
    if (path !== this.path) {
      this.closePreview();
      this.element<HTMLInputElement>("#files-filter").value = "";
    }
    this.path = path;
    if (!background) {
      this.element("#files-list").textContent = "Loading files…";
    }
    try {
      const response = await fetch(this.url("/workspace-files", path), { signal: request.signal });
      const body = await response.json() as WorkspaceFileListing & { ok: boolean; error?: string };
      if (!response.ok || !body.ok) {
        throw new Error(body.error ?? "Could not list workspace files.");
      }
      if (request.signal.aborted || this.disposed) {
        return;
      }
      this.listing = body;
      this.message("#files-error", "");
      this.renderBreadcrumbs();
      if (this.selected && !body.entries.some((entry) => entry.path === this.selected!.path)) {
        this.closePreview();
      }
      this.renderList();
    } catch (error) {
      if (!request.signal.aborted) {
        console.error("Could not browse workspace files.", error);
        this.message("#files-error", (error as Error).message);
        if (!background) {
          this.element("#files-list").textContent = "Use Refresh to try again, or choose another folder.";
        }
      }
    } finally {
      if (this.listingRequest === request) {
        this.listingRequest = undefined;
      }
    }
  }

  private renderBreadcrumbs(): void {
    const breadcrumbs = this.element("#files-breadcrumbs");
    breadcrumbs.replaceChildren();
    const parts = this.path.split("/").filter(Boolean);
    ["All files", ...parts].forEach((name, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.title = name;
      button.disabled = index === parts.length;
      button.addEventListener("click", () => void this.loadDirectory(parts.slice(0, index).join("/")));
      breadcrumbs.append(button);
      if (index < parts.length) {
        breadcrumbs.append(" / ");
      }
    });
    for (const button of this.options.panelHost.querySelectorAll<HTMLButtonElement>("[data-folder]")) {
      const folderPath = button.dataset.folder === "uploads" ? this.listing!.uploadsPath :
        button.dataset.folder === "outputs" ? this.listing!.outputsPath : "";
      button.setAttribute("aria-current", String(this.path === folderPath));
    }
  }

  private renderList(): void {
    if (!this.listing) {
      return;
    }
    const container = this.element("#files-list");
    const filter = this.element<HTMLInputElement>("#files-filter").value.toLowerCase();
    const entries = this.listing.entries.filter((entry) => entry.name.toLowerCase().includes(filter));
    // Keep focus and scroll position when a background refresh finds no changes.
    const signature = JSON.stringify([entries, this.selected?.path, filter, this.busy]);
    if (container.dataset.signature === signature && container.childElementCount > 0) {
      return;
    }
    container.dataset.signature = signature;
    container.replaceChildren();
    if (entries.length === 0) {
      const empty = document.createElement("p");
      empty.className = "workspace-files-empty";
      empty.textContent = filter ? "No files match this filter." : "This folder is empty. Upload files or ask the agent to create an output.";
      container.append(empty);
    }
    for (const entry of entries) {
      const row = document.createElement("div");
      row.className = "workspace-files-row";
      row.classList.toggle("is-selected", this.selected?.path === entry.path);
      const open = document.createElement("button");
      open.type = "button";
      open.className = "workspace-files-entry";
      open.innerHTML = `<span class="workspace-files-name">${entry.kind === "directory" ? folderIcon : fileIcon}<span><strong></strong><small></small></span></span><span class="workspace-files-size"></span><time class="workspace-files-modified"></time>`;
      open.querySelector("strong")!.textContent = entry.name;
      const date = new Date(entry.modifiedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
      const detail = open.querySelector("small")!;
      detail.textContent = entry.kind === "directory" ? "Folder" : entry.kind === "symlink" ? "Symbolic link · unavailable" :
        entry.canDelete ? "" : "Read-only";
      detail.hidden = !detail.textContent;
      open.querySelector(".workspace-files-size")!.textContent = entry.kind === "file" ? fileSize(entry.byteLength) : "—";
      const modified = open.querySelector("time")!;
      modified.dateTime = entry.modifiedAt;
      modified.textContent = date;
      open.title = entry.path;
      open.disabled = entry.kind === "symlink";
      open.addEventListener("click", () => {
        if (entry.kind === "directory") {
          void this.loadDirectory(entry.path);
        } else {
          void this.preview(entry);
        }
      });
      row.append(open);
      if (entry.canDelete) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "workspace-files-delete";
        remove.setAttribute("aria-label", `Delete ${entry.name}`);
        remove.title = `Delete ${entry.name}`;
        remove.innerHTML = deleteIcon;
        remove.disabled = this.busy;
        remove.addEventListener("click", () => this.confirmRemoval(entry));
        row.append(remove);
      }
      container.append(row);
    }
  }

  private async preview(entry: WorkspaceFileEntry): Promise<void> {
    this.previewRequest?.abort();
    const request = new AbortController();
    this.previewRequest = request;
    this.selected = entry;
    this.renderList();
    this.element("#files-preview").hidden = false;
    this.element("#files-preview-empty").hidden = true;
    this.element("#files-preview-name").textContent = entry.name;
    const url = this.url("/workspace-files/content", entry.path);
    this.element<HTMLAnchorElement>("#files-download").href = `${url}&download=1`;
    const content = this.element("#files-preview-content");
    content.replaceChildren();
    const extension = entry.name.split(".").at(-1)!.toLowerCase();
    if (["png", "jpg", "jpeg", "webp", "gif", "avif", "svg"].includes(extension)) {
      const image = document.createElement("img");
      image.alt = entry.name;
      image.src = url;
      image.addEventListener("error", () => {
        if (this.selected?.path === entry.path) {
          content.textContent = "This image could not be loaded. Try refreshing the folder.";
        }
      });
      content.append(image);
    } else if (extension === "pdf") {
      content.textContent = "Loading PDF preview…";
      try {
        const { previewPdf } = await import("./pdfPreview");
        request.signal.throwIfAborted();
        await previewPdf(content, url, request.signal);
      } catch (error) {
        if (!request.signal.aborted) {
          console.error("Could not preview the PDF.", error);
          content.textContent = "This PDF could not be previewed. Download it to open it in a PDF reader.";
        }
      }
    } else if (["txt", "md", "json", "csv", "tsv", "log", "jsonl", "yaml", "yml", "xml", "html", "css", "scss", "js", "ts", "py", "sh", "ini", "toml", "obj", "mtl", "step", "stp"].includes(extension)) {
      if (entry.byteLength > MAX_FILE_PREVIEW_BYTES) {
        content.textContent = "This file is too large to preview. Download it to read the full file.";
        return;
      }
      content.textContent = "Loading preview…";
      try {
        const response = await fetch(`${url}&preview=text`, { signal: request.signal });
        if (!response.ok) {
          const body = await response.json() as { error: string };
          throw new Error(body.error);
        }
        const text = await response.text();
        if (request.signal.aborted) {
          return;
        }
        const pre = document.createElement("pre");
        pre.textContent = text || "(Empty file)";
        content.replaceChildren(pre);
      } catch (error) {
        if (!request.signal.aborted) {
          console.error("Could not preview workspace file.", error);
          content.textContent = (error as Error).message;
        }
      }
    } else {
      content.textContent = "Preview is not available for this format. Download the file to open it.";
    }
  }

  private closePreview(): void {
    this.previewRequest?.abort();
    this.selected = undefined;
    this.element("#files-preview").hidden = true;
    this.element("#files-preview-empty").hidden = false;
    this.element("#files-preview-content").replaceChildren();
    this.renderList();
  }

  private confirmRemoval(entry: WorkspaceFileEntry): void {
    const dialog = this.element<HTMLDialogElement>("#files-delete-dialog");
    this.element("#files-delete-warning").textContent = `Delete “${entry.name}” from this project? This cannot be undone.`;
    this.element("#files-delete-confirm").onclick = () => {
      dialog.close();
      void this.remove(entry);
    };
    dialog.showModal();
  }

  private async remove(entry: WorkspaceFileEntry): Promise<void> {
    if (this.busy) {
      return;
    }
    this.setBusy(true);
    try {
      const response = await fetch(this.url("/workspace-files", entry.path), { method: "DELETE" });
      const body = await response.json() as { ok: boolean; error?: string };
      if (!response.ok || !body.ok) {
        throw new Error(body.error ?? "Could not delete the file.");
      }
      if (this.disposed) {
        return;
      }
      this.message("#files-status", `Deleted ${entry.name}.`);
      await this.loadDirectory(this.path);
    } catch (error) {
      console.error("Could not delete workspace file.", error);
      if (!this.disposed) {
        this.message("#files-status", (error as Error).message, true);
      }
    } finally {
      if (!this.disposed) {
        this.setBusy(false);
      }
    }
  }

  private async chooseFiles(): Promise<void> {
    try {
      const policy = await loadUploadPolicy(this.url("/upload-policy"));
      const input = this.element<HTMLInputElement>("#files-input");
      applyUploadAccept(input, policy.fileExtensions);
      input.click();
    } catch (error) {
      this.message("#files-error", (error as Error).message, true);
    }
  }

  private async upload(files: File[]): Promise<void> {
    if (this.busy || files.length === 0) {
      return;
    }
    this.setBusy(true);
    let policy: UploadPolicy;
    try {
      policy = await loadUploadPolicy(this.url("/upload-policy"));
    } catch (error) {
      this.message("#files-error", (error as Error).message, true);
      this.setBusy(false);
      return;
    }
    this.message("#files-error", "");
    const failures: string[] = [];
    let uploaded = 0;
    for (const file of files) {
      if (this.disposed) {
        return;
      }
      try {
        const rejection = uploadRejection(policy, file.name);
        if (rejection) {
          throw new Error(rejection);
        }
        if (file.size > MAX_PROJECT_FILE_BYTES) {
          throw new Error("Project files cannot exceed 8 GiB each.");
        }
        this.message("#files-status", `Uploading ${file.name}…`);
        await this.uploadFile(file);
        uploaded += 1;
      } catch (error) {
        console.error(`Could not upload ${file.name}.`, error);
        failures.push(`${file.name}: ${(error as Error).message}`);
      }
    }
    if (this.disposed) {
      return;
    }
    this.setBusy(false);
    this.message("#files-status", `Uploaded ${uploaded} of ${files.length} files to Uploads.${failures.length ? ` ${failures.join(" ")}` : ""}`, failures.length > 0);
    await this.loadDirectory(this.listing?.uploadsPath ?? "project/files");
  }

  private uploadFile(file: File): Promise<void> {
    return new Promise((resolveUpload, rejectUpload) => {
      const request = new XMLHttpRequest();
      this.uploadRequest = request;
      request.open("POST", this.url("/project-files"));
      request.responseType = "json";
      request.setRequestHeader("X-CADground-Filename", encodeURIComponent(file.name));
      request.upload.addEventListener("progress", (event) => {
        const percent = event.lengthComputable ? ` ${Math.round(event.loaded / event.total * 100)}%` : "";
        this.message("#files-status", `Uploading ${file.name}${percent}…`);
      });
      request.addEventListener("load", () => {
        if (request.status < 200 || request.status >= 300 || !request.response?.ok) {
          rejectUpload(new Error(request.response?.error ?? `Upload failed (${request.status}).`));
          return;
        }
        resolveUpload();
      });
      request.addEventListener("error", () => rejectUpload(new Error("The upload connection failed.")));
      request.addEventListener("abort", () => rejectUpload(new Error("The upload was cancelled.")));
      request.send(file);
    });
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.element<HTMLButtonElement>("#files-upload").disabled = busy;
    this.element<HTMLInputElement>("#files-input").disabled = busy;
    this.renderList();
  }

  private message(selector: string, text: string, error = false): void {
    const element = this.element(selector);
    element.textContent = text;
    element.hidden = !text;
    element.classList.toggle("is-error", error);
  }

  private url(endpoint: string, path?: string): string {
    const url = new URL(urlForWorkspace(sessionHubUrl(endpoint), this.options.workspaceId));
    if (path !== undefined) {
      url.searchParams.set("path", path);
    }
    return url.toString();
  }

  private element<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.options.panelHost.querySelector<T>(selector);
    if (!element) {
      throw new Error(`Workspace files element missing: ${selector}`);
    }
    return element;
  }
}
