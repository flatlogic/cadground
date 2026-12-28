import { MathUtils } from "three";
import type {
  CameraCapture,
  PointHighlightEvent,
} from "../core/types";
import {
  DEFAULT_WORKSPACE_ID,
  normalizeWorkspaceId,
  urlForWorkspace,
} from "../workspaces";
import type {
  BridgeRequest,
  BridgeResponse,
  BrowserClientMessage,
  BrowserCommand,
  BrowserSceneDocument,
  BrowserScenePatchDocument,
  HubBrowserMessage,
  McpToolTraceEntry,
  ReconstructionRunState,
} from "./protocol";
import { BROWSER_PROTOCOL_VERSION } from "./protocol";
import { sceneUrlValue } from "../sceneIdentity";

interface AgentBridgeOptions {
  execute: (command: BrowserCommand) => Promise<unknown>;
  getDocument: () => BrowserSceneDocument;
  applyDocument: (document: BrowserSceneDocument) => Promise<void>;
  recordTrace: (entry: McpToolTraceEntry) => void;
  recordPicture: (picture: CameraCapture) => void;
  highlightPoints: (highlights: PointHighlightEvent[]) => void;
  recordReconstruction: (run: ReconstructionRunState) => void;
  resetWorkspace: () => void;
  onStatusChange: (connected: boolean) => void;
  onReady?: () => void;
  onSaveError?: (message: string) => void;
  url?: string;
  workspaceId?: string;
  managedToken?: string;
}

const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:5174/ws";
const RECONNECT_DELAY_MS = 1_500;

export class AgentBridgeClient {
  private readonly options: AgentBridgeOptions;
  private readonly pageId: string;
  private readonly workspaceId: string;
  private readonly url: string;
  private socket?: WebSocket;
  private compatibleSocket?: WebSocket;
  private reconnectTimer?: number;
  private stopped = false;
  private messageQueue = Promise.resolve();
  private lastPublishedDocument?: BrowserSceneDocument;
  private savedDocument?: BrowserSceneDocument;
  private revision = 0;
  private saving = false;
  private pendingDocument?: BrowserSceneDocument;

  constructor(options: AgentBridgeOptions) {
    this.options = options;
    this.workspaceId = normalizeWorkspaceId(
      options.workspaceId ?? DEFAULT_WORKSPACE_ID,
    );
    this.url = urlForWorkspace(
      options.url ?? DEFAULT_BRIDGE_URL,
      this.workspaceId,
    );
    this.pageId = this.getPageId();
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.socket?.close();
    this.socket = undefined;
    this.compatibleSocket = undefined;
    this.options.onStatusChange(false);
  }

  publishScene(document = this.options.getDocument()): void {
    if (this.compatibleSocket !== this.socket || this.socket?.readyState !== WebSocket.OPEN || this.revision === 0) {
      this.reportSaveError("Changes are not saved while the editor is disconnected. Reconnect before editing; the last saved scene will be restored.");
      return;
    }
    if (this.saving) {
      this.pendingDocument = document;
      return;
    }
    this.saving = true;
    const previous = this.lastPublishedDocument;
    this.lastPublishedDocument = document;
    if (previous && this.canPatchScene(previous, document)) {
      this.send({
        kind: "scene.patch",
        pageId: this.pageId,
        baseRevision: this.revision,
        document: this.scenePatch(document),
      });
      return;
    }
    this.send({
      kind: "scene.publish",
      pageId: this.pageId,
      baseRevision: this.revision,
      document,
    });
  }

  publishPicture(picture: CameraCapture): void {
    this.send({
      kind: "picture.publish",
      pageId: this.pageId,
      picture,
    });
  }

