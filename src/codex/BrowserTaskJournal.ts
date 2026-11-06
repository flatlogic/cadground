import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CodexThread, CodexTurn, CodexTurnInput } from "./types";

export const BROWSER_DISCONNECT_REASON = "CADground AI stopped because the Free editor disconnected. Send a message to continue.";
const RESTART_REASON = "CADground AI stopped when the editor service restarted. Send a message to continue.";

interface TaskIntent {
  id: string;
  threadId: string;
  turnId?: string;
  baseline: string[];
  inputHash: string;
  startedAt: number;
  stoppedAt?: number;
  reason?: string;
}

function fingerprint(input: unknown): string {
  const values = Array.isArray(input) ? input.map((value) => {
    if (typeof value?.text === "string") {
      return { text: value.text };
    }
    if (typeof value?.path === "string") {
      return { path: value.path };
    }
    return value;
  }) : input;
  return createHash("sha256").update(JSON.stringify(values) ?? "null").digest("hex");
}

// This application journal never edits Codex's own thread files or database.
export class BrowserTaskJournal {
  private readonly intents: TaskIntent[];

  constructor(private readonly path?: string, private readonly readOnly = false) {
    this.intents = [];
    if (!path) {
      return;
    }
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    const saved = JSON.parse(text) as { version: number; intents: TaskIntent[] };
    if (saved.version !== 1 || !Array.isArray(saved.intents) || saved.intents.some((intent) =>
      typeof intent.id !== "string" || typeof intent.threadId !== "string" ||
      !Array.isArray(intent.baseline) || !intent.baseline.every((id) => typeof id === "string") ||
      typeof intent.inputHash !== "string" || !Number.isFinite(intent.startedAt) ||
      (intent.turnId !== undefined && typeof intent.turnId !== "string") ||
      (intent.reason !== undefined && (typeof intent.reason !== "string" || !Number.isFinite(intent.stoppedAt))))) {
      throw new Error("The Free AI task journal is invalid.");
    }
    this.intents = saved.intents;
    for (const intent of this.intents) {
      if (!intent.reason) {
        intent.reason = RESTART_REASON;
        intent.stoppedAt = Date.now();
      }
    }
    this.save();
  }

  discardUnresolved(threadId: string): void {
    // An unresolved older intent must never claim a newly submitted message.
    for (let index = this.intents.length - 1; index >= 0; index--) {
      const previous = this.intents[index]!;
      if (previous.threadId === threadId && previous.reason && !previous.turnId) {
        this.intents.splice(index, 1);
      }
    }
  }

  begin(threadId: string, input: CodexTurnInput[], baseline: string[]): string {
    this.discardUnresolved(threadId);
    const intent: TaskIntent = {
      id: randomUUID(), threadId, baseline, inputHash: fingerprint(input), startedAt: Date.now(),
    };
    this.intents.push(intent);
    this.save();
    return intent.id;
  }

  bind(id: string, turnId: string): void {
    const intent = this.intents.find((entry) => entry.id === id);
    if (!intent) {
      return; // The turn can finish before turn/start returns.
    }
    if (intent.turnId && intent.turnId !== turnId) {
      throw new Error("Free AI task turn ownership changed.");
    }
    intent.turnId = turnId;
    intent.baseline = [];
    this.save();
  }

  complete(threadId: string, turn: CodexTurn): void {
    const index = this.intents.findIndex((intent) => intent.threadId === threadId && intent.turnId === turn.id);
    if (index < 0 || (this.intents[index]!.reason && turn.status === "interrupted")) {
      return;
    }
    this.intents.splice(index, 1);
    this.save();
  }

  hasInterrupted(threadId: string): boolean {
    return this.intents.some((intent) => intent.threadId === threadId && intent.reason !== undefined);
  }

  reason(threadId: string, turnId: string): string | undefined {
    return this.intents.find((intent) => intent.threadId === threadId && intent.turnId === turnId)?.reason;
  }

  interrupt(reason: string): void {
    for (const intent of this.intents) {
      if (!intent.reason) {
        intent.reason = reason;
        intent.stoppedAt = Date.now();
      }
    }
    this.save();
  }

  overlay(thread: CodexThread): CodexThread {
    let changed = false;
    const intents = this.intents.filter((intent) => intent.threadId === thread.id && intent.reason);
    const turns = (thread.turns ?? []).map((turn) => {
      let intent = intents.find((entry) => entry.turnId === turn.id);
      if (!intent && turn.status === "inProgress") {
        // Recover a lost start response only from the exact explicit input in
        // our request's lifetime. Older and later writers remain untouched.
        const startedAt = turn.startedAt == null ? undefined
          : turn.startedAt < 10_000_000_000 ? turn.startedAt * 1000 : turn.startedAt;
        const message = turn.items.find((item) => item.type === "userMessage");
        intent = intents.find((entry) => !entry.turnId &&
          !this.intents.some((other) => other.turnId === turn.id) &&
          !entry.baseline.includes(turn.id) && startedAt !== undefined &&
          startedAt >= entry.startedAt - 1000 && startedAt <= entry.stoppedAt! + 1000 &&
          fingerprint(message?.content) === entry.inputHash);
        if (intent) {
          intent.turnId = turn.id;
          intent.baseline = [];
          changed = true;
        }
      }
      if (intent && turn.status === "inProgress") {
        return {
          ...turn, status: "interrupted" as const, interruptionReason: intent.reason,
          completedAt: intent.stoppedAt === undefined ? null : intent.stoppedAt / 1000,
        };
      }
      if (intent && turn.status === "interrupted") {
        return { ...turn, interruptionReason: intent.reason };
      }
      return turn;
    });
    if (changed) {
      this.save();
    }
    const interrupted = turns.some((turn) => turn.interruptionReason !== undefined);
    const status = interrupted && thread.status?.type === "active" && !turns.some((turn) => turn.status === "inProgress")
      ? { type: "idle" as const } : thread.status;
    return { ...thread, turns, status };
  }

  private save(): void {
    if (!this.path || this.readOnly) {
      return;
    }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, intents: this.intents }), { mode: 0o600 });
    renameSync(temp, this.path);
  }
}
