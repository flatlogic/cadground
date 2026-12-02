import "./design-system/foundation.scss";
import "./styles.scss";
import { AgentBridgeClient } from "./bridge/AgentBridgeClient";
import {
  BROWSER_PROTOCOL_VERSION,
  type BrowserCommand,
  type BrowserSceneSource,
} from "./bridge/protocol";
import { CadgroundEngine } from "./core/CadgroundEngine";
import {
  sessionHubUrl,
  sessionHubWebSocketUrl,
} from "./runtimeUrls";
import { CadgroundApp } from "./ui/CadgroundApp";
import { CodexChat } from "./ui/CodexChat";
import { enableChatResize } from "./ui/chatResize";
import { ProjectLauncher } from "./ui/ProjectLauncher";
import { WorkspaceFiles } from "./ui/WorkspaceFiles";
import { sceneUrlValue } from "./sceneIdentity";
import {
  hasWorkspaceInUrl,
  urlForWorkspace,
  workspaceIdFromUrl,
} from "./workspaces";

declare global {
  interface Window {
    __CADGROUND_MANAGED_RENDERER__?: { token: string; sceneId: string };
    cadground?: CadgroundEngine;
    cadgroundAgentBridge?: AgentBridgeClient;
  }
}

const root = document.querySelector<HTMLElement>("#app");
if (!root) {
  throw new Error("CADground could not find its application root.");
}

interface WorkspaceHealth {
  protocolVersion?: number;
  source?: BrowserSceneSource;
  projectSetup?: { initialized: boolean };
}

const waitForWorkspaceHub = async (
  workspaceId: string,
): Promise<WorkspaceHealth> => {
  const healthUrl = urlForWorkspace(
    sessionHubUrl("/health"),
    workspaceId,
  );
  const deadline = Date.now() + 180_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    let response: Response;
    try {
      response = await fetch(healthUrl, {
        signal: AbortSignal.timeout(2_000),
      });
    } catch (error) {
      lastError = error;
      await new Promise((resolveWait) => window.setTimeout(resolveWait, 500));
      continue;
    }
    if (response.ok) {
      const health = (await response.json()) as WorkspaceHealth;
      if (health.protocolVersion !== BROWSER_PROTOCOL_VERSION) {
        throw new Error(
          `CADground UI protocol ${BROWSER_PROTOCOL_VERSION} does not match the running hub protocol ${health.protocolVersion ?? "unknown"}. Restart CADground and reload this page.`,
        );
      }
      return health;
    }
    lastError = new Error(
      `Workspace hub health check failed (${response.status}).`,
    );
    await new Promise((resolveWait) => window.setTimeout(resolveWait, 500));
  }
  throw new Error("The CADground workspace hub did not become ready.", {
    cause: lastError,
  });
};