  private connect(): void {
    if (this.stopped || this.socket) {
      return;
    }

    const socket = new WebSocket(this.url);
    this.socket = socket;

    socket.addEventListener("open", () => {
      if (this.socket !== socket) {
        socket.close();
        return;
      }
      const document = this.options.getDocument();
      this.lastPublishedDocument = document;
      this.send({
        kind: "hello",
        pageId: this.pageId,
        protocolVersion: BROWSER_PROTOCOL_VERSION,
        sceneId: sceneUrlValue(document.source),
        ...(this.options.managedToken ? { managedToken: this.options.managedToken } : {}),
        document,
      });
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        return;
      }
      this.messageQueue = this.messageQueue
        .then(() => this.handleMessage(socket, event.data))
        .catch((error: unknown) => {
          console.error("CADground could not apply a session message.", error);
          socket.close(1_011, "CADground session message failed");
        });
    });
    socket.addEventListener("error", () => {
      socket.close();
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = undefined;
      this.revision = 0;
      if (this.saving || this.pendingDocument) {
        this.reportSaveError("The connection closed before saving was confirmed. Reconnect to check the last saved scene.");
      }
      this.saving = false;
      this.pendingDocument = undefined;
      if (this.compatibleSocket === socket) {
        this.compatibleSocket = undefined;
      }
      this.options.onStatusChange(false);
      this.scheduleReconnect();
    });
  }

  private async handleMessage(socket: WebSocket, raw: string): Promise<void> {
    let message: HubBrowserMessage;
    try {
      message = JSON.parse(raw) as HubBrowserMessage;
    } catch {
      return;
    }

    if (message.kind === "protocol.accepted") {
      if (message.protocolVersion !== BROWSER_PROTOCOL_VERSION) {
        socket.close(
          1_002,
          `CADground protocol mismatch: browser ${BROWSER_PROTOCOL_VERSION}, hub ${message.protocolVersion}`,
        );
        return;
      }
      this.compatibleSocket = socket;
      this.options.onStatusChange(true);
      return;
    }
    if (this.compatibleSocket !== socket) {
      return;
    }

    switch (message.kind) {
      case "request":
        await this.executeRequest(socket, message);
        return;
      case "session.bootstrap":
        this.revision = message.session.revision;
        this.saving = false;
        this.pendingDocument = undefined;
        await this.options.applyDocument(message.session.document);
        this.lastPublishedDocument = this.options.getDocument();
        this.savedDocument = this.lastPublishedDocument;
        this.options.resetWorkspace();
        for (const trace of message.traces) {
          this.options.recordTrace(trace);
        }
        for (const picture of message.pictures) {
          this.options.recordPicture(picture);
        }
        if (message.reconstruction) {
          this.options.recordReconstruction(message.reconstruction);
        }
        this.options.onReady?.();
        return;
      case "scene.saved": {
        this.revision = message.revision;
        this.savedDocument = this.lastPublishedDocument;
        this.saving = false;
        const pending = this.pendingDocument;
        this.pendingDocument = undefined;
        if (pending) {
          this.publishScene(pending);
        }
        return;
      }
      case "scene.saveFailed":
        // The hub still has this revision in memory. Keep the user's local
        // changes and let the next edit retry without claiming it was saved.
        this.saving = false;
        this.revision = message.revision;
        this.pendingDocument = undefined;
        this.reportSaveError(message.error);
        return;
      case "scene.conflict":
        this.saving = false;
        this.pendingDocument = undefined;
        this.revision = message.session.revision;
        await this.options.applyDocument(message.session.document);
        this.lastPublishedDocument = this.options.getDocument();
        this.savedDocument = this.lastPublishedDocument;
        this.reportSaveError(message.error);
        return;
      case "session.apply":
        this.revision = message.session.revision;
        if (message.sourcePageId !== this.pageId) {
          this.rejectPendingChanges();
          await this.options.applyDocument(message.session.document);
          this.lastPublishedDocument = this.options.getDocument();
          this.savedDocument = this.lastPublishedDocument;
        }
        return;
      case "session.patch":
        this.revision = message.revision;
        if (message.sourcePageId !== this.pageId) {
          this.rejectPendingChanges();
          await this.options.applyDocument(
            this.mergeScenePatch(message.document),
          );
          this.lastPublishedDocument = this.options.getDocument();
          this.savedDocument = this.lastPublishedDocument;
        }
        return;
      case "trace.record":
        this.options.recordTrace(message.entry);
        return;
      case "picture.record":
        this.options.recordPicture(message.picture);
        return;
      case "point.highlight":
        this.options.highlightPoints(message.highlights);
        return;
      case "reconstruction.record":
        this.options.recordReconstruction(message.run);
        return;
      case "workspace.reset":
        this.options.resetWorkspace();
        return;
    }
  }

  private reportSaveError(message: string): void {
    console.error(message);
    this.options.onSaveError?.(message);
  }

  private rejectPendingChanges(): void {
    if (this.saving || this.pendingDocument) {
      this.saving = false;
      this.pendingDocument = undefined;
      this.reportSaveError("Another editor saved this scene while you were editing. Your pending changes were not saved; review the latest scene and retry.");
    }
  }

  private async executeRequest(
    socket: WebSocket,
    request: BridgeRequest,
  ): Promise<void> {
    let response: BridgeResponse;
    try {
      response = {
        kind: "response",
        id: request.id,
        ok: true,
        result: (await this.options.execute(request.command)) ?? null,
      };
    } catch (error) {
      response = {
        kind: "response",
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : "Command failed.",
      };
    }

    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(response));
    }
  }

  private send(message: BrowserClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, RECONNECT_DELAY_MS);
  }

  private canPatchScene(
    previous: BrowserSceneDocument,
    next: BrowserSceneDocument,
  ): boolean {
    if (
      previous.source.kind !== next.source.kind ||
      previous.source.id !== next.source.id ||
      previous.scene.meshes.length !== next.scene.meshes.length
    ) {
      return false;
    }
    const previousMeshes = new Map(
      previous.scene.meshes.map((mesh) => [mesh.id, mesh]),
    );
    return next.scene.meshes.every((mesh) => {
      const prior = previousMeshes.get(mesh.id);
      return (
        prior !== undefined &&
        prior.vertices === mesh.vertices &&
        prior.faces === mesh.faces
      );
    });
  }

  private scenePatch(
    document: BrowserSceneDocument,
  ): BrowserScenePatchDocument {
    return {
      source: document.source,
      scene: {
        ...document.scene,
        meshes: document.scene.meshes.map(
          ({ vertices, faces, ...mesh }) => ({
            ...mesh,
            vertexCount: vertices.length,
            faceCount: faces.length,
          }),
        ),
      },
    };
  }

  private mergeScenePatch(
    document: BrowserScenePatchDocument,
  ): BrowserSceneDocument {
    const current = this.savedDocument ?? this.options.getDocument();
    if (
      current.source.kind !== document.source.kind ||
      current.source.id !== document.source.id
    ) {
      throw new Error("Cannot apply a scene patch to a different source.");
    }
    const currentMeshes = new Map(
      current.scene.meshes.map((mesh) => [mesh.id, mesh]),
    );
    const meshes = document.scene.meshes.map((patch) => {
      const currentMesh = currentMeshes.get(patch.id);
      if (
        !currentMesh ||
        currentMesh.vertices.length !== patch.vertexCount ||
        currentMesh.faces.length !== patch.faceCount
      ) {
        throw new Error(
          `Cannot apply a scene patch with changed mesh topology: ${patch.id}.`,
        );
      }
      const { vertexCount, faceCount, ...metadata } = patch;
      return {
        ...metadata,
        vertices: currentMesh.vertices,
        faces: currentMesh.faces,
      };
    });
    return {
      source: document.source,
      scene: {
        ...document.scene,
        meshes,
      },
    };
  }

  private getPageId(): string {
    const key = `cadground.page-id.${this.workspaceId}`;
    const existing = window.sessionStorage.getItem(key);
    if (existing) {
      return existing;
    }
    const created = MathUtils.generateUUID();
    window.sessionStorage.setItem(key, created);
    return created;
  }
}
