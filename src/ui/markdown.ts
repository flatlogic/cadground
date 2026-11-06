import DOMPurify from "dompurify";
import { Marked } from "marked";
import { bindProjectDownload } from "./projectDownloads";

const markdown = new Marked({
  breaks: true,
  gfm: true,
});

const PROJECT_FILE_LINK_PATH = "/__cadground-project-file";

const directiveAttribute = (
  attributes: string,
  name: string,
): string | undefined => {
  const match = new RegExp(`(?:^|\\s)${name}="((?:[^"\\\\]|\\\\.)*)"`).exec(
    attributes,
  );
  if (!match?.[1]) {
    return undefined;
  }
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return undefined;
  }
};

const markdownLabel = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");

const displayableMarkdown = (source: string): string => {
  const lines = source.split(/(\r?\n)/);
  let fenced = false;
  return lines
    .map((part) => {
      if (/^\r?\n$/.test(part)) {
        return part;
      }
      const trimmed = part.trimStart();
      if (/^(?:```|~~~)/.test(trimmed)) {
        fenced = !fenced;
        return part;
      }
      if (!fenced && /^\s*::[a-z][\w-]*\{[^\r\n]*\}\s*$/i.test(part)) {
        return "";
      }
      if (fenced) {
        return part;
      }
      return part.replace(
        /:codex-file-citation\{([^}\r\n]+)\}/gi,
        (directive, attributes: string) => {
          const path = directiveAttribute(attributes, "path");
          if (!path) {
            return directive;
          }
          const filename = path.split(/[\\/]/).at(-1) || "project file";
          const href = `${PROJECT_FILE_LINK_PATH}?path=${encodeURIComponent(path)}`;
          return `[Open ${markdownLabel(filename)}](<${href}>)`;
        },
      );
    })
    .join("");
};

export const markdownMarkup = (source: string): string =>
  markdown.parse(displayableMarkdown(source), { async: false }) as string;

export interface MarkdownRenderOptions {
  projectFileUrl?: (path: string) => string;
  openProjectImage?: (url: string, name: string, opener: HTMLElement) => void;
}

export const renderMarkdown = (
  element: HTMLElement,
  source: string,
  options: MarkdownRenderOptions = {},
): void => {
  element.dataset.codexMarkdown = source;
  element.innerHTML = DOMPurify.sanitize(markdownMarkup(source), {
    FORBID_ATTR: ["style"],
    FORBID_TAGS: ["button", "form", "input", "option", "select", "textarea"],
    SANITIZE_NAMED_PROPS: true,
    USE_PROFILES: { html: true },
  });
  const projectUrl = options.projectFileUrl
    ? new URL(options.projectFileUrl(""), window.location.href)
    : undefined;
  if (projectUrl && options.projectFileUrl) {
    for (const image of element.querySelectorAll<HTMLImageElement>("img[src]")) {
      if (!URL.canParse(image.src)) {
        continue;
      }
      const url = new URL(image.src);
      const path = url.searchParams.get("path");
      if (url.origin === projectUrl.origin && url.pathname === projectUrl.pathname && path) {
        image.src = options.projectFileUrl(path);
      }
    }
  }
  for (const link of element.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = link.getAttribute("href") ?? "";
    if (!URL.canParse(href, window.location.href)) {
      link.removeAttribute("href");
      continue;
    }
    const url = new URL(href, window.location.href);
    const citation = url.origin === window.location.origin && url.pathname === PROJECT_FILE_LINK_PATH;
    const projectFile = projectUrl && url.origin === projectUrl.origin && url.pathname === projectUrl.pathname;
    if (citation || projectFile) {
      const path = url.searchParams.get("path");
      if (!path || !options.projectFileUrl) {
        link.removeAttribute("href");
        continue;
      }
      link.href = options.projectFileUrl(path);
      link.classList.add("is-project-file");
      if (/\.(png|jpe?g|webp|gif|avif)$/i.test(path) && options.openProjectImage) {
        const name = path.split(/[\\/]/).at(-1)!;
        link.classList.add("codex-chat-message-image");
        const image = link.querySelector("img") ?? document.createElement("img");
        image.remove();
        const caption = document.createElement("span");
        caption.append(...link.childNodes);
        if (!caption.textContent) {
          caption.textContent = name;
        }
        image.src = link.href;
        image.alt = name;
        image.loading = "lazy";
        image.addEventListener("error", () => {
          image.hidden = true;
          caption.textContent = `Could not load ${name}. Click to retry.`;
          caption.setAttribute("role", "alert");
        });
        link.append(image, caption);
        link.addEventListener("click", (event) => {
          event.preventDefault();
          options.openProjectImage!(link.href, name, link);
        });
        continue;
      }
      const downloadUrl = new URL(link.href);
      downloadUrl.searchParams.set("download", "1");
      link.href = downloadUrl.href;
      bindProjectDownload(link);
      continue;
    }
    if (/^https?:\/\//i.test(href)) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
  }
};
