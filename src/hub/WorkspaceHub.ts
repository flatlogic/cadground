import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  mkdir,
  rm,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { WebSocketServer } from "ws";
import {
  DEFAULT_WORKSPACE_ID,
  normalizeWorkspaceId,
} from "../workspaces";
import { MAX_BROWSER_MESSAGE_BYTES } from "../bridge/protocol";
import {
  DEFAULT_WORKSPACE_STATE_ROOT,
  SessionHub,
  type ManagedWorkspaceState,
} from "./SessionHub";

interface WorkspaceEntry {
  id: string;
  name: string;
  createdAt: string;
  session: SessionHub;
  ready: Promise<void>;
}

interface PersistedWorkspaceMetadata {
  format: "cadground-workspace";
  version: 1;
  id: string;
  name: string;
  createdAt: string;
}

export interface WorkspaceSummary extends ManagedWorkspaceState {
  id: string;
  name: string;
  createdAt: string;
  browserUrl: string;
}

export type WorkspaceSessionFactory = (
  workspaceId: string,
) => SessionHub;

const MAX_WORKSPACE_NAME_LENGTH = 120;
const MAX_REQUEST_BYTES = 16 * 1024;

export class WorkspaceHub {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly server: Server;
  private readonly webSockets: WebSocketServer;
  private readonly pausedWorkspaces = new Set<string>();
  private readonly workspaces = new Map<string, WorkspaceEntry>();
  private readonly sessionFactory: WorkspaceSessionFactory;
  private readonly workspaceStateRoot?: string;
  private listeningPort: number;

