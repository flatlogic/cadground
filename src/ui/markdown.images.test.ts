// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderMarkdown } from "./markdown";

const path = "/srv/cadground/instance/data/local/cadground/workspaces/default/project/outputs/current view.png";
const projectFileUrl = (value: string) =>
  `${window.location.origin}/cadground/hub/project-files/content?path=${encodeURIComponent(value)}&workspace=default&scene=stool`;

describe("project image links in chat", () => {
  it.each([
    `[**Open snapshot**](<${projectFileUrl(path)}>)`,
    `:codex-file-citation{path="${path}" purpose="output"}`,
    `[![Snapshot](<${projectFileUrl(path)}>)](<${projectFileUrl(path)}>)`,
  ])("previews %s and opens it inside the editor", (source) => {
    const element = document.createElement("div");
    const openProjectImage = vi.fn();
    renderMarkdown(element, source, { projectFileUrl, openProjectImage });
    const link = element.querySelector<HTMLAnchorElement>("a")!;
    expect(link.classList.contains("codex-chat-message-image")).toBe(true);
    expect(link.querySelectorAll("img")).toHaveLength(1);
    expect(link.querySelector("img")!.src).toBe(projectFileUrl(path));
    expect(link.querySelector("img")!.alt).toBe("current view.png");
    expect(link.hasAttribute("target")).toBe(false);
    const click = new MouseEvent("click", { cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(openProjectImage).toHaveBeenCalledWith(projectFileUrl(path), "current view.png", link);
  });

  it("preserves Free prefixes and rebinds the URL to the active workspace and scene", () => {
    const freeUrl = (value: string) => `${window.location.origin}/o/o0123456789ab/hub/project-files/content?path=${encodeURIComponent(value)}&workspace=active&scene=stool`;
    const stale = freeUrl(path).replace("workspace=active&scene=stool", "workspace=old&scene=other");
    const element = document.createElement("div");
    renderMarkdown(element, `[Open](<${stale}>)`, { projectFileUrl: freeUrl, openProjectImage: vi.fn() });
    expect(element.querySelector<HTMLImageElement>("img")!.src).toBe(freeUrl(path));
  });

  it("does not load previews from external sites or another project host", () => {
    const element = document.createElement("div");
    renderMarkdown(element, `[Other project](<${projectFileUrl(path).replace(window.location.origin, "https://other-project.example")}>)\n[Website](https://example.com/snapshot.png)`, {
      projectFileUrl, openProjectImage: vi.fn(),
    });
    expect(element.querySelector("img")).toBeNull();
    expect(Array.from(element.querySelectorAll("a")).every(link => link.target === "_blank")).toBe(true);
  });

  it("retains non-image file links and sanitizes unsafe or malformed links", () => {
    const element = document.createElement("div");
    renderMarkdown(element, `[PDF](<${projectFileUrl("outputs/report.pdf")}>)\n<a href="javascript:alert(1)">Unsafe</a>\n<a href="http://[">Invalid</a>`, {
      projectFileUrl, openProjectImage: vi.fn(),
    });
    expect(element.querySelector("img")).toBeNull();
    const link = element.querySelector<HTMLAnchorElement>("a")!;
    const expected = new URL(projectFileUrl("outputs/report.pdf"));
    expected.searchParams.set("download", "1");
    expect(link.href).toBe(expected.href);
    expect(link.hasAttribute("download")).toBe(false);
    expect(link.target).toBe(document.querySelector<HTMLIFrameElement>("iframe[data-cadground-download]")!.name);
    expect(element.querySelectorAll("a[href]")).toHaveLength(1);
  });

  it.each(["/cadground/", "/o/o0123456789ab/"])("downloads cited PDFs within the authorized %s iframe", (prefix) => {
    const activeUrl = (value: string) => `${window.location.origin}${prefix}hub/project-files/content?path=${encodeURIComponent(value)}&workspace=active&scene=current`;
    const element = document.createElement("div");
    renderMarkdown(element, ':codex-file-citation{path="outputs/Спецификация проекта.pdf"}', { projectFileUrl: activeUrl });
    const link = element.querySelector<HTMLAnchorElement>("a")!;
    const url = new URL(link.href);
    expect(url.pathname).toBe(`${prefix}hub/project-files/content`);
    expect(url.searchParams.get("path")).toBe("outputs/Спецификация проекта.pdf");
    expect(url.searchParams.get("workspace")).toBe("active");
    expect(url.searchParams.get("scene")).toBe("current");
    expect(url.searchParams.get("download")).toBe("1");
    expect(link.hasAttribute("download")).toBe(false);
    expect(link.target).toBe(document.querySelector<HTMLIFrameElement>("iframe[data-cadground-download]")!.name);
  });

  it("reuses the download frame for raw HTML links while preserving referrer protection", () => {
    const element = document.createElement("div");
    const source = `<a href="${projectFileUrl("outputs/report.pdf")}" target="_blank" rel="noopener noreferrer" download="report.pdf">PDF</a>`;
    renderMarkdown(element, source, { projectFileUrl });
    renderMarkdown(element, source, { projectFileUrl });
    const link = element.querySelector<HTMLAnchorElement>("a")!;
    expect(document.querySelectorAll("iframe[data-cadground-download]")).toHaveLength(1);
    expect(link.target).toBe(document.querySelector<HTMLIFrameElement>("iframe[data-cadground-download]")!.name);
    expect(link.hasAttribute("download")).toBe(false);
    expect(link.rel).toBe("noopener noreferrer");
  });

  it("shows image errors and does not duplicate previews during streaming renders", () => {
    const element = document.createElement("div");
    const source = `[Open](<${projectFileUrl(path)}>)`;
    const options = { projectFileUrl, openProjectImage: vi.fn() };
    renderMarkdown(element, source, options);
    renderMarkdown(element, `${source}\nDone.`, options);
    expect(element.querySelectorAll("img")).toHaveLength(1);
    element.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(element.querySelector<HTMLImageElement>("img")!.hidden).toBe(true);
    expect(element.querySelector('[role="alert"]')!.textContent).toContain("Click to retry");
    element.querySelector<HTMLAnchorElement>("a")!.click();
    expect(options.openProjectImage).toHaveBeenCalledOnce();
  });
});
