import type { BrowserCommand } from "../bridge/protocol";
import { BROWSER_PROTOCOL_VERSION } from "../bridge/protocol";
import type { SceneSourceIdentity } from "../core/types";
import {
  DEFAULT_WORKSPACE_ID,
  normalizeWorkspaceId,
  urlForWorkspace,
} from "../workspaces";

interface HubResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface HubHealthResponse extends HubResponse {
  workspaceId?: string;
  protocolVersion?: number;
  browserConnected?: boolean;
  browserCount?: number;
  rendererMode?: "user" | "managed";
  revision?: number;
  activeSceneKey?: string;
  sceneCount?: number;
  source?: SceneSourceIdentity;
  pointCloudName?: string;
  modelRevision?: number;
  reconstruction?: BrowserBridgeWorkspace["reconstruction"];
}

export interface BrowserBridgeWorkspace {
  id: string;
  name: string;
  protocolVersion: number;
  browserCount: number;
  rendererMode?: "user" | "managed";
  activeSceneKey?: string;
  sceneCount: number;
  source?: SceneSourceIdentity;
  pointCloudName?: string;
  modelRevision?: number;
  reconstruction?: {
    id: string;
    status: string;
    message: string;
    updatedAt: string;
  };
}

export interface BrowserBridgeWorkspaceSelection
  extends BrowserBridgeWorkspace {
  selected: true;
  browserConnected: boolean;
  revision: number;
}

export class BrowserBridge {
  readonly origin: string;

  private available = false;
  private managedRuntime = false;
  private selectedWorkspaceId: string;
  private readonly sceneId?: string;
  private readonly taskCommandToken = process.env.CADGROUND_TASK_COMMAND_TOKEN;
  private readonly externalToken = process.env.CADGROUND_EXTERNAL_MCP_TOKEN;

  constructor(
    host = "127.0.0.1",
    port = 5_174,
    workspaceId =
      process.env.CADGROUND_WORKSPACE_ID ??
      DEFAULT_WORKSPACE_ID,
    sceneId = process.env.CADGROUND_SCENE_ID,
  ) {
    this.origin = `http://${host}:${port}`;
    this.selectedWorkspaceId = normalizeWorkspaceId(workspaceId);
    this.sceneId = sceneId?.trim() || undefined;
  }

  get workspaceId(): string {
    return this.selectedWorkspaceId;
  }

  get browserConnected(): boolean {
    return this.available;
  }

  async start(): Promise<void> {
    this.available = false;
    try {
      const response = await fetch(
        this.workspaceUrl("/health", this.workspaceId),
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const health = (await response.json()) as HubHealthResponse;
      if (!health.ok) {
        throw new Error(health.error ?? "health check failed");
      }
      if (health.protocolVersion !== BROWSER_PROTOCOL_VERSION) {
        throw new Error(
          `protocol mismatch (MCP ${BROWSER_PROTOCOL_VERSION}, hub ${health.protocolVersion ?? "unknown"})`,
        );
      }
      this.available = true;
      this.managedRuntime = health.rendererMode === "managed";
    } catch (error) {
      throw new Error(
        `CADground session hub is unavailable or stale at ${this.origin}: ${
          error instanceof Error ? error.message : String(error)
        }.`,
      );
    }
  }

  async stop(): Promise<void> {
    this.available = false;
  }

  async call(
    command: BrowserCommand,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    return this.callInWorkspace(
      this.workspaceId,
      command,
      timeoutMs,
    );
  }

  async callInWorkspace(
    workspaceId: string,
    command: BrowserCommand,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    await this.requireAvailable();
    const targetWorkspaceId = normalizeWorkspaceId(workspaceId);
    const controller = new AbortController();
    // The hub keeps the command's own deadline; the HTTP request also needs
    // time to launch Chromium and restore the scene on a managed runtime.
    const requestTimeoutMs = this.managedRuntime ? Math.max(timeoutMs, 120_000) : timeoutMs;
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetch(
        this.workspaceUrl("/command", targetWorkspaceId),
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(this.externalToken ? { "X-CADground-External-MCP-Token": this.externalToken } :
              this.taskCommandToken ? { "X-CADground-Task-Command-Token": this.taskCommandToken } : {}),
            "X-CADground-Protocol-Version": String(
              BROWSER_PROTOCOL_VERSION,
            ),
          },
          body: JSON.stringify(command),
          signal: controller.signal,
        },
      );
      const body = (await response.json()) as HubResponse;
      if (!response.ok || !body.ok) {
        throw new Error(body.error ?? `Session hub returned HTTP ${response.status}.`);
      }
      return body.result;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Browser command timed out: ${command.type}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async listWorkspaces(): Promise<BrowserBridgeWorkspace[]> {
    await this.requireAvailable();
    const response = await fetch(
      new URL("/workspaces", this.origin),
    );
    const body = (await response.json()) as {
      ok: boolean;
      workspaces?: BrowserBridgeWorkspace[];
      error?: string;
    };
    if (!response.ok || !body.ok || !body.workspaces) {
      throw new Error(
        body.error ??
          `Could not list CADground workspaces (HTTP ${response.status}).`,
      );
    }
    return this.externalToken ? body.workspaces.filter(({ id }) => id === this.selectedWorkspaceId) : body.workspaces;
  }

