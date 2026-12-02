import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const chatQuestionInput = z.object({
  question: z.string().trim().min(1).max(4000),
  options: z.array(z.string().trim().min(1).max(300)).max(6).default([]),
});

export interface ChatQuestion {
  id: string;
  threadId: string;
  turnId: string;
  question: string;
  options: string[];
  createdAt: number;
  updatedAt: number;
  answer?: string | null;
  delivery: "pending" | "queued" | "sending" | "delivered" | "failed";
  error?: string;
}

/** Questions outlive the tool call and the turn that asked them. */
export class ChatQuestions {
  private readonly records = new Map<string, ChatQuestion>();

  constructor(private readonly path?: string) {
    if (path && existsSync(path)) {
      const saved: ChatQuestion[] = JSON.parse(readFileSync(path, "utf8"));
      for (const question of saved) {
        if (!question.id || !question.threadId || !question.turnId || !question.question) {
          throw new Error("Invalid saved CADground question.");
        }
        // A restart is not proof that the harness received an in-flight answer.
        if (question.delivery === "sending") {
          question.delivery = "failed";
          question.error = "Answer delivery was interrupted. Retry to check the conversation and send it.";
          question.updatedAt = Math.max(Date.now(), question.updatedAt + 1);
        }
        this.records.set(question.id, question);
      }
    }
  }

  all(threadId?: string): ChatQuestion[] {
    return [...this.records.values()].filter(question => !threadId || question.threadId === threadId).map(question => structuredClone(question));
  }

  get(id: string): ChatQuestion | undefined {
    const question = this.records.get(id);
    return question && structuredClone(question);
  }

  create(threadId: string, turnId: string, input: unknown): ChatQuestion {
    const parsed = chatQuestionInput.parse(input);
    const duplicate = this.all(threadId).find(question => question.delivery === "pending" &&
      question.question === parsed.question && JSON.stringify(question.options) === JSON.stringify(parsed.options));
    if (duplicate) return duplicate;
    return this.save({ id: randomUUID(), threadId, turnId, ...parsed, createdAt: Date.now(), updatedAt: Date.now(), delivery: "pending" });
  }

  save(question: ChatQuestion): ChatQuestion {
    question = { ...question, updatedAt: Math.max(Date.now(), (this.records.get(question.id)?.updatedAt ?? 0) + 1) };
    const records = new Map(this.records);
    records.set(question.id, structuredClone(question));
    if (this.path) {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = this.path + ".tmp";
      writeFileSync(temporary, JSON.stringify([...records.values()]), { mode: 0o600, flush: true });
      renameSync(temporary, this.path);
    }
    this.records.set(question.id, structuredClone(question));
    return structuredClone(question);
  }

  answer(id: string, value: unknown): ChatQuestion {
    const question = this.get(id);
    if (!question) throw new Error("This question does not belong to this conversation's harness and scene.");
    const answer = z.union([z.string().trim().min(1).max(6000), z.null()]).parse(value);
    if (question.answer !== undefined && question.answer !== answer) {
      throw new Error("This question already has a different answer. Send a correction as a new message.");
    }
    if (question.answer !== undefined) return question;
    return this.save({ ...question, answer, delivery: "queued" });
  }

  message(id: string, threadId: string): string {
    const question = this.get(id);
    if (!question || question.threadId !== threadId || question.answer === undefined) {
      throw new Error("A saved answer in this conversation is required.");
    }
    return question.answer === null
      ? `I skipped your question: “${question.question}”. Continue with work that does not require this answer; do not treat skipping as approval or as selecting an option.`
      : `My answer to your question “${question.question}” is:\n${question.answer}`;
  }
}

export function chatQuestionInstructions(conversationId: string): string {
  return `When you need clarification, call the CADground MCP ask_question tool with conversation_id "${conversationId}" and a clear question, optionally with answer choices. Use this tool instead of leaving questions only in prose or using a blocking user-input tool. It displays a persistent question card and returns immediately, without a user answer. Continue independent work while the question is pending. Never invent an answer or treat the tool acknowledgement, a suggested choice, or elapsed time as the user's decision. The user's answer will arrive as another message in this same conversation. Do not repeatedly ask the same pending question. If all remaining work depends on the answer, explain that and finish the turn; the question remains available.`;
}
