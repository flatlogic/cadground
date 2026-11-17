import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./uploadPolicy", async (importOriginal) => ({
  ...await importOriginal<typeof import("./uploadPolicy")>(),
  loadUploadPolicy: vi.fn().mockResolvedValue({ tier: "local", sceneExtensions: [".glb", ".ply", ".pcd", ".e57", ".las", ".laz", ".zip"], fileExtensions: null, remoteConversion: false }),
}));
import { loadUploadPolicy } from "./uploadPolicy";
import { ProjectLauncher } from "./ProjectLauncher";
import { ADDITIONAL_DEMO_SCENES, DEMO_SCENES } from "../demoScenes";

class ElementStub {
  hidden = false;
  disabled = false;
  value = "";
  textContent = "";
  innerHTML = "";
  href = "";
  files: File[] = [];
  dataset: Record<string, string> = {};
  children: ElementStub[] = [];
  parentElement: ElementStub | null = null;
  attributes = new Map<string, string>();
  listeners = new Map<string, (event: Event) => void>();
  classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() };
  focus = vi.fn();
  click = vi.fn();
  scrollIntoView = vi.fn();
  addEventListener(event: string, listener: (event: Event) => void): void { this.listeners.set(event, listener); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  replaceChildren(...children: ElementStub[]): void {
    this.children = children;
    this.value = children[0]?.value ?? "";
  }
  append(...children: ElementStub[]): void { this.children.push(...children); }
  contains(): boolean { return false; }
  emit(event: string, detail: Partial<DragEvent> = {}): void {
    this.listeners.get(event)?.({ preventDefault: vi.fn(), ...detail } as Event);
  }
}

class UploadStub {
  static requests: UploadStub[] = [];
  status = 200;
  responseText = '{"ok":true}';
  upload = new ElementStub();
  events = new ElementStub();
  open = vi.fn();
  setRequestHeader = vi.fn();
  constructor() { UploadStub.requests.push(this); }
  addEventListener(event: string, listener: (event: Event) => void): void { this.events.addEventListener(event, listener); }
  send(): void {
    this.upload.emit("progress", { loaded: 4 } as Partial<DragEvent>);
    this.events.emit("load");
  }
}

const makeLauncher = (bound = true) => {
  vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "local", sceneExtensions: [".glb", ".ply", ".pcd", ".e57", ".las", ".laz", ".zip"], fileExtensions: null, remoteConversion: false });
  const elements = new Map<string, ElementStub>();
  for (const selector of [
    "#project-launcher-drop", "#project-launcher-choose-files", "#project-launcher-files",
    "#project-launcher-primary", "#project-launcher-form", "#project-launcher-demos",
    "#project-launcher-open-demo", "#project-launcher-demo-confirm",
    "#project-launcher-selection", "#project-launcher-file-list", "#project-launcher-status",
    "#project-launcher-demo-status", "#project-launcher-create", "#project-launcher-recovery",
    "#project-launcher-name", "#project-launcher-formats", "#project-launcher-mode", "#project-launcher-model-mode",
  ]) { elements.set(selector, new ElementStub()); }
  const cards = [...DEMO_SCENES, ...ADDITIONAL_DEMO_SCENES].map(({ id }) => {
    const card = new ElementStub();
    card.parentElement = new ElementStub();
    card.dataset.demoScene = id;
    elements.set(`[data-demo-scene="${id}"]`, card);
    return card;
  });
  const root = new ElementStub();
  Object.assign(root, {
    querySelector: (selector: string) => elements.get(selector),
    querySelectorAll: (selector: string) => selector === "[data-demo-scene]" ? cards : [...elements.values()],
  });
  const assign = vi.fn();
  vi.stubGlobal("window", { location: { origin: "https://cadground.example", href: `https://cadground.example/editor/${bound ? "?workspace=cloud-project-1" : ""}`, assign } });
  vi.stubGlobal("document", { title: "", createElement: () => new ElementStub() });
  vi.stubGlobal("Option", class extends ElementStub {
    constructor(text: string, value: string) { super(); this.textContent = text; this.value = value; }
  });
  vi.stubGlobal("XMLHttpRequest", UploadStub);
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  return { launcher: new ProjectLauncher(root as unknown as HTMLElement), elements, root, assign, fetchMock };
};

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const selectFiles = (elements: Map<string, ElementStub>, files: File[]): void => {
  elements.get("#project-launcher-files")!.files = files;
  elements.get("#project-launcher-files")!.emit("change");
};
const flush = async (): Promise<void> => { for (let i = 0; i < 15; i += 1) { await Promise.resolve(); } };