  async getCurrentWorkspace(): Promise<BrowserBridgeWorkspaceSelection> {
    const [workspaces, health] = await Promise.all([
      this.listWorkspaces(),
      this.healthFor(this.workspaceId),
    ]);
    const workspace = workspaces.find(
      ({ id }) => id === this.workspaceId,
    );
    if (!workspace) {
      throw new Error(
        `CADground workspace ${this.workspaceId} no longer exists.`,
      );
    }
    return this.selectionResult(workspace, health);
  }

  async selectWorkspace(
    workspaceId: string,
  ): Promise<BrowserBridgeWorkspaceSelection> {
    const targetWorkspaceId = normalizeWorkspaceId(workspaceId);
    if (
      this.sceneId &&
      targetWorkspaceId !== this.selectedWorkspaceId
    ) {
      throw new Error(
        `This CADground connection is bound to workspace ${this.selectedWorkspaceId}, scene ${this.sceneId}.`,
      );
    }
    const workspaces = await this.listWorkspaces();
    const workspace = workspaces.find(
      ({ id }) => id === targetWorkspaceId,
    );
    if (!workspace) {
      throw new Error(
        `Unknown CADground workspace: ${targetWorkspaceId}. Call list_workspaces and choose an existing ID.`,
      );
    }
    const health = await this.healthFor(targetWorkspaceId);
    if (health.browserConnected !== true && health.rendererMode !== "managed") {
      throw new Error(
        `Workspace ${targetWorkspaceId} has no open CADground browser page. Open its URL before selecting it.`,
      );
    }
    this.selectedWorkspaceId = targetWorkspaceId;
    this.managedRuntime = health.rendererMode === "managed";
    return this.selectionResult(workspace, health);
  }

  private async healthFor(
    workspaceId: string,
  ): Promise<HubHealthResponse> {
    await this.requireAvailable();
    const response = await fetch(
      this.workspaceUrl("/health", workspaceId),
    );
    const body = (await response.json()) as HubHealthResponse;
    if (!response.ok || !body.ok) {
      throw new Error(
        body.error ??
          `Could not inspect CADground workspace ${workspaceId} (HTTP ${response.status}).`,
      );
    }
    return body;
  }

  private selectionResult(
    workspace: BrowserBridgeWorkspace,
    health: HubHealthResponse,
  ): BrowserBridgeWorkspaceSelection {
    return {
      ...workspace,
      selected: true,
      browserConnected: health.browserConnected === true,
      browserCount: health.browserCount ?? workspace.browserCount,
      rendererMode: health.rendererMode ?? workspace.rendererMode,
      revision: health.revision ?? 0,
      activeSceneKey:
        health.activeSceneKey ?? workspace.activeSceneKey,
      sceneCount: health.sceneCount ?? workspace.sceneCount,
      source: health.source ?? workspace.source,
      pointCloudName:
        health.pointCloudName ?? workspace.pointCloudName,
      modelRevision:
        health.modelRevision ?? workspace.modelRevision,
      reconstruction:
        health.reconstruction ?? workspace.reconstruction,
    };
  }

  private async requireAvailable(): Promise<void> {
    if (this.available) {
      return;
    }
    await this.start();
  }

  private workspaceUrl(path: string, workspaceId: string): string {
    const url = new URL(urlForWorkspace(
      new URL(path, this.origin).toString(),
      normalizeWorkspaceId(workspaceId),
    ));
    if (this.sceneId) {
      url.searchParams.set("scene", this.sceneId);
    }
    return url.toString();
  }
}
