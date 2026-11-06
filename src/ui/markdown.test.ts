import { describe, expect, it } from "vitest";
import { markdownMarkup } from "./markdown";

describe("markdownMarkup", () => {
  it("renders GFM tables", () => {
    const html = markdownMarkup(`
| Layer | Visible |
| --- | --- |
| Mesh | Yes |
| Points | Yes |
`);

    expect(html).toContain("<table>");
    expect(html).toContain("<th>Layer</th>");
    expect(html).toContain("<td>Mesh</td>");
    expect(html).toContain("<td>Yes</td>");
  });

  it("renders fenced code and ordinary line breaks", () => {
    const html = markdownMarkup("First line\nSecond line\n\n```ts\nconst x = 1;\n```");

    expect(html).toContain("First line<br>Second line");
    expect(html).toContain('<code class="language-ts">const x = 1;');
  });

  it("renders Codex project files as links and hides UI directives", () => {
    const html = markdownMarkup(`Report ready.

:codex-file-citation{path="/workspace/project/outputs/site report.pdf" purpose="output"}
::git-stage{cwd="/workspace/project"}
::git-commit{cwd="/workspace/project"}`);

    expect(html).toContain("Open site report.pdf");
    expect(html).toContain("/__cadground-project-file?path=%2Fworkspace%2Fproject%2Foutputs%2Fsite%20report.pdf");
    expect(html).not.toContain("git-stage");
    expect(html).not.toContain("git-commit");
  });

  it("preserves directive examples inside fenced code", () => {
    const html = markdownMarkup("```text\n::git-stage{cwd=\"/tmp\"}\n```");

    expect(html).toContain("::git-stage");
  });
});
