import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatQuestions } from "./ChatQuestions";
import { CodexConversationService } from "./CodexConversationService";
import type { CodexStreamEvent } from "./types";

let directory: string;
const services: CodexConversationService[] = [];
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "cadground-questions-")); });
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.stop()));
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("persistent clarification questions", () => {
  it("retains unanswered and answered questions after restart and deduplicates repeated tool calls", () => {
    const path = join(directory, "questions.json");
    const questions = new ChatQuestions(path);
    const input = { question: "Which report units?", options: ["Metric", "Imperial", "Both"] };
    const question = questions.create("thread-a", "turn-a", input);
    expect(questions.create("thread-a", "turn-a", input).id).toBe(question.id);
    expect(new ChatQuestions(path).all("thread-a")).toEqual([question]);
    const answered = questions.answer(question.id, "Both, with metric first");
    expect(answered.updatedAt).toBeGreaterThan(question.updatedAt);
    expect(new ChatQuestions(path).get(question.id)).toEqual(answered);
    expect(questions.answer(question.id, "Both, with metric first")).toEqual(answered);
    expect(() => questions.answer(question.id, "Imperial")).toThrow("different answer");
    expect(() => questions.message(question.id, "thread-b")).toThrow("this conversation");
  });

  it("never turns skipping into an answer or approval, and validates empty inputs", () => {
    const questions = new ChatQuestions();
    const question = questions.create("thread-a", "turn-a", { question: "Which units?" });
    expect(question.answer).toBeUndefined();
    expect(() => questions.answer(question.id, "   ")).toThrow();
    questions.answer(question.id, null);
    expect(questions.message(question.id, "thread-a")).toContain("do not treat skipping as approval");
    expect(() => questions.create("a", "b", { question: "" })).toThrow();
  });

  it("requires reconciliation after a process dies while delivering an answer", () => {
    const path = join(directory, "questions.json");
    const questions = new ChatQuestions(path);
    const question = questions.create("a", "b", { question: "Which units?" });
    const sending = questions.save({ ...question, answer: "Metric", delivery: "sending" });
    const recovered = new ChatQuestions(path).get(question.id)!;
    expect(recovered).toMatchObject({ answer: "Metric", delivery: "failed" });
    expect(recovered.updatedAt).toBeGreaterThan(sending.updatedAt);
  });
});

describe("clarification delivery through every supported harness", () => {
  it.each(["claude", "kimi", "opencode", "hermes"] as const)("keeps %s working and delivers its queued answer in the same native session", async provider => {
    const config = join(directory, "chat.json");
    await writeFile(config, JSON.stringify({ providers: { [provider]: { command: process.execPath, args: [resolve("tests/acp-agent.fixture.mjs")] } } }));
    vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
    vi.stubEnv("CADGROUND_LOCAL_CHAT_CONFIG", config);
    const service = new CodexConversationService({ provider, cwd: directory, mcpRoot: process.cwd(), workspaceId: "test",
      sceneId: "scan", sceneKey: "builtin:scan", projectRoot: directory, taskStatePath: join(directory, provider, "tasks.json"), launch: spawn });
    services.push(service);
    const events: CodexStreamEvent[] = [];
    service.subscribe(event => events.push(event));
    const thread = await service.startThread();
    await service.startTurn(thread.id, "question-demo");
    const { questionId } = service.askQuestion(thread.id, { question: "Which units?", options: ["Metric", "Imperial"] });
    expect(service.hasActiveTurns).toBe(true);
    const result = await service.answerQuestion(questionId, "Metric");
    expect(result).toMatchObject({ needsTurn: false, question: { delivery: "queued" } });
    expect(service.hasActiveTurns).toBe(true);
    await vi.waitFor(() => expect(service.questions.get(questionId)?.delivery).toBe("delivered"), { timeout: 5000 });
    await vi.waitFor(() => expect(service.hasActiveTurns).toBe(false));
    const native = JSON.parse(await readFile(join(directory, "native-session.json"), "utf8"));
    expect(native.prompts).toHaveLength(2);
    expect(native.prompts[0].some((item: { text: string }) => item.text.includes(`conversation_id "${provider}:${thread.id}"`))).toBe(true);
    expect(native.prompts[1].some((item: { text: string }) => item.text === service.questions.message(questionId, thread.id))).toBe(true);
    const restored = await service.readThread(thread.id);
    expect(restored.questions).toMatchObject([{ id: questionId, answer: "Metric", delivery: "delivered" }]);
    expect(restored.turns).toHaveLength(2);
    const replay: CodexStreamEvent[] = [];
    service.subscribe(event => replay.push(event))();
    expect(replay).toContainEqual(expect.objectContaining({ method: "cadground/question" }));
    expect(events.filter(event => event.kind === "notification" && event.method === "turn/completed")).toHaveLength(2);
    await service.answerQuestion(questionId, "Metric");
    expect((await service.readThread(thread.id)).turns).toHaveLength(2);
  });

  it("steers Codex exactly once while its task stays active; a late answer uses the normal next-turn path", async () => {
    vi.stubEnv("CADGROUND_LOCAL_MODE", "0");
    const code = String.raw`
      const {createInterface}=require('node:readline');
      let steers=0;
      const send=x=>process.stdout.write(JSON.stringify(x)+'\n');
      createInterface({input:process.stdin}).on('line',line=>{
        const {id,method,params}=JSON.parse(line);
        if(!method||method==='initialized')return;
        let result={};
        if(method==='thread/start')result={thread:{id:'question-thread',turns:[],status:{type:'idle'}}};
        if(method==='thread/read')result={thread:{id:params.threadId,turns:[]}};
        if(method==='turn/start')result={turn:{id:'running-turn',status:'inProgress',items:[],error:null}};
        if(method==='turn/steer') {steers++;send({method:'test/steer',params:{...params,steers}});result={turnId:params.expectedTurnId};}
        if(method==='thread/backgroundTerminals/list')result={data:[],nextCursor:null};
        if(method==='turn/interrupt')send({method:'turn/completed',params:{threadId:params.threadId,turn:{id:params.turnId,status:'interrupted',items:[],error:null}}});
        send({id,result});
      });`;
    const service = new CodexConversationService({ cwd: directory, mcpRoot: process.cwd(), workspaceId: "test", sceneId: "scan",
      sceneKey: "builtin:scan", projectRoot: directory, taskStatePath: join(directory, "tasks.json"),
      launch: (_command, _args, options) => spawn(process.execPath, ["-e", code], options) });
    services.push(service);
    const events: CodexStreamEvent[] = [];
    service.subscribe(event => events.push(event));
    const thread = await service.startThread();
    const turn = await service.startTurn(thread.id, "Inspect");
    const { questionId } = service.askQuestion(thread.id, { question: "Which units?" });
    await Promise.all([service.answerQuestion(questionId, "Metric"), service.answerQuestion(questionId, "Metric")]);
    expect(service.hasActiveTurns).toBe(true);
    expect(events.filter(event => event.kind === "notification" && event.method === "test/steer")).toHaveLength(1);
    await service.answerQuestion(questionId, "Metric");
    expect(events.filter(event => event.kind === "notification" && event.method === "test/steer")).toHaveLength(1);
    const second = service.askQuestion(thread.id, { question: "Which report format?" });
    await service.interruptTurn(thread.id, turn.id);
    expect(await service.answerQuestion(second.questionId, "PDF")).toMatchObject({ needsTurn: true, question: { delivery: "queued" } });
    expect(service.hasActiveTurns).toBe(false);
    expect(() => service.askQuestion("other-thread", { question: "Wrong conversation" })).toThrow("active CADground chat");
  });
});