  constructor(
    host = "127.0.0.1",
    port = 5_174,
    sessionFactory?: WorkspaceSessionFactory,
    workspaceStateRoot =
      port === 0 ? undefined : DEFAULT_WORKSPACE_STATE_ROOT,
    private readonly configureSession?: (session: SessionHub, workspaceId: string) => void,
  ) {
    this.host = host;
    this.requestedPort = port;
    this.listeningPort = port;
    this.workspaceStateRoot = workspaceStateRoot;
    this.sessionFactory =
      sessionFactory ??
      ((workspaceId) =>
        SessionHub.createManaged(
          host,
          port,
          workspaceId,
          workspaceStateRoot,
        ));
    this.ensureWorkspace(DEFAULT_WORKSPACE_ID, "Default workspace");

    this.server = createServer({ requestTimeout: 20 * 60_000, headersTimeout: 60_000 }, (request, response) => {
      void this.handleHttp(request, response);
    });
    this.webSockets = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_BROWSER_MESSAGE_BYTES,
    });
    this.server.on("upgrade", (request, socket, head) => {
      let workspace: WorkspaceEntry;
      try {
        const url = new URL(request.url ?? "/", this.origin);
        if (
          url.pathname !== "/ws" ||
          !this.isAllowedBrowserOrigin(request)
        ) {
          throw new Error("Forbidden");
        }
        workspace = this.ensureWorkspace(
          normalizeWorkspaceId(url.searchParams.get("workspace")),
        );
      } catch {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      void workspace.ready
        .then(() => {
          this.webSockets.handleUpgrade(
            request,
            socket,
            head,
            (webSocket) => {
              workspace.session.attachManagedBrowser(webSocket);
            },
          );
        })
        .catch((error: unknown) => {
          console.error(
            `[CADground workspace ${workspace.id}] Could not initialize the workspace.`,
            error,
          );
          socket.write(
            "HTTP/1.1 503 Service Unavailable\r\n\r\n",
          );
          socket.destroy();
        });
    });
  }

  get origin(): string {
    return `http://${this.host}:${this.listeningPort}`;
  }

  async start(): Promise<void> {
    await Promise.all(
      [...this.workspaces.values()].map(({ ready }) => ready),
    );
    await this.restorePersistedWorkspaces();
    await Promise.all(
      [...this.workspaces.values()].map(({ ready }) => ready),
    );
    await new Promise<void>((resolveStart, rejectStart) => {
      const onError = (error: Error): void => {
        this.server.off("listening", onListening);
        rejectStart(error);
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        const address = this.server.address() as AddressInfo;
        this.listeningPort = address.port;
        resolveStart();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.requestedPort, this.host);
    });
  }

  async stop(): Promise<void> {
    await Promise.all(
      [...this.workspaces.values()].map(({ session }) =>
        session.stopManaged(),
      ),
    );
    await new Promise<void>((resolveClose) => {
      this.webSockets.close(() => resolveClose());
    });
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolveClose, rejectClose) => {
      this.server.close((error) => {
        if (error) {
          rejectClose(error);
        } else {
          resolveClose();
        }
      });
      // Chat event streams stay open until disconnected, even after agents stop.
      this.server.closeAllConnections();
    });
  }

  private ensureWorkspace(
    workspaceId: string,
    requestedName?: string,
    requestedCreatedAt?: string,
  ): WorkspaceEntry {
    const id = normalizeWorkspaceId(workspaceId);
    if (this.pausedWorkspaces.has(id)) throw new Error("This local project is stopped.");
    const existing = this.workspaces.get(id);
    if (existing) {
      if (requestedName !== undefined) {
        existing.name = requestedName;
      }
      if (requestedCreatedAt !== undefined) {
        existing.createdAt = requestedCreatedAt;
      }
      return existing;
    }
    const metadata: PersistedWorkspaceMetadata = {
      format: "cadground-workspace",
      version: 1,
      id,
      name:
        requestedName?.trim() ||
        id
          .split("-")
          .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
          .join(" "),
      createdAt: requestedCreatedAt ?? new Date().toISOString(),
    };
    const session = this.sessionFactory(id);
    this.configureSession?.(session, id);
    const entry: WorkspaceEntry = {
      id: metadata.id,
      name: metadata.name,
      createdAt: metadata.createdAt,
      session,
      ready: Promise.all([
        session.initializeManaged(),
        this.persistWorkspaceMetadata(metadata),
      ]).then(() => undefined),
    };
    this.workspaces.set(id, entry);
    return entry;
  }

  private workspaceSummaries(): WorkspaceSummary[] {
    return [...this.workspaces.values()]
      .map((entry) => ({
        ...entry.session.managedState,
        id: entry.id,
        name: entry.name,
        createdAt: entry.createdAt,
        browserUrl: `/?workspace=${encodeURIComponent(entry.id)}`,
      }))
      .sort((left, right) => {
        if (left.id === DEFAULT_WORKSPACE_ID) {
          return -1;
        }
        if (right.id === DEFAULT_WORKSPACE_ID) {
          return 1;
        }
        return left.createdAt.localeCompare(right.createdAt);
      });
  }

  private async handleHttp(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", this.origin);
    try {
      if (url.pathname === "/external-mcp" || request.headers["x-cadground-external-mcp-token"] !== undefined) {
        if ((url.searchParams.get("workspace") ?? DEFAULT_WORKSPACE_ID) !== DEFAULT_WORKSPACE_ID) {
          this.sendJson(response, 403, { ok: false, error: "External MCP is bound to the default project workspace." });
          return;
        }
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers":
              "Content-Type, Idempotency-Key, X-CADground-Protocol-Version, X-CADground-Filename, X-CADground-Max-Preview-Points, X-CADground-Point-Count, X-CADground-Source-Point-Count, X-CADground-Eligible-Point-Count, X-CADground-Spatial-Volume",
        });
        response.end();
        return;
      }
      const localProject = /^\/_local\/workspaces\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (localProject) {
        if (process.env.CADGROUND_LOCAL_MODE !== '1' || !process.env.CADGROUND_LOCAL_MANAGEMENT_TOKEN ||
            request.headers.authorization !== 'Bearer ' + process.env.CADGROUND_LOCAL_MANAGEMENT_TOKEN || request.headers.origin || request.method !== 'POST') {
          this.sendJson(response, 403, { error: 'Local management access required.' }); return;
        }
        const id = localProject[1]!;
        const body = await this.readJson<{action: string; name: string}>(request);
        if (!['create', 'pause', 'resume', 'delete'].includes(body.action)) throw new Error('Unknown local project action.');
        if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > MAX_WORKSPACE_NAME_LENGTH) throw new Error('Invalid local project name.');
        if (body.action === 'pause' || body.action === 'delete') {
          this.pausedWorkspaces.add(id);
          const existing = this.workspaces.get(id);
          if (existing) { await existing.ready; await existing.session.stopManaged(); this.workspaces.delete(id); }
          if (body.action === 'delete') {
            if (!this.workspaceStateRoot) throw new Error('Local project root is required.');
            await rm(resolve(this.workspaceStateRoot, id), { recursive: true, force: true });
          }
        } else {
          this.pausedWorkspaces.delete(id);
          await this.ensureWorkspace(id, body.name).ready;
        }
        this.sendJson(response, 200, { ok: true }); return;
      }
      if (url.pathname === "/workspaces") {
        await this.handleWorkspaceDirectory(request, response);
        return;
      }
      const workspace = this.ensureWorkspace(
        normalizeWorkspaceId(url.searchParams.get("workspace")),
      );
      await workspace.ready;
      await workspace.session.handleManagedHttp(request, response);
    } catch (error) {
      this.sendJson(response, 400, {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Workspace request failed.",
      });
    }
  }

  private async handleWorkspaceDirectory(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (request.method === "GET") {
      this.sendJson(response, 200, {
        ok: true,
        workspaces: this.workspaceSummaries(),
      });
      return;
    }
    if (request.method !== "POST") {
      this.sendJson(response, 405, {
        ok: false,
        error: "Method not allowed.",
      });
      return;
    }
    if (!this.isAllowedBrowserOrigin(request)) {
      this.sendJson(response, 403, {
        ok: false,
        error: "Workspaces may only be created from localhost.",
      });
      return;
    }
    const body = await this.readJson<{
      name?: unknown;
    }>(request);
    if (
      body.name !== undefined &&
      typeof body.name !== "string"
    ) {
      throw new Error("Workspace name must be text.");
    }
    const requestedName = body.name?.trim() || "New workspace";
    if (requestedName.length > MAX_WORKSPACE_NAME_LENGTH) {
      throw new Error(
        `Workspace names cannot exceed ${MAX_WORKSPACE_NAME_LENGTH} characters.`,
      );
    }
    const base =
      requestedName
        .normalize("NFKD")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "workspace";
    let id = normalizeWorkspaceId(base);
    if (this.workspaces.has(id)) {
      id = normalizeWorkspaceId(
        `${base.slice(0, 48)}-${randomUUID().slice(0, 6)}`,
      );
    }
    const workspace = this.ensureWorkspace(id, requestedName);
    await workspace.ready;
    const summary = this.workspaceSummaries().find(
      (candidate) => candidate.id === workspace.id,
    )!;
    this.sendJson(response, 201, {
      ok: true,
      workspace: summary,
    });
  }

  private async restorePersistedWorkspaces(): Promise<void> {
    if (!this.workspaceStateRoot) {
      return;
    }
    await mkdir(this.workspaceStateRoot, { recursive: true });
    const stateDirectories = await readdir(
      this.workspaceStateRoot,
      { withFileTypes: true },
    );
    for (const stateDirectory of stateDirectories) {
      if (!stateDirectory.isDirectory()) {
        continue;
      }
      const id = normalizeWorkspaceId(stateDirectory.name);
      const metadataPath = resolve(
        this.workspaceStateRoot,
        id,
        "workspace.json",
      );
      try {
        const metadata = this.parseWorkspaceMetadata(
          await readFile(metadataPath, "utf8"),
        );
        if (metadata.id !== id) {
          throw new Error(
            `Workspace metadata ID ${metadata.id} does not match directory ${id}.`,
          );
        }
        this.ensureWorkspace(
          metadata.id,
          metadata.name,
          metadata.createdAt,
        );
        continue;
      } catch (error) {
        if (!this.isMissingPath(error)) {
          throw error;
        }
      }

      let scenePath = resolve(
        this.workspaceStateRoot,
        id,
        "scene",
        "latest.json",
      );
      let sceneStat: Stats | undefined;
      try {
        sceneStat = await stat(scenePath);
      } catch (error) {
        if (!this.isMissingPath(error)) {
          throw error;
        }
        const scenesRoot = resolve(
          this.workspaceStateRoot,
          id,
          "scenes",
        );
        let sceneDirectories;
        try {
          sceneDirectories = await readdir(scenesRoot, {
            withFileTypes: true,
          });
        } catch (scenesError) {
          if (this.isMissingPath(scenesError)) {
            continue;
          }
          throw scenesError;
        }
        let recoveredScene:
          | { path: string; details: Stats }
          | undefined;
        for (const sceneDirectory of sceneDirectories) {
          if (!sceneDirectory.isDirectory()) {
            continue;
          }
          for (const filename of ["latest.json", "previous.json", "latest.json.gz", "previous.json.gz"]) {
            const candidatePath = resolve(
              scenesRoot,
              sceneDirectory.name,
              "scene",
              filename,
            );
            let candidateStat;
            try {
              candidateStat = await stat(candidatePath);
            } catch (sceneError) {
              if (this.isMissingPath(sceneError)) {
                continue;
              }
              throw sceneError;
            }
            if (
              candidateStat.isFile() &&
              (!recoveredScene ||
                candidateStat.mtimeMs > recoveredScene.details.mtimeMs)
            ) {
              recoveredScene = {
                path: candidatePath,
                details: candidateStat,
              };
            }
          }
        }
        if (!recoveredScene) {
          continue;
        }
        scenePath = recoveredScene.path;
        sceneStat = recoveredScene.details;
      }
      if (!sceneStat || !sceneStat.isFile()) {
        continue;
      }
      this.ensureWorkspace(
        id,
        undefined,
        sceneStat.mtime.toISOString(),
      );
      console.log(
        `[CADground workspace directory] recovered ${id} from ${scenePath}.`,
      );
    }
  }

  private async persistWorkspaceMetadata(
    metadata: PersistedWorkspaceMetadata,
  ): Promise<void> {
    if (!this.workspaceStateRoot) {
      return;
    }
    const workspaceDirectory = resolve(
      this.workspaceStateRoot,
      metadata.id,
    );
    const metadataPath = resolve(
      workspaceDirectory,
      "workspace.json",
    );
    const temporaryPath = resolve(
      workspaceDirectory,
      `.workspace-${randomUUID()}.tmp`,
    );
    await mkdir(workspaceDirectory, { recursive: true });
    try {
      await stat(metadataPath);
      return;
    } catch (error) {
      if (!this.isMissingPath(error)) {
        throw error;
      }
    }
    try {
      await writeFile(
        temporaryPath,
        `${JSON.stringify(metadata, null, 2)}\n`,
        "utf8",
      );
      await rename(temporaryPath, metadataPath);
    } catch (error) {
      try {
        await unlink(temporaryPath);
      } catch (cleanupError) {
        if (!this.isMissingPath(cleanupError)) {
          console.error(
            `[CADground workspace ${metadata.id}] Could not remove failed metadata temporary file ${temporaryPath}.`,
            cleanupError,
          );
        }
      }
      throw error;
    }
  }

  private parseWorkspaceMetadata(
    contents: string,
  ): PersistedWorkspaceMetadata {
    const metadata = JSON.parse(
      contents,
    ) as Partial<PersistedWorkspaceMetadata>;
    if (
      metadata.format !== "cadground-workspace" ||
      metadata.version !== 1 ||
      typeof metadata.id !== "string" ||
      typeof metadata.name !== "string" ||
      typeof metadata.createdAt !== "string" ||
      metadata.name.trim().length === 0 ||
      metadata.name.length > MAX_WORKSPACE_NAME_LENGTH ||
      Number.isNaN(Date.parse(metadata.createdAt))
    ) {
      throw new Error("Invalid CADground workspace metadata.");
    }
    const id = normalizeWorkspaceId(metadata.id);
    if (id !== metadata.id) {
      throw new Error(
        `Invalid CADground workspace metadata ID ${metadata.id}.`,
      );
    }
    return {
      format: "cadground-workspace",
      version: 1,
      id,
      name: metadata.name,
      createdAt: metadata.createdAt,
    };
  }

  private isMissingPath(error: unknown): boolean {
    return (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    );
  }

  private readJson<T>(request: IncomingMessage): Promise<T> {
    return new Promise<T>((resolveRead, rejectRead) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      request.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_REQUEST_BYTES) {
          rejectRead(new Error("Workspace request is too large."));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => {
        try {
          resolveRead(
            chunks.length === 0
              ? ({} as T)
              : (JSON.parse(
                  Buffer.concat(chunks).toString("utf8"),
                ) as T),
          );
        } catch {
          rejectRead(new Error("Request body must be valid JSON."));
        }
      });
      request.on("error", rejectRead);
    });
  }

  private isAllowedBrowserOrigin(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (!origin) {
      return true;
    }
    try {
      const hostname = new URL(origin).hostname;
      return (
        hostname === "127.0.0.1" ||
        hostname === "localhost" ||
        hostname === "[::1]"
      );
    } catch {
      return false;
    }
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    body: unknown,
  ): void {
    if (response.headersSent) {
      return;
    }
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    response.end(JSON.stringify(body));
  }
}
