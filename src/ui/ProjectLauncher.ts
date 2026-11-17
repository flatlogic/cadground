import { documentationLink } from "./documentationLink";
import brandMark from "../design-system/assets/cadground-mark.svg";
import "./project-launcher.scss";
import { FREE_SCENE_EXTENSIONS, MODEL_IMPORT_EXTENSIONS, MAX_PROJECT_FILE_BYTES, projectSceneExtensions, uploadRejection, type UploadPolicy } from "../uploadPolicy";
import { applyUploadAccept, loadUploadPolicy } from "./uploadPolicy";
import { ADDITIONAL_DEMO_SCENES, DEMO_SCENES, demoSceneById, type DemoSceneDefinition } from "../demoScenes";
import { appAssetUrl, sessionHubUrl } from "../runtimeUrls";
import {
  browserUrlForWorkspace,
  hasWorkspaceInUrl,
  workspaceIdFromUrl,
  urlForWorkspace,
} from "../workspaces";

interface WorkspaceResponse {
  ok: boolean;
  workspace?: {
    id: string;
  };
  error?: string;
}

interface ProjectSceneResponse {
  ok: boolean;
  id?: string;
  previewAvailable?: boolean;
  scene?: string;
  error?: string;
}

const extensionOf = (filename: string): string => {
  const dot = filename.lastIndexOf(".");
  return dot < 0 ? "" : filename.slice(dot).toLowerCase();
};

const fileSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
};

export class ProjectLauncher {
  private readonly root: HTMLElement;
  private readonly embedded: boolean;
  private selectedDemoId = DEMO_SCENES[0]!.id;
  private busy = false;
  private uploadPolicy?: UploadPolicy;
  private workspaceId: string | undefined;
  private selectedFiles: File[] = [];
  private readonly uploadedFiles = new Set<File>();

  constructor(
    root: HTMLElement,
    options: { embedded?: boolean } = {},
  ) {
    this.root = root;
    this.embedded = options.embedded === true;
    this.workspaceId = hasWorkspaceInUrl(window.location.href)
      ? workspaceIdFromUrl(window.location.href)
      : undefined;
    this.root.innerHTML = this.template();
    document.title = "Start · CADground";
    this.bind();
    void this.refreshUploadPolicy().catch((error: unknown) => this.setStatus(this.errorMessage(error), true));
    if (import.meta.env.CADGROUND_LOCAL_MODE === "1" && !this.workspaceId) {
      void this.loadProjects().catch((error: unknown) => {
        this.element("#local-projects-status").textContent = `Could not load projects: ${this.errorMessage(error)}`;
      });
    }
  }

