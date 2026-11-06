import { WebSocket } from "ws";

const RECONNECT_GRACE_MS = 5_000;
const HEARTBEAT_MS = 10_000;

interface Viewer {
  sceneKey: string;
  alive: boolean;
  onPong: () => void;
  onClose: () => void;
}

/** Free tasks need a live renderer. Native pong also works in hidden browser tabs. */
export class FreeBrowserPresence {
  private readonly viewers = new Map<WebSocket, Viewer>();
  private readonly disconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly stopping = new Set<string>();
  private readonly stopFailures = new Map<string, Error>();
  private readonly generations = new Map<string, number>();
  private readonly heartbeat: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly interrupt: (sceneKey: string) => Promise<void>) {
    this.heartbeat = setInterval(() => {
      for (const [socket, viewer] of this.viewers) {
        if (!viewer.alive || socket.readyState !== WebSocket.OPEN) {
          this.forget(socket);
          socket.terminate();
        } else {
          viewer.alive = false;
          socket.ping();
        }
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  observe(socket: WebSocket, sceneKey: string): void {
    if (this.stopped || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const existing = this.viewers.get(socket);
    if (existing?.sceneKey === sceneKey) {
      return;
    }
    if (existing) {
      this.forget(socket);
    }
    const viewer: Viewer = {
      sceneKey,
      alive: true,
      onPong: () => {
        viewer.alive = true;
      },
      onClose: () => this.forget(socket),
    };
    this.viewers.set(socket, viewer);
    socket.on("pong", viewer.onPong);
    socket.once("close", viewer.onClose);
    clearTimeout(this.disconnectTimers.get(sceneKey));
    this.disconnectTimers.delete(sceneKey);
  }

  generation(sceneKey: string): number {
    return this.generations.get(sceneKey) ?? 0;
  }

  assertConnected(sceneKey: string, generation = this.generation(sceneKey)): void {
    if (generation !== this.generation(sceneKey)) {
      throw new Error("The Free editor disconnected while the AI request was starting. Send a new message to continue.");
    }
    if (this.stopped || !this.hasViewer(sceneKey)) {
      throw new Error("Keep this Free project's editor open to start an AI task.");
    }
    const failure = this.stopFailures.get(sceneKey);
    if (failure) {
      throw failure;
    }
    if (this.stopping.has(sceneKey)) {
      throw new Error("The previous Free AI task is stopping after the editor disconnected. Please try again in a moment.");
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.heartbeat);
    for (const timer of this.disconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.disconnectTimers.clear();
    for (const [socket, viewer] of this.viewers) {
      socket.off("pong", viewer.onPong);
      socket.off("close", viewer.onClose);
    }
    this.viewers.clear();
  }

  private hasViewer(sceneKey: string): boolean {
    return [...this.viewers].some(([socket, viewer]) =>
      viewer.sceneKey === sceneKey && socket.readyState === WebSocket.OPEN);
  }

  private forget(socket: WebSocket): void {
    const viewer = this.viewers.get(socket);
    if (!viewer) {
      return;
    }
    this.viewers.delete(socket);
    socket.off("pong", viewer.onPong);
    socket.off("close", viewer.onClose);
    const { sceneKey } = viewer;
    if (this.stopped || this.hasViewer(sceneKey) || this.disconnectTimers.has(sceneKey)) {
      return;
    }
    const timer = setTimeout(() => {
      this.disconnectTimers.delete(sceneKey);
      if (this.stopped || this.hasViewer(sceneKey) || this.stopping.has(sceneKey)) {
        return;
      }
      this.generations.set(sceneKey, this.generation(sceneKey) + 1);
      this.stopping.add(sceneKey);
      void this.interrupt(sceneKey).catch((error: unknown) => {
        const failure = new Error("CADground could not confirm that the previous Free AI task stopped. The editor service needs attention before another task can start.", { cause: error });
        this.stopFailures.set(sceneKey, failure);
        console.error(`[CADground Free AI] Could not stop disconnected scene ${sceneKey}.`, error);
      }).finally(() => this.stopping.delete(sceneKey));
    }, RECONNECT_GRACE_MS);
    timer.unref();
    this.disconnectTimers.set(sceneKey, timer);
  }
}
