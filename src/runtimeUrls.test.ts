import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appAssetUrl,
  sessionHubUrl,
  sessionHubWebSocketUrl,
} from "./runtimeUrls";

beforeEach(() => {
  vi.stubGlobal("window", { location: new URL("https://cadground.example/") });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("runtime URLs", () => {
  it("routes explicit local mode through the UI port instead of hardcoding hub port 5174", () => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
    expect(sessionHubUrl("/health", "http://127.0.0.1:5273", "/")).toBe("http://127.0.0.1:5273/hub/health");
    expect(sessionHubWebSocketUrl({ origin: "http://127.0.0.1:5273", protocol: "http:", host: "127.0.0.1:5273" }, "/")).toBe("ws://127.0.0.1:5273/hub/ws");
  });
  it("routes LAN browser HTTP and WebSocket connections through the app server", () => {
    const location = {
      origin: "http://192.168.1.10:5173",
      protocol: "http:",
      host: "192.168.1.10:5173",
    };
    expect(sessionHubUrl("/health?workspace=tower", location.origin, "/")).toBe(
      "http://192.168.1.10:5173/hub/health?workspace=tower",
    );
    expect(sessionHubWebSocketUrl(location, "/")).toBe(
      "ws://192.168.1.10:5173/hub/ws",
    );
  });

  it("keeps the existing localhost endpoints at the root base", () => {
    expect(appAssetUrl("/scenes/01_cube/cube.ply", "/")).toBe(
      "/scenes/01_cube/cube.ply",
    );
    expect(
      sessionHubUrl("/health", "http://localhost:5173", "/"),
    ).toBe("http://127.0.0.1:5174/health");
    expect(
      sessionHubWebSocketUrl(
        {
          origin: "http://localhost:5173",
          protocol: "http:",
          host: "localhost:5173",
        },
        "/",
      ),
    ).toBe("ws://127.0.0.1:5174/ws");
  });

  it("keeps assets and hub traffic under the public subroute", () => {
    const location = {
      origin: "https://cadground-e605.dev.appwizzy.dev",
      protocol: "https:",
      host: "cadground-e605.dev.appwizzy.dev",
    };
    expect(appAssetUrl("/scenes/18_telecom_tower/tower.ply", "/cadground/")).toBe(
      "/cadground/scenes/18_telecom_tower/tower.ply",
    );
    expect(
      sessionHubUrl(
        "/health?workspace=tower",
        location.origin,
        "/cadground/",
      ),
    ).toBe(
      "https://cadground-e605.dev.appwizzy.dev/cadground/hub/health?workspace=tower",
    );
    expect(sessionHubWebSocketUrl(location, "/cadground/")).toBe(
      "wss://cadground-e605.dev.appwizzy.dev/cadground/hub/ws",
    );
  });

  it("rejects an ambiguous base path", () => {
    expect(() => appAssetUrl("/scenes/cube.ply", "cadground")).toThrow(
      "CADground base path must start and end with a slash",
    );
  });

  it("keeps explicit routing arguments usable outside a browser", () => {
    vi.stubGlobal("window", undefined);
    expect(sessionHubUrl("/health?workspace=default", "https://editor.example", "/cadground/"))
      .toBe("https://editor.example/cadground/hub/health?workspace=default");
    expect(sessionHubWebSocketUrl(new URL("https://editor.example/"), "/cadground/"))
      .toBe("wss://editor.example/cadground/hub/ws");
  });

  it.each([
    "/health?workspace=default",
    "/codex/events?workspace=default&scene=upload%3Ascan-1",
    "/project-files/content?workspace=default&path=outputs%2Freport.pdf&download=1",
    "/workspace-files/content?workspace=default&path=project%2Ffiles%2Fscan.ply",
    "/conversions/scan-1/preview?workspace=default",
    "/geometry/scenes/shared-file/scan-1?workspace=default&scene=upload%3Ascan-1",
  ])("binds private Hub URL %s to the current editor session", (path) => {
    const location = new URL("https://editor.example/o/org/?workspace=default&editorSession=11111111-1111-4111-8111-111111111111");
    vi.stubGlobal("window", { location });
    const url = new URL(sessionHubUrl(path, location.origin, "/o/org/"));
    const original = new URL(path, location.origin);
    expect(url.origin).toBe(location.origin);
    expect(url.pathname).toBe(`/o/org/hub${original.pathname}`);
    expect(url.searchParams.getAll("editorSession")).toEqual(["11111111-1111-4111-8111-111111111111"]);
    url.searchParams.delete("editorSession");
    expect(url.searchParams.toString()).toBe(original.searchParams.toString());
  });

  it("binds WebSocket reconnects to each page's current editor session", () => {
    const first = new URL("https://editor.example/o/org/?workspace=default&editorSession=11111111-1111-4111-8111-111111111111");
    vi.stubGlobal("window", { location: first });
    const firstUrl = sessionHubWebSocketUrl(first, "/o/org/");
    const second = new URL(first);
    second.searchParams.set("editorSession", "22222222-2222-4222-8222-222222222222");
    vi.stubGlobal("window", { location: second });
    expect(new URL(firstUrl).searchParams.get("editorSession")).toBe("11111111-1111-4111-8111-111111111111");
    expect(new URL(sessionHubWebSocketUrl(second, "/o/org/")).searchParams.getAll("editorSession"))
      .toEqual(["22222222-2222-4222-8222-222222222222"]);
  });

  it("overrides stale caller selectors without duplicating the current selector", () => {
    vi.stubGlobal("window", { location: new URL("https://editor.example/o/org/?editorSession=current-session") });
    const url = new URL(sessionHubUrl("/codex/events?workspace=default&editorSession=old&editorSession=other", window.location.origin, "/o/org/"));
    expect(url.searchParams.getAll("editorSession")).toEqual(["current-session"]);
    expect(url.searchParams.get("workspace")).toBe("default");
  });

  it("does not send the page selector to another HTTP or WebSocket origin", () => {
    vi.stubGlobal("window", { location: new URL("https://editor.example/o/org/?editorSession=current-session") });
    expect(new URL(sessionHubUrl("/health", "https://other.example", "/o/org/")).searchParams.has("editorSession")).toBe(false);
    expect(new URL(sessionHubWebSocketUrl(new URL("https://other.example/"), "/o/org/")).searchParams.has("editorSession")).toBe(false);
  });

  it("leaves static build and demo assets independent of the editor session", () => {
    vi.stubGlobal("window", { location: new URL("https://editor.example/o/org/?editorSession=current-session") });
    expect(appAssetUrl("/assets/index.js", "/o/org/")).toBe("/o/org/assets/index.js");
    expect(appAssetUrl("/scenes/demo.ply", "/o/org/")).toBe("/o/org/scenes/demo.ply");
  });
});
