const LOCAL_SESSION_HUB_ORIGIN = "http://127.0.0.1:5174/";
const LOCAL_SESSION_HUB_WEBSOCKET = "ws://127.0.0.1:5174/ws";

interface BrowserLocation {
  origin: string;
  protocol: string;
  host: string;
}

const normalizedBasePath = (basePath: string): string => {
  if (!basePath.startsWith("/") || !basePath.endsWith("/")) {
    throw new Error(
      `CADground base path must start and end with a slash: ${basePath}`,
    );
  }
  return basePath;
};

const relativePath = (path: string): string => path.replace(/^\/+/, "");

const withEditorSession = (url: URL): string => {
  if (typeof window === "undefined") {
    return url.toString();
  }
  const page = new URL(window.location.href);
  const editorSession = page.searchParams.get("editorSession");
  if (editorSession && url.origin.replace(/^ws/, "http") === page.origin) {
    url.searchParams.set("editorSession", editorSession);
  }
  return url.toString();
};

export const appAssetUrl = (
  path: string,
  basePath = import.meta.env.BASE_URL,
): string => `${normalizedBasePath(basePath)}${relativePath(path)}`;

export const sessionHubUrl = (
  path: string,
  browserOrigin = window.location.origin,
  basePath = import.meta.env.BASE_URL,
): string => {
  const normalizedBase = normalizedBasePath(basePath);
  if (
    normalizedBase === "/" &&
    import.meta.env.CADGROUND_LOCAL_MODE !== "1" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(browserOrigin).hostname)
  ) {
    return withEditorSession(new URL(relativePath(path), LOCAL_SESSION_HUB_ORIGIN));
  }
  return withEditorSession(new URL(
    `${normalizedBase}hub/${relativePath(path)}`,
    `${browserOrigin}/`,
  ));
};

export const sessionHubWebSocketUrl = (
  browserLocation: BrowserLocation = window.location,
  basePath = import.meta.env.BASE_URL,
): string => {
  const normalizedBase = normalizedBasePath(basePath);
  if (
    normalizedBase === "/" &&
    import.meta.env.CADGROUND_LOCAL_MODE !== "1" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(
      new URL(browserLocation.origin).hostname,
    )
  ) {
    return withEditorSession(new URL(LOCAL_SESSION_HUB_WEBSOCKET));
  }
  const protocol = browserLocation.protocol === "https:" ? "wss:" : "ws:";
  return withEditorSession(new URL(`${protocol}//${browserLocation.host}${normalizedBase}hub/ws`));
};
