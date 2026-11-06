// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./uploadPolicy", async (importOriginal) => ({
  ...await importOriginal<typeof import("./uploadPolicy")>(),
  loadUploadPolicy: vi.fn().mockResolvedValue({ tier: "local", sceneExtensions: [".glb", ".ply", ".pcd", ".e57", ".las", ".laz", ".zip"], fileExtensions: null, remoteConversion: false }),
}));
import { CodexChat } from "./CodexChat";

let chat: CodexChat;
let content: HTMLElement;
const name = "current-view.png";
const path = `outputs/${name}`;
const url = () => `${window.location.origin}/cadground/hub/project-files/content?path=${encodeURIComponent(path)}&workspace=fixture`;

beforeEach(() => {
  vi.stubEnv("BASE_URL", "/cadground/");
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  // jsdom does not implement native dialog methods; real keyboard behavior is
  // checked separately in Chrome.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) {
      this.open = true;
    } },
    close: { configurable: true, value: function (this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new Event("close"));
    } },
  });
  document.body.innerHTML = '<div id="launcher"></div><div id="panel"></div>';
  chat = new CodexChat({
    workspaceId: "fixture", launcherHost: document.querySelector("#launcher")!, panelHost: document.querySelector("#panel")!,
    onOpen: vi.fn(), uploadPointCloud: vi.fn(),
  });
  const access = chat as unknown as {
    messageItem(role: "assistant", text: string): HTMLElement;
  };
  content = access.messageItem("assistant", `[Open ${name}](<${url()}>)`);
  document.body.append(content);
});

afterEach(() => {
  chat.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

describe("CADground AI image preview", () => {
  it("opens a saved answer's screenshot in a modal and restores focus on close", () => {
    const link = content.querySelector<HTMLAnchorElement>("a")!;
    link.click();
    const dialog = document.querySelector<HTMLDialogElement>("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute("aria-label")).toBe(`Image preview: ${name}`);
    expect(dialog.querySelector<HTMLImageElement>("img")!.src).toBe(url());
    const close = dialog.querySelector<HTMLButtonElement>("button")!;
    expect(document.activeElement).toBe(close);
    close.click();
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(link);
  });

  it("shows loading, success, and failure states without navigating away", () => {
    content.querySelector<HTMLAnchorElement>("a")!.click();
    const dialog = document.querySelector<HTMLDialogElement>("dialog")!;
    const image = dialog.querySelector<HTMLImageElement>("img")!;
    const status = dialog.querySelector<HTMLParagraphElement>('p[role="status"]')!;
    expect(status.textContent).toContain("Loading");
    image.dispatchEvent(new Event("load"));
    expect(status.hidden).toBe(true);
    image.dispatchEvent(new Event("error"));
    expect(status.hidden).toBe(false);
    expect(status.getAttribute("role")).toBe("alert");
    expect(image.hidden).toBe(true);
    expect(status.textContent).toContain("could not be loaded");
  });

  it("does not keep previews after the chat is disposed", () => {
    content.querySelector<HTMLAnchorElement>("a")!.click();
    chat.dispose();
    expect(document.querySelector("dialog")).toBeNull();
  });
});