const startWorkspace = async (
  root: HTMLElement,
): Promise<void> => {
  const workspaceId = workspaceIdFromUrl(window.location.href);
  const managedRenderer = window.__CADGROUND_MANAGED_RENDERER__;
  if (managedRenderer && new URL(window.location.href).searchParams.get("scene") !== managedRenderer.sceneId) {
    throw new Error("The managed renderer must open its assigned scene.");
  }
  const boundWorkspace = hasWorkspaceInUrl(window.location.href);
  const health = boundWorkspace ? await waitForWorkspaceHub(workspaceId) : undefined;
  const startScreen = !boundWorkspace || (!health?.source && health?.projectSetup?.initialized !== true);
  if (startScreen) {
    new ProjectLauncher(root, { embedded: false });
    return;
  }
  const engine = new CadgroundEngine();
  window.cadground = engine;
  const initialScene = new URL(window.location.href).searchParams.get("scene");
  const app = new CadgroundApp(root, engine, {
    workspaceId,
    startScreen,
  });
  const sceneToOpen = initialScene || (
    health?.source ? sceneUrlValue(health.source) : undefined
  );
  if (sceneToOpen) {
    await app.openInitialScene(sceneToOpen);
  }
  const sceneDock = root.querySelector<HTMLElement>("#scene-dock");
  const sceneDockToggle = root.querySelector<HTMLButtonElement>(
    "#toggle-scene-dock",
  );
  const controlDock = root.querySelector<HTMLElement>("#control-dock");
  const controlDockToggle = root.querySelector<HTMLButtonElement>(
    "#toggle-control-dock",
  );
  const codexChatLauncherHost = root.querySelector<HTMLElement>(
    "#codex-chat-launcher-host",
  );
  const codexChatPanelHost = root.querySelector<HTMLElement>(
    "#codex-chat-panel-host",
  );
  const filesLauncherHost = root.querySelector<HTMLElement>("#files-launcher-host");
  const filesPanelHost = root.querySelector<HTMLElement>("#files-panel-host");
  if (
    !sceneDock ||
    !sceneDockToggle ||
    !controlDock ||
    !controlDockToggle ||
    !codexChatLauncherHost ||
    !codexChatPanelHost ||
    !filesLauncherHost ||
    !filesPanelHost
  ) {
    throw new Error("CADground could not initialize its tool windows.");
  }

  const setSceneDockOpen = (open: boolean): void => {
    sceneDock.hidden = !open;
    sceneDockToggle.setAttribute("aria-expanded", String(open));
  };
  const stopChatResize = enableChatResize(codexChatPanelHost, controlDock);
  const setControlDockOpen = (open: boolean): void => {
    controlDock.hidden = !open;
    controlDockToggle.setAttribute("aria-expanded", String(open));
  };

  let codexChat: CodexChat | undefined;

  const workspaceFiles = new WorkspaceFiles({
    workspaceId,
    launcherHost: filesLauncherHost,
    panelHost: filesPanelHost,
    onOpen: () => {
      setSceneDockOpen(false);
      setControlDockOpen(false);
      codexChat?.close(false);
    },
  });

  sceneDockToggle.addEventListener("click", () => {
    const open = sceneDock.hidden;
    if (open) {
      codexChat?.close(false);
      workspaceFiles.close();
    }
    setSceneDockOpen(open);
  });
  controlDockToggle.addEventListener("click", () => {
    workspaceFiles.close();
    setControlDockOpen(controlDock.hidden);
  });

  const executeAgentCommand = async (command: BrowserCommand): Promise<unknown> => {
    switch (command.type) {
      case "model.import":
        return app.importProjectModel(command.args);
      case "viewport.getUserViewpoint":
        if (command.args.viewpoint && !managedRenderer) {
          throw new Error("Task viewpoints may only be rendered by the managed browser.");
        }
        return app.getUserViewpoint(command.args.includePicture, {
          width: command.args.width,
          height: command.args.height,
          waitForViewDetail: command.args.waitForViewDetail,
        }, command.args.viewpoint);
      case "camera.takePicture":
        return app.capturePicture(command.args);
      case "picture.takeOrthographic":
        return app.captureOrthographicPicture(command.args);
      case "picture.pick":
        return app.pickPoint(
          command.args.pictureId,
          command.args.x,
          command.args.y,
        );
      case "picture.pickMany":
        return command.args.pixels.map(([x, y]) =>
          app.pickPoint(
            command.args.pictureId,
            x,
            y,
            command.args.searchRadius,
          ),
        );
      case "picture.pickNearestVisible":
        return app.pickNearestVisiblePoint(command.args.pictureId);
      case "registration.captureSet":
        return app.captureRegistrationSet(command.args);
      case "object.create":
        return app.createSceneObjectFromRegions(command.args.object);
      case "object.update":
        if (command.args.patch.sourceRegionIds) {
          return app.bindObjectRegions(command.args.id, command.args.patch.sourceRegionIds, command.args.patch);
        }
        return engine.execute(command);
      case "region.add":
        if (command.args.selection) {
          return app.addSelectedRegion(command.args.selection, command.args);
        }
        if (!command.args.volume) {
          throw new Error("Provide exactly one region volume or selection.");
        }
        return app.addPointRegion(
          command.args.volume,
          command.args.mode,
          command.args.reason,
          command.args.name,
          command.args.membership,
        );
      case "region.update": {
        const { id, selection, ...patch } = command.args;
        return app.updateSelectedRegion(id, Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)), selection);
      }
      case "region.delete":
        return app.deletePointRegion(command.args.id);
      case "fit.evaluate": {
        const { droneId, ...options } = command.args ?? {};
        return app.evaluateFit(options, droneId);
      }
      case "poisson.reconstruct":
        return app.reconstructPoisson(command.args);
      case "region.reconstruct":
        return app.reconstructRegion(command.args);
      case "pointCloud.getAsset":
        return app.getScenePointAsset(command.args);
      case "scene.get":
        return app.getSharedSceneState();
      case "trace.record":
        app.recordMcpToolTrace(command.args.entry);
        return null;
      case "scene.export":
      case "chat.askQuestion":
      case "registration.review":
      case "relationship.review":
      case "reconstructionGate.get":
      case "sceneAtlas.get":
      case "sceneAtlas.observe":
      case "picture.get":
      case "surface.extractPotential":
        throw new Error(
          `${command.type} is handled by the CADground session hub.`,
        );
      default:
        return engine.execute(command);
    }
  };

  window.cadgroundAgentBridge?.stop();
  const agentBridge = new AgentBridgeClient({
    url: sessionHubWebSocketUrl(),
    execute: executeAgentCommand,
    getDocument: () => app.getBrowserSceneDocument(),
    applyDocument: async (document) => {
      await app.applyBrowserSceneDocument(document);
      codexChat?.refreshSceneBinding();
    },
    recordTrace: (entry) => app.recordMcpToolTrace(entry),
    recordPicture: (picture) => app.recordSharedPicture(picture),
    highlightPoints: (highlights) => app.highlightPoints(highlights),
    recordReconstruction: (run) => app.recordReconstructionRun(run),
    resetWorkspace: () => app.resetWorkspaceHistory(),
    onStatusChange: (connected) => {
      app.setBridgeConnected(connected);
      if (managedRenderer && !connected) {
        document.documentElement.dataset.managedRendererReady = "false";
      }
    },
    onSaveError: (message) => app.showSaveError(message),
    onReady: () => {
      if (managedRenderer) {
        document.documentElement.dataset.managedRendererReady = "true";
        return;
      }
      if (codexChat) {
        codexChat.refreshSceneBinding();
        return;
      }
      // The Hub must accept the scene before chat opens its scene-bound SSE.
      codexChat = new CodexChat({
        workspaceId,
        captureTaskViewpoint: () => app.getTaskViewpoint(),
        launcherHost: codexChatLauncherHost,
        panelHost: codexChatPanelHost,
        onOpen: () => {
          setSceneDockOpen(false);
          workspaceFiles.close();
        },
        uploadPointCloud: (file, onProgress) =>
          app.uploadPointCloud(file, onProgress),
      });
      if (import.meta.env.CADGROUND_LOCAL_MODE !== "1") {
        codexChat.open(false);
      }
    },
    workspaceId,
    managedToken: managedRenderer?.token,
  });
  window.cadgroundAgentBridge = agentBridge;
  app.setSessionChangeListener((document) => {
    agentBridge.publishScene(document);
    codexChat?.refreshSceneBinding();
  });
  app.setPictureListener((picture) => agentBridge.publishPicture(picture));
  agentBridge.start();

  const stopAgentBridge = (): void => {
    if (window.cadgroundAgentBridge !== agentBridge) {
      return;
    }
    agentBridge.stop();
    delete window.cadgroundAgentBridge;
  };

  const stopCodexChat = (): void => {
    stopChatResize();
    codexChat?.dispose();
    workspaceFiles.dispose();
  };

  window.addEventListener("beforeunload", stopAgentBridge, { once: true });
  window.addEventListener("beforeunload", stopCodexChat, { once: true });

  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      window.removeEventListener("beforeunload", stopAgentBridge);
      window.removeEventListener("beforeunload", stopCodexChat);
      stopAgentBridge();
      stopCodexChat();
    });
  }
};

void startWorkspace(root).catch((error: unknown) => {
  console.error("CADground workspace startup failed.", error);
  const message = document.createElement("main");
  message.className = "project-launcher";
  const card = document.createElement("section");
  card.className = "project-launcher-card";
  const heading = document.createElement("h1");
  heading.textContent = "CADground could not open this project";
  const detail = document.createElement("p");
  detail.className = "project-launcher-status is-error";
  detail.textContent =
    error instanceof Error ? error.message : "Workspace startup failed.";
  card.append(heading, detail);
  if (detail.textContent.toLowerCase().includes("webgl")) {
    const help = document.createElement("a");
    help.href = "https://github.com/flatlogic/cadground/blob/master/docs/graphics-troubleshooting.md";
    help.target = "_blank";
    help.rel = "noopener noreferrer";
    help.textContent = "Graphics setup and troubleshooting";
    help.setAttribute("aria-label", "Graphics setup and troubleshooting (opens in a new tab)");
    card.append(help);
  }
  message.append(card);
  root.replaceChildren(message);
});