afterEach(() => { vi.unstubAllGlobals(); UploadStub.requests = []; });

describe("ProjectLauncher project setup", () => {
  it("rejects dropped LAZ on Free before upload and advertises only native scene formats", async () => {
    const { elements, fetchMock } = makeLauncher();
    vi.mocked(loadUploadPolicy).mockResolvedValue({ tier: "free", sceneExtensions: [".glb", ".ply", ".pcd", ".e57"], fileExtensions: [".glb", ".ply", ".pcd", ".e57", ".pdf"], remoteConversion: false });
    elements.get("#project-launcher-choose-files")!.emit("click");
    await flush();
    elements.get("#project-launcher-drop")!.emit("drop", { dataTransfer: { files: [new File(["laz"], "hotel.laz")] } as unknown as DataTransfer });
    expect(elements.get("#project-launcher-primary")!.children).toHaveLength(0);
    expect(elements.get("#project-launcher-create")!.disabled).toBe(true);
    expect(elements.get("#project-launcher-status")!.textContent).toContain("Pro");
    expect(elements.get("#project-launcher-formats")!.textContent).toContain("GLB · PLY · PCD · E57");
    elements.get("#project-launcher-form")!.emit("submit");
    await flush();
    expect(UploadStub.requests).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("initializes a bound Cloud project without creating a second workspace", async () => {
    const { launcher, fetchMock, assign, elements } = makeLauncher();
    fetchMock.mockResolvedValue(response({ ok: true, initialized: true, scene: "upload:project-demo-scaniverse-room" }));
    elements.get('[data-demo-scene="scaniverse-room"]')!.emit("click");
    await launcher.openDemo();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(new URL(url).pathname).toBe("/hub/project-setup");
    expect(new URL(url).searchParams.get("workspace")).toBe("cloud-project-1");
    expect(JSON.parse(options.body)).toEqual({ demoId: "scaniverse-room" });
    expect(new URL(assign.mock.calls[0]![0]).searchParams.get("scene")).toBe("upload:project-demo-scaniverse-room");
  });

  it("prevents a duplicate demo request while setup is running", async () => {
    const { launcher, fetchMock } = makeLauncher();
    let finish!: (value: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const first = launcher.openDemo();
    await flush();
    await launcher.openDemo();
    expect(fetchMock).toHaveBeenCalledOnce();
    finish(response({ ok: true, scene: `upload:project-demo-${DEMO_SCENES[0]!.id}` }));
    await first;
  });

  it("preserves a saved project when the server refuses demo replacement", async () => {
    const { launcher, fetchMock, assign, elements } = makeLauncher();
    fetchMock.mockResolvedValue(response({ ok: false, error: "This project already has saved work." }, 409));
    await launcher.openDemo();
    expect(assign).not.toHaveBeenCalled();
    expect(elements.get("#project-launcher-demo-status")!.textContent).toContain("already has saved work");
    expect(elements.get("#project-launcher-recovery")!.hidden).toBe(false);
    expect(elements.get("#project-launcher-open-demo")!.disabled).toBe(false);
  });

  it("creates one standalone workspace and reuses it after a failed demo request", async () => {
    const { launcher, fetchMock } = makeLauncher(false);
    fetchMock.mockResolvedValueOnce(response({ ok: true, workspace: { id: "local-project" } }))
      .mockResolvedValueOnce(response({ ok: false, error: "Copy failed." }, 500))
      .mockResolvedValueOnce(response({ ok: true, scene: `upload:project-demo-${DEMO_SCENES[0]!.id}` }));
    await launcher.openDemo();
    await launcher.openDemo();
    expect(fetchMock.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/workspaces"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => new URL(url).searchParams.get("workspace") === "local-project")).toHaveLength(2);
  });

  it("keeps upload and gallery visible and menus focus their existing sections", () => {
    const { launcher, root, elements } = makeLauncher();
    expect(root.innerHTML.match(/data-demo-scene=/g)).toHaveLength(DEMO_SCENES.length + ADDITIONAL_DEMO_SCENES.length);
    expect(root.innerHTML).not.toContain('id="project-launcher-name"');
    expect(root.innerHTML).not.toContain('id="project-launcher-demos" class="project-launcher-demos" hidden');
    launcher.showUploadForm();
    launcher.showDemoSelector();
    expect(elements.get("#project-launcher-choose-files")!.focus).toHaveBeenCalledOnce();
    expect(elements.get(`[data-demo-scene="${DEMO_SCENES[0]!.id}"]`)!.focus).toHaveBeenCalledOnce();
  });

  it("opens a STEP upload as the primary model without requiring a scan", async () => {
    const { elements, fetchMock, assign } = makeLauncher();
    fetchMock.mockResolvedValueOnce(response({ ok: true, scene: "model:part.STP" }));
    await flush();
    selectFiles(elements, [new File(["STEP"], "part.STP")]);
    expect(elements.get("#project-launcher-create")!.disabled).toBe(false);
    elements.get("#project-launcher-form")!.emit("submit");
    await flush();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ filename: "part.STP", mode: "auto" });
    expect(new URL(assign.mock.calls[0]![0]).searchParams.get("scene")).toBe("model:part.STP");
  });

  it("requires a primary 3D scene before uploading supporting documents", async () => {
    const { elements, fetchMock } = makeLauncher();
    await flush();
    selectFiles(elements, [new File(["pdf"], "notes.pdf")]);
    expect(elements.get("#project-launcher-status")!.textContent).toContain("3D scene or point cloud");
    expect(elements.get("#project-launcher-create")!.disabled).toBe(true);
    elements.get("#project-launcher-form")!.emit("submit");
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(UploadStub.requests).toHaveLength(0);
  });

  it("opens the native file chooser through the keyboard-accessible button", async () => {
    const { elements } = makeLauncher();
    elements.get("#project-launcher-choose-files")!.emit("click");
    await flush();
    expect(elements.get("#project-launcher-files")!.click).toHaveBeenCalledOnce();
  });

  it("allows switching the primary scene before uploading and rejects repeated names", async () => {
    const { elements, fetchMock } = makeLauncher();
    await flush();
    selectFiles(elements, [new File(["pcd"], "scan.pcd"), new File(["glb"], "scan.glb")]);
    const primary = elements.get("#project-launcher-primary")!;
    primary.value = "scan.pcd";
    primary.emit("change");
    expect(elements.get("#project-launcher-file-list")!.children[0]!.children[1]!.textContent).toContain("scene");
    await flush();
    selectFiles(elements, [new File(["one"], "scan.ply"), new File(["two"], "scan.ply")]);
    elements.get("#project-launcher-form")!.emit("submit");
    await flush();
    expect(elements.get("#project-launcher-status")!.textContent).toContain("unique names");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(UploadStub.requests).toHaveLength(0);
  });

  it("accepts dropped files, safely displays names, and defaults to their GLB scene", () => {
    const { elements } = makeLauncher();
    const files = [new File(["pcd"], "scan.pcd"), new File(["glb"], "<script>.glb")];
    elements.get("#project-launcher-drop")!.emit("drop", { dataTransfer: { files } as unknown as DataTransfer });
    expect(elements.get("#project-launcher-primary")!.value).toBe("<script>.glb");
    const item = elements.get("#project-launcher-file-list")!.children[1]!;
    expect(item.children[0]!.textContent).toBe("<script>.glb");
    expect(item.children[0]!.innerHTML).toBe("");
    expect(elements.get("#project-launcher-selection")!.hidden).toBe(false);
  });

  it("keeps completed uploads on conversion failure and retries without uploading them again", async () => {
    const { elements, fetchMock, assign } = makeLauncher();
    fetchMock.mockResolvedValueOnce(response({ ok: false, error: "Converter unavailable." }, 500))
      .mockResolvedValueOnce(response({ ok: true, id: "scan-1", previewAvailable: true }));
    await flush();
    selectFiles(elements, [new File(["mesh"], "scan.glb"), new File(["pdf"], "survey.pdf")]);
    elements.get("#project-launcher-form")!.emit("submit");
    await flush();
    expect(elements.get("#project-launcher-status")!.textContent).toContain("Uploaded files remain saved");
    expect(UploadStub.requests).toHaveLength(2);
    expect(assign).not.toHaveBeenCalled();
    elements.get("#project-launcher-form")!.emit("submit");
    await flush();
    expect(UploadStub.requests).toHaveLength(2);
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.endsWith("/project-scene"))).toBe(true);
    expect(new URL(assign.mock.calls[0]![0]).searchParams.get("scene")).toBe("upload:scan-1");
  });
  it.each(["transmission-tower-22", ...ADDITIONAL_DEMO_SCENES.map(scene => scene.id)])("opens %s through the same project setup route", async (id) => {
    const { launcher, fetchMock, elements } = makeLauncher();
    fetchMock.mockResolvedValue(response({ ok: true, initialized: true, scene: `upload:project-demo-${id}` }));
    elements.get(`[data-demo-scene="${id}"]`)!.emit("click");
    await launcher.openDemo();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ demoId: id });
  });

});