  private async loadProjects(): Promise<void> {
    const response = await fetch(sessionHubUrl("/workspaces"));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json() as { workspaces: { id: string; name: string }[] };
    const projects = result.workspaces.filter((project) => project.id !== "default");
    const list = this.element("#local-projects-list");
    for (const project of projects) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = browserUrlForWorkspace(window.location.href, project.id);
      link.textContent = project.name;
      item.append(link);
      list.append(item);
    }
    this.element("#local-projects-status").textContent = projects.length ? "Saved on this computer." : "No saved projects yet. Create one below.";
  }

  private template(): string {
    return `
      <main class="project-launcher${this.embedded ? " is-embedded" : ""}">
        <header class="project-launcher-header"><div class="project-launcher-brand"><img src="${brandMark}" alt="" width="36" height="36" /><strong>CADground</strong></div></header>
        <section class="project-launcher-card" aria-labelledby="project-launcher-title">
          ${import.meta.env.CADGROUND_LOCAL_MODE === "1" && !this.workspaceId ? `
            <section class="project-launcher-local" aria-labelledby="local-projects-title">
              <h2 id="local-projects-title">Your projects</h2>
              <p id="local-projects-status" role="status">Loading saved projects…</p>
              <ul id="local-projects-list"></ul>
            </section>
          ` : ""}
          <div class="project-launcher-introduction">
            <h1 id="project-launcher-title">Start your project</h1>
            <p class="project-launcher-intro">Upload your files, or explore one of the demo scenes below.</p>
          </div>
          <form id="project-launcher-form" class="project-launcher-form">
            ${this.workspaceId ? "" : `
              <label class="project-launcher-field project-launcher-name">
                <span>Project name</span>
                <input id="project-launcher-name" name="name" type="text" maxlength="80" autocomplete="off" placeholder="For example, Building survey" />
              </label>
            `}
            <section id="project-launcher-drop" class="project-launcher-drop" aria-labelledby="project-launcher-drop-title">
              <span class="project-launcher-drop-icon" aria-hidden="true">${this.icon("M12 16V3m-5 5 5-5 5 5M4 15v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5")}</span>
              <div class="project-launcher-drop-copy">
                <h2 id="project-launcher-drop-title">Drop your files here</h2>
                <p>Start with a point cloud or a 3D model. For Revit, upload an IFC export.</p>
                <p id="project-launcher-formats" class="project-launcher-formats">Checking supported formats…</p>
              </div>
              <div class="project-launcher-drop-action">
                <button id="project-launcher-choose-files" class="project-launcher-create" type="button">
                  ${this.icon("M4 4h7l2 3h7v13H4zM12 11v6m-3-3h6")} Choose files
                </button>
                <span>Choose multiple files at once</span>
              </div>
              <input id="project-launcher-files" class="project-launcher-visually-hidden" type="file" multiple tabindex="-1" aria-label="Choose project files" />
            </section>
            <div class="cg-help-links" aria-label="Prepare your files">
              ${documentationLink("capture.html", "Capture your data", true)}
              ${documentationLink("prepare-files.html#formats", "Supported formats", true)}
              ${documentationLink("upload.html#new-project", "Upload guide", true)}
            </div>
            <div id="project-launcher-selection" class="project-launcher-selection" hidden>
              <div class="project-launcher-field">
                <label for="project-launcher-primary">Scene to open</label>
                <select id="project-launcher-primary"></select>
              </div>
              <label id="project-launcher-model-mode" class="project-launcher-field" hidden>
                <span>Open as</span>
                <select id="project-launcher-mode">
                  <option value="auto">Automatic</option>
                  <option value="model">3D model (movable)</option>
                  <option value="scan">Scan</option>
                </select>
              </label>
              <ul id="project-launcher-file-list" class="project-launcher-file-list"></ul>
              <button id="project-launcher-create" class="project-launcher-create" type="submit">Start with these files</button>
            </div>
            <p id="project-launcher-status" class="project-launcher-status" role="status" aria-live="polite"></p>
          </form>
          <div class="project-launcher-divider"><span></span><p>Or choose a demo scene</p><span></span></div>
          <section id="project-launcher-demos" aria-labelledby="project-launcher-gallery-title">
            <div class="project-launcher-gallery-heading">
              <h2 id="project-launcher-gallery-title">Explore with a ready-made scene</h2>
              <span>${DEMO_SCENES.length} examples</span>
            </div>
            <div class="project-launcher-demo-grid">
              ${this.demoCards(DEMO_SCENES)}
            </div>
            ${ADDITIONAL_DEMO_SCENES.length ? `<details class="project-launcher-more-demos">
              <summary>More examples · ${ADDITIONAL_DEMO_SCENES.length} scenes</summary>
              <div class="project-launcher-demo-grid">
                ${this.demoCards(ADDITIONAL_DEMO_SCENES)}
              </div>
            </details>` : ""}
            <p class="project-launcher-note">${this.icon("m12 3 8 4v6c0 4-8 8-8 8s-8-4-8-8V7l8-4Zm-4 9 3 3 5-5")} A demo is copied into your project. Your changes stay yours.</p>
            <details class="project-launcher-credits">
              <summary>Scene sources and licenses</summary>
              <ul>${[...DEMO_SCENES, ...ADDITIONAL_DEMO_SCENES].filter((scene) => scene.licenseNoticeUrl).map((scene) => `
                <li><a href="${appAssetUrl(scene.licenseNoticeUrl!)}" target="_blank" rel="noopener noreferrer">${scene.title}</a> — ${scene.credit}</li>
              `).join("")}</ul>
            </details>
            <div id="project-launcher-demo-confirm" class="project-launcher-demo-footer" hidden>
              <button id="project-launcher-open-demo" class="project-launcher-create" type="button">Continue with this scene ${this.icon("M5 12h14m-5-5 5 5-5 5")}</button>
              <p id="project-launcher-demo-status" class="project-launcher-status" role="status" aria-live="polite"></p>
            </div>
          </section>
          <a id="project-launcher-recovery" class="project-launcher-recovery" hidden>Open the saved project</a>
        </section>
      </main>
    `;
  }

  private demoCards(scenes: readonly DemoSceneDefinition[]): string {
    return scenes.map((scene) => `
                <div class="project-launcher-demo-card">
                <button class="project-launcher-demo-select" type="button" data-demo-scene="${scene.id}" aria-pressed="false">
                  <span class="project-launcher-demo-preview">
                    <img src="${appAssetUrl(scene.previewUrl)}" alt="Preview of ${scene.title}" width="640" height="360" />
                    <span class="project-launcher-demo-tag">${scene.category}</span>
                    <span class="project-launcher-demo-check" aria-hidden="true">${this.icon("m5 12 4 4 10-10")}</span>
                  </span>
                  <span class="project-launcher-demo-copy">
                    <strong>${scene.title}${this.icon("M5 12h14m-5-5 5 5-5 5")}</strong>
                    <small>${scene.format}</small>
                  </span>
                </button>
                </div>
              `).join("");
  }

  private icon(path: string): string {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}" /></svg>`;
  }

  private bind(): void {
    this.element<HTMLButtonElement>("#project-launcher-choose-files").addEventListener("click", () => {
      void this.refreshUploadPolicy().then(() => {
        this.element<HTMLInputElement>("#project-launcher-files").click();
      }).catch((error: unknown) => this.setStatus(this.errorMessage(error), true));
    });
    const drop = this.element("#project-launcher-drop");
    for (const eventName of ["dragenter", "dragover"]) {
      drop.addEventListener(eventName, (event) => {
        event.preventDefault();
        if (!this.busy) {
          drop.classList.add("is-dragging");
        }
      });
    }
    drop.addEventListener("dragleave", (event) => {
      if (!drop.contains((event as DragEvent).relatedTarget as Node | null)) {
        drop.classList.remove("is-dragging");
      }
    });
    drop.addEventListener("drop", (event) => {
      event.preventDefault();
      drop.classList.remove("is-dragging");
      if (this.busy) {
        return;
      }
      this.selectedFiles = [...((event as DragEvent).dataTransfer?.files ?? [])];
      this.renderFiles();
    });
    for (const card of this.root.querySelectorAll<HTMLButtonElement>("[data-demo-scene]")) {
      card.addEventListener("click", () => {
        if (this.busy) {
          return;
        }
        const sceneId = card.dataset.demoScene;
        if (!sceneId) {
          throw new Error("A demo-scene card has no scene ID.");
        }
        this.selectDemo(sceneId);
      });
    }
    this.element<HTMLButtonElement>("#project-launcher-open-demo").addEventListener("click", () => {
      void this.openDemo();
    });
    this.element<HTMLInputElement>("#project-launcher-files").addEventListener("change", () => {
      this.selectedFiles = [...(this.element<HTMLInputElement>("#project-launcher-files").files ?? [])];
      this.renderFiles();
    });
    this.element<HTMLSelectElement>("#project-launcher-primary").addEventListener("change", () => this.renderFileList());
    this.element<HTMLFormElement>("#project-launcher-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void this.createProject();
    });
  }

  showUploadForm(): void {
    if (this.busy) {
      return;
    }
    this.element("#project-launcher-drop").scrollIntoView({ block: "nearest" });
    this.element<HTMLButtonElement>("#project-launcher-choose-files").focus();
  }

  showDemoSelector(): void {
    if (this.busy) {
      return;
    }
    this.element("#project-launcher-demos").scrollIntoView({ block: "nearest" });
    this.element<HTMLButtonElement>(`[data-demo-scene="${this.selectedDemoId}"]`).focus();
  }

  showStart(): void {
    this.showUploadForm();
  }

  private selectDemo(sceneId: string): void {
    const scene = demoSceneById(sceneId);
    if (!scene) {
      throw new Error(`Unknown demo scene: ${sceneId}`);
    }
    this.selectedDemoId = scene.id;
    for (const card of this.root.querySelectorAll<HTMLButtonElement>(
      "[data-demo-scene]",
    )) {
      const selected = card.dataset.demoScene === scene.id;
      card.parentElement!.classList.toggle("is-selected", selected);
      card.setAttribute("aria-pressed", String(selected));
      if (selected) {
        card.parentElement!.append(this.element("#project-launcher-demo-confirm"));
      }
    }
    const confirmation = this.element("#project-launcher-demo-confirm");
    confirmation.hidden = false;
    this.element("#project-launcher-open-demo").setAttribute("aria-label", `Continue with this scene: ${scene.title}`);
    this.setDemoStatus("");
    confirmation.scrollIntoView({ block: "nearest" });
  }

  private files(): File[] {
    return this.selectedFiles;
  }

  private async refreshUploadPolicy(): Promise<UploadPolicy> {
    const policy = await loadUploadPolicy(urlForWorkspace(sessionHubUrl("/upload-policy"), this.workspaceId ?? "default"));
    this.uploadPolicy = policy;
    applyUploadAccept(this.element<HTMLInputElement>("#project-launcher-files"), policy.fileExtensions);
    this.element("#project-launcher-formats").textContent = projectSceneExtensions(policy).map(extension => extension.slice(1).toUpperCase()).join(" · ") +
      (policy.tier === "free" ? " · LAS/LAZ and conversion require Pro" : policy.remoteConversion ? " · Server conversion available" : "");
    if (!this.busy) {
      this.renderFiles();
    }
    return policy;
  }

  private renderFiles(): void {
    const files = this.files();
    const selection = this.element("#project-launcher-selection");
    const select = this.element<HTMLSelectElement>("#project-launcher-primary");
    const previousPrimary = select.value;
    const sceneExtensions: readonly string[] = this.uploadPolicy ? projectSceneExtensions(this.uploadPolicy) : [...FREE_SCENE_EXTENSIONS, ...MODEL_IMPORT_EXTENSIONS];
    const sceneFiles = files.filter((file) =>
      sceneExtensions.includes(extensionOf(file.name)),
    );
    select.replaceChildren(
      ...sceneFiles.map((file) => new Option(file.name, file.name)),
    );
    const glb = sceneFiles.find((file) => extensionOf(file.name) === ".glb");
    if (sceneFiles.some(file => file.name === previousPrimary)) {
      select.value = previousPrimary;
    } else if (glb) {
      select.value = glb.name;
    }
    selection.hidden = files.length === 0;
    const rejected = this.uploadPolicy && files.map(file => uploadRejection(this.uploadPolicy!, file.name)).find(Boolean);
    this.setStatus(rejected ?? (files.length > 0 && sceneFiles.length === 0
      ? "Include a 3D scene or point cloud to start. PDFs and images can accompany it."
      : ""), Boolean(rejected) || (files.length > 0 && sceneFiles.length === 0));
    this.element<HTMLButtonElement>("#project-launcher-create").disabled = this.busy || sceneFiles.length === 0 || Boolean(rejected);
    this.renderFileList();
  }

  private renderFileList(): void {
    const primary = this.element<HTMLSelectElement>(
      "#project-launcher-primary",
    ).value;
    const mode = this.element<HTMLSelectElement>("#project-launcher-mode");
    this.element("#project-launcher-model-mode").hidden = ![".glb", ".ply"].includes(extensionOf(primary));
    if (mode.dataset.filename !== primary) {
      mode.value = "auto";
      mode.dataset.filename = primary;
    }
    const list = this.element<HTMLUListElement>("#project-launcher-file-list");
    list.replaceChildren(
      ...this.files().map((file) => {
        const item = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = file.name;
        const details = document.createElement("small");
        details.textContent = `${fileSize(file.size)}${file.name === primary ? " · scene" : ""}${this.uploadedFiles.has(file) ? " · saved" : ""}`;
        item.append(name, details);
        return item;
      }),
    );
  }

  async openDemo(): Promise<void> {
    if (this.busy) {
      return;
    }
    const scene = demoSceneById(this.selectedDemoId);
    if (!scene) {
      throw new Error(`Unknown demo scene: ${this.selectedDemoId}`);
    }
    this.setBusy(true);
    this.setDemoStatus(`Copying ${scene.title} into your project…`);
    try {
      const name = !this.workspaceId ? this.element<HTMLInputElement>("#project-launcher-name").value.trim() : "";
      const workspaceId = await this.projectWorkspace(name || `${scene.title} demo`);
      const response = await fetch(urlForWorkspace(sessionHubUrl("/project-setup"), workspaceId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ demoId: scene.id }),
      });
      const body = await response.json() as { ok: boolean; scene?: string; error?: string };
      if (!response.ok || !body.ok || !body.scene) {
        throw new Error(body.error ?? "Could not copy the demo into your project.");
      }
      this.openScene(workspaceId, body.scene);
    } catch (error) {
      this.setDemoStatus(this.errorMessage(error), true);
      if (this.workspaceId) {
        this.showRecoveryLink(this.workspaceId);
      }
      this.setBusy(false);
    }
  }

  private async createProject(): Promise<void> {
    if (this.busy) {
      return;
    }
    const name = this.workspaceId
      ? ""
      : this.element<HTMLInputElement>("#project-launcher-name").value.trim();
    const files = this.files();
    const primaryName = this.element<HTMLSelectElement>(
      "#project-launcher-primary",
    ).value;
    const duplicateNames = files.filter(
      (file, index) => files.findIndex((candidate) => candidate.name === file.name) !== index,
    );
    if (!this.workspaceId && !name) {
      this.setStatus("Enter a project name.", true);
      return;
    }
    if (files.length === 0) {
      this.setStatus("Choose at least one file.", true);
      return;
    }
    if (duplicateNames.length > 0) {
      this.setStatus(
        `Choose files with unique names. ${duplicateNames[0]!.name} appears more than once.`,
        true,
      );
      return;
    }
    const emptyFile = files.find((file) => file.size === 0);
    if (emptyFile) {
      this.setStatus(`${emptyFile.name} is empty.`, true);
      return;
    }
    const tooLarge = files.find((file) => file.size > MAX_PROJECT_FILE_BYTES);
    if (tooLarge) {
      this.setStatus(`${tooLarge.name} exceeds the 8 GiB per-file limit.`, true);
      return;
    }
    if (!primaryName) {
      this.setStatus(
        "Include a scene file supported by your plan. LAS/LAZ and server conversion require Pro.",
        true,
      );
      return;
    }

    this.setBusy(true);
    let workspaceId: string | undefined;
    try {
      const policy = await this.refreshUploadPolicy();
      for (const file of files) {
        const rejection = uploadRejection(policy, file.name);
        if (rejection) throw new Error(rejection);
      }
      if (!projectSceneExtensions(policy).includes(extensionOf(primaryName))) {
        throw new Error("This file cannot start a scene.");
      }
      this.setStatus("Preparing your project…");
      workspaceId = await this.projectWorkspace(name);
      this.showRecoveryLink(workspaceId);
      const totalBytes = files.reduce((total, file) => total + file.size, 0);
      let completedBytes = 0;
      for (const [index, file] of files.entries()) {
        if (this.uploadedFiles.has(file)) {
          completedBytes += file.size;
          continue;
        }
        await this.uploadProjectFile(
          workspaceId,
          file,
          (loadedBytes) => {
            const uploaded = completedBytes + loadedBytes;
            const percent = totalBytes > 0
              ? Math.round((uploaded / totalBytes) * 100)
              : 100;
            this.setStatus(
              `Uploading ${index + 1} of ${files.length}: ${file.name} · ${percent}%`,
            );
          },
        );
        this.uploadedFiles.add(file);
        this.renderFileList();
        completedBytes += file.size;
      }
      this.setStatus(`Preparing ${primaryName} for display…`);
      const scene = await this.activateScene(workspaceId, primaryName);
      if (scene.scene) {
        this.openScene(workspaceId, scene.scene);
        return;
      }
      if (!scene.id || !scene.previewAvailable) {
        throw new Error(
          "All files were saved, but CADground could not create a displayable scene preview.",
        );
      }
      this.openScene(workspaceId, `upload:${scene.id}`);
    } catch (error) {
      const prefix = this.uploadedFiles.size > 0 ? "Uploaded files remain saved in your project. " : "";
      this.setStatus(`${prefix}${this.errorMessage(error)}`, true);
      this.setBusy(false);
    }
  }

  private openScene(workspaceId: string, scene: string): void {
    const url = new URL(browserUrlForWorkspace(window.location.href, workspaceId));
    url.searchParams.set("scene", scene);
    window.location.assign(url.toString());
  }

  private async projectWorkspace(name: string): Promise<string> {
    if (!this.workspaceId) {
      this.workspaceId = await this.createWorkspace(name);
    }
    return this.workspaceId;
  }

  private async createWorkspace(name: string): Promise<string> {
    const response = await fetch(sessionHubUrl("/workspaces"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const body = (await response.json()) as WorkspaceResponse;
    if (!response.ok || !body.ok || !body.workspace) {
      throw new Error(body.error ?? "Could not create the project workspace.");
    }
    return body.workspace.id;
  }

  private uploadProjectFile(
    workspaceId: string,
    file: File,
    onProgress: (loadedBytes: number) => void,
  ): Promise<void> {
    return new Promise((resolveUpload, rejectUpload) => {
      const request = new XMLHttpRequest();
      request.open(
        "POST",
        urlForWorkspace(sessionHubUrl("/project-files"), workspaceId),
      );
      request.setRequestHeader(
        "X-CADground-Filename",
        encodeURIComponent(file.name),
      );
      request.upload.addEventListener("progress", (event) => {
        onProgress(event.loaded);
      });
      request.addEventListener("load", () => {
        let body: { ok?: boolean; error?: string };
        try {
          body = JSON.parse(request.responseText) as typeof body;
        } catch (error) {
          rejectUpload(
            new Error("The project server returned an invalid response.", {
              cause: error,
            }),
          );
          return;
        }
        if (request.status < 200 || request.status >= 300 || !body.ok) {
          rejectUpload(
            new Error(body.error ?? `Could not upload ${file.name}.`),
          );
          return;
        }
        resolveUpload();
      });
      request.addEventListener("error", () => {
        rejectUpload(new Error(`The upload connection failed for ${file.name}.`));
      });
      request.addEventListener("abort", () => {
        rejectUpload(new Error(`The upload was cancelled for ${file.name}.`));
      });
      request.send(file);
    });
  }

  private async activateScene(
    workspaceId: string,
    filename: string,
  ): Promise<ProjectSceneResponse> {
    const response = await fetch(
      urlForWorkspace(sessionHubUrl("/project-scene"), workspaceId),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename, mode: this.element<HTMLSelectElement>("#project-launcher-mode").value }),
      },
    );
    const body = (await response.json()) as ProjectSceneResponse;
    if (!response.ok || !body.ok) {
      throw new Error(body.error ?? "Could not prepare the project scene.");
    }
    return body;
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    for (const control of this.root.querySelectorAll<
      HTMLButtonElement | HTMLInputElement | HTMLSelectElement
    >("button, input, select")) {
      control.disabled = busy;
    }
    this.element("#project-launcher-drop").setAttribute("aria-busy", String(busy));
    if (!busy) {
      this.element<HTMLButtonElement>("#project-launcher-create").disabled = !this.element<HTMLSelectElement>("#project-launcher-primary").value;
    }
  }

  private setStatus(message: string, error = false): void {
    const status = this.element("#project-launcher-status");
    status.textContent = message;
    status.classList.toggle("is-error", error);
  }

  private setDemoStatus(message: string, error = false): void {
    const status = this.element("#project-launcher-demo-status");
    status.textContent = message;
    status.classList.toggle("is-error", error);
  }

  private showRecoveryLink(workspaceId: string): void {
    const link = this.element<HTMLAnchorElement>("#project-launcher-recovery");
    link.href = browserUrlForWorkspace(window.location.href, workspaceId);
    link.hidden = false;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "Could not create the project.";
  }

  private element<T extends HTMLElement = HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) {
      throw new Error(`Missing project launcher element: ${selector}`);
    }
    return element;
  }
}
