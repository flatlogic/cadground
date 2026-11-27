import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CodexThread, CodexTurn, CodexTurnInput } from "./types";
import type { ChatSettings } from "./chatProviders";

type Reply = { thread?: CodexThread; turn?: CodexTurn };
export class ChatSubmissionConflict extends Error {}
interface Submission {
  id: string;
  signature: string;
  threadId: string;
  input: CodexTurnInput[];
  createdAt: number;
  turnId?: string;
  // New legacy Codex threads can have an empty rollout file on an early crash.
  thread?: CodexThread;
}

// Keep only the user's input and provider identifiers. Codex owns all model output.
export class ChatSubmissions {
  private readonly records = new Map<string, Submission>();
  private readonly pending = new Map<string, { signature: string; reply: Promise<Reply> }>();

  constructor(private readonly directory?: string) {
    if (directory && existsSync(directory)) {
      for (const file of readdirSync(directory).filter(name => name.endsWith(".json"))) {
        const record: Submission = JSON.parse(readFileSync(join(directory, file), "utf8"));
        if (file !== record.id + ".json" || !record.threadId || !Array.isArray(record.input)) {
          throw new Error("Invalid saved CADground chat submission: " + file);
        }
        this.records.set(record.id, record);
      }
    }
  }

  private save(record: Submission, first: boolean): void {
    if (this.directory) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const file = join(this.directory, record.id + ".json");
      const tmp = file + "." + randomUUID() + ".tmp";
      writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
      if (first) {
        // Two Hub processes must never dispatch the same request.
        try {
          linkSync(tmp, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new ChatSubmissionConflict("This submission is already being processed. Refresh the conversation.");
          }
          throw error;
        } finally {
          unlinkSync(tmp);
        }
      } else {
        renameSync(tmp, file);
      }
    }
    this.records.set(record.id, record);
  }

  async run(id: string, target: string | null, message: string | undefined, images: string[],
    readThread: (id: string) => Promise<CodexThread>,
    send: (beforeDispatch: (threadId: string, input: CodexTurnInput[]) => void) => Promise<Reply>, settings: ChatSettings = {}): Promise<Reply> {
    const parts: unknown[] = [target, message, images];
    if (settings.model || settings.effort || settings.modelMode) {
      const selection = [settings.model, settings.effort];
      if (settings.modelMode) selection.push(settings.modelMode);
      parts.push(selection);
    }
    const signature = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    const pending = this.pending.get(id);
    let saved = this.records.get(id);
    if (this.directory && !saved?.turnId) {
      const file = join(this.directory, id + ".json");
      if (existsSync(file)) {
        saved = JSON.parse(readFileSync(file, "utf8")) as Submission;
        this.records.set(id, saved);
      }
    }
    if ((pending && pending.signature !== signature) || (saved && saved.signature !== signature)) {
      throw new ChatSubmissionConflict("This chat request ID has already been used for a different message.");
    }
    if (pending) return pending.reply;
    if (saved) {
      if (!saved.turnId) throw new ChatSubmissionConflict("The previous submission could not be confirmed. Reopen the conversation before continuing.");
      const thread = await readThread(saved.threadId);
      const turn = thread.turns.find(t => t.id === saved.turnId);
      if (!turn) throw new Error("The saved AI turn is unavailable.");
      return target ? { turn } : { thread, turn };
    }
    const reply = send((threadId, input) => this.save({ id, threadId, signature, input, createdAt: Date.now() }, true)).then(result => {
      const record = this.records.get(id);
      if (result.turn) {
        if (!record) throw new Error("Missing saved input for accepted turn");
        this.save({ ...record, turnId: result.turn.id, ...(result.thread && {
          thread: { ...result.thread, preview: message || result.thread.preview, turns: [], status: { type: "idle" } },
        }) }, false);
      }
      return result;
    });
    this.pending.set(id, { signature, reply });
    try {
      return await reply;
    } finally {
      this.pending.delete(id);
    }
  }

  /** Server-only recovery of a confirmed submission; this never dispatches. */
  lookup(id: string): { threadId: string; turnId?: string } | undefined {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error("A canonical submission UUID is required.");
    let record = this.records.get(id);
    if (this.directory) {
      const file = join(this.directory, id + ".json");
      if (existsSync(file)) record = JSON.parse(readFileSync(file, "utf8")) as Submission;
    }
    return record && { threadId: record.threadId, turnId: record.turnId };
  }

  recoverableThreads(): CodexThread[] {
    return [...this.records.values()].flatMap(record => record.thread ? [record.thread] : []);
  }

  forgetListing(threadId: string): void {
    for (const record of this.records.values()) {
      if (record.thread?.id === threadId) {
        const { thread: _header, ...rest } = record;
        this.save(rest, false);
      }
    }
  }

  restore(thread: CodexThread, activeTurn?: string): CodexThread {
    const turns = [...(thread.turns ?? [])];
    for (const r of this.records.values()) {
      if (r.threadId !== thread.id || !r.turnId) continue;
      const index = turns.findIndex(t => t.id === r.turnId);
      const item = { type: "userMessage", id: "submission-" + r.id, content: r.input };
      if (index >= 0) {
        const turn = turns[index]!;
        if (r.thread && turn.status === "completed" && turn.items.some(i => i.type === "userMessage" && i.content?.length)) {
          this.forgetListing(thread.id);
        }
        if (!turn.items.some(i => i.type === "userMessage" && i.content?.length)) {
          turns[index] = { ...turn, items: [item, ...turn.items.filter(i => i.type !== "userMessage")] };
        }
      } else {
        const running = activeTurn === r.turnId;
        turns.push({ id: r.turnId, items: [item], status: running ? "inProgress" : "interrupted",
          error: null, startedAt: r.createdAt / 1000, completedAt: null, durationMs: null,
          ...(!running && { interruptionReason: "Your message was saved. The provider has no history for this turn. Check the project before continuing." }) });
      }
    }
    return { ...thread, turns };
  }
}
