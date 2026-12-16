export interface CodexThreadStatus {
  type: "notLoaded" | "idle" | "systemError" | "active";
  activeFlags?: string[];
}

export interface CodexUserInput {
  type: string;
  text?: string;
  path?: string;
  url?: string;
  name?: string;
}

export type CodexTurnInput =
  | {
      type: "text";
      text: string;
      text_elements: [];
    }
  | {
      type: "localImage";
      path: string;
    };

export interface CodexThreadItem {
  type: string;
  id?: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  text?: string;
  phase?: string | null;
  content?: CodexUserInput[] | string[] | null;
  summary?: string[];
  command?: string;
  cwd?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  changes?: unknown[];
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

export interface CodexTurn {
  interruptionReason?: string;
  id: string;
  items: CodexThreadItem[];
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error: unknown;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
}

export interface CodexThread {
  questions?: import("./ChatQuestions").ChatQuestion[];
  settings?: import("./chatProviders").ChatSettings;
  id: string;
  preview: string;
  name: string | null;
  cwd: string;
  source: unknown;
  threadSource: string | null;
  createdAt: number;
  updatedAt: number;
  status: CodexThreadStatus;
  turns: CodexTurn[];
}

export interface CodexThreadList {
  data: CodexThread[];
  nextCursor: string | null;
}

export type CodexRequestId = string | number;

export type CodexStreamEvent =
  | {
      kind: "status";
      status: "connecting" | "ready" | "stopped" | "error";
      message?: string;
    }
  | {
      kind: "notification";
      method: string;
      params: Record<string, unknown>;
      emittedAtMs?: number;
    }
  | {
      kind: "request";
      requestId: CodexRequestId;
      method: string;
      params: Record<string, unknown>;
    };
