// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown";

describe("untrusted chat content", () => {
  it("removes executable markup, event handlers, controls and CSS from model/file text", () => {
    const element = document.createElement("div");
    renderMarkdown(element, `<script>window.securityMarker = true</script>
<svg onload="window.securityMarker = true"><script>unsafe()</script></svg>
<iframe srcdoc="<script>unsafe()</script>"></iframe>
<img src="missing.png" onerror="window.securityMarker = true">
<form action="https://example.invalid"><input name="password"><button>Submit</button></form>
<p style="position:fixed;inset:0" onclick="unsafe()">Visible content</p>
<a href="javascript:unsafe()">Unsafe link</a>`);
    expect(element.querySelector("script, svg, iframe, form, input, button")).toBeNull();
    expect(element.querySelector("[style], [onload], [onerror], [onclick]")).toBeNull();
    expect(element.querySelector("a")!.hasAttribute("href")).toBe(false);
    expect(element.textContent).toContain("Visible content");
  });

  it("prevents named-property clobbering and gives external links no opener", () => {
    const element = document.createElement("div");
    renderMarkdown(element, '<a id="location" name="cookie" href="https://example.invalid/report">Report</a>');
    const link = element.querySelector("a")!;
    expect(link.id).toBe("user-content-location");
    expect(link.name).toBe("user-content-cookie");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
  });

  it("keeps hostile file names as text in citations and encodes the requested path", () => {
    const element = document.createElement("div");
    const path = 'files/<img src=x onerror="unsafe()">.pdf';
    renderMarkdown(element, `:codex-file-citation{path=${JSON.stringify(path)}}`, {
      projectFileUrl: value => `${window.location.origin}/files?path=${encodeURIComponent(value)}`,
    });
    expect(element.querySelector("img, script, [onerror]")).toBeNull();
    const link = element.querySelector("a")!;
    expect(new URL(link.href).searchParams.get("path")).toBe(path);
    expect(link.textContent).toContain("<img");
  });
});
