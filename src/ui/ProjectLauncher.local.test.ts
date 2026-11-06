// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ProjectLauncher } from "./ProjectLauncher";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); document.body.replaceChildren(); });

it("shows saved local projects with escaped names and workspace-specific links", async () => {
  vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("/workspaces")
    ? { workspaces: [{ id: "default", name: "Default" }, { id: "project-one", name: "<b>Project one</b>" }, { id: "project-two", name: "Project two" }] }
    : { ok: true, policy: { tier: "local", sceneExtensions: [".ply"], fileExtensions: null, remoteConversion: false } }))));
  const root = document.createElement("div"); document.body.append(root);
  new ProjectLauncher(root);
  await vi.waitFor(() => expect(root.querySelectorAll("#local-projects-list a")).toHaveLength(2));
  const links = root.querySelectorAll<HTMLAnchorElement>("#local-projects-list a");
  expect(links[0]!.textContent).toBe("<b>Project one</b>");
  expect(links[0]!.querySelector("b")).toBeNull();
  expect(new URL(links[0]!.href).searchParams.get("workspace")).toBe("project-one");
  expect(new URL(links[1]!.href).searchParams.get("workspace")).toBe("project-two");
});

it("shows a visible project-directory failure instead of an empty successful list", async () => {
  vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  const root = document.createElement("div"); document.body.append(root);
  new ProjectLauncher(root);
  await vi.waitFor(() => expect(root.querySelector("#local-projects-status")!.textContent).toContain("Could not load projects: HTTP 503"));
});
