import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexConversationService } from "./CodexConversationService";
import type { ChatSettings } from "./chatProviders";
import type { CodexStreamEvent } from "./types";

const SERVER = String.raw`
const lines = require('node:readline').createInterface({input:process.stdin});
const send = value => process.stdout.write(JSON.stringify(value)+'\n');
const notify = (method, params) => send({method,params});
const models = [
 {model:'backup',displayName:'Backup',isDefault:false,defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]},
 {model:'recommended',displayName:'Recommended',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}]},
];
if(scenario==='astra') {
 models.push({model:'gpt-6.3-astra',displayName:'Astra 6.3',isDefault:false,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]});
}
const thread = {id:'local-thread',preview:'',name:null,cwd:process.cwd(),source:'appServer',threadSource:null,
 createdAt:1,updatedAt:1,status:{type:'idle'},turns:[]};
lines.on('line', line => {
 const {id,method,params={}}=JSON.parse(line);
 const reply = result => send({id,result});
 if(method==='initialize') return reply({userAgent:'fixture'});
 if(method==='model/list') return reply({data:params.cursor?models.slice(1):[models[0]],nextCursor:params.cursor?null:'next'});
 if(method==='config/read') return reply({config:scenario==='configured'||scenario==='astra'?{model:'recommended',model_reasoning_effort:'low'}:{model:'unavailable-config',model_reasoning_effort:'ultra'}});
 if(method==='account/read') return reply({account:{type:'chatgpt',email:scenario==='account-switch'&&thread.turns.length>=2?'new@example.invalid':'fixture@example.invalid'}});
 if(method==='thread/start') {thread.source=params;return reply({thread});}
 if(method==='thread/read'||method==='thread/resume') return reply({thread});
 if(method==='thread/inject_items') return reply({});
 if(method==='thread/backgroundTerminals/list') return reply({data:[],nextCursor:null});
 if(method==='turn/start') {
  const turn={id:'turn-'+(thread.turns.length+1),status:'inProgress',error:null,startedAt:1,completedAt:null,durationMs:null,
   items:[{type:'userMessage',id:'user-'+thread.turns.length,content:params.input,arguments:{model:params.model,effort:params.effort}}]};
  thread.turns.push(turn);
  notify('turn/started',{threadId:thread.id,turn});
  const finish = () => {
   if(scenario==='after-tool') {
    const item={type:'mcpToolCall',id:'measurement',tool:'measure',status:'completed'};
    turn.items.push(item);notify('item/completed',{threadId:thread.id,turnId:turn.id,item});
   }
   const rejected=scenario==='all' || scenario==='after-tool' || (scenario!=='success' && params.model==='recommended');
   if(rejected) {
    turn.status='failed';
    turn.error={message:scenario==='network'?'Connection timed out':JSON.stringify({error:{code:'model_not_found',message:'The model is not supported for this login'}})};
   } else {
    const item={type:'agentMessage',id:'reply-'+turn.id,text:'Scene inspected.'};turn.items.push(item);
    notify('item/completed',{threadId:thread.id,turnId:turn.id,item});turn.status='completed';
   }
   turn.completedAt=2;notify('turn/completed',{threadId:thread.id,turn});
  };
  if(early) {finish();reply({turn});} else {reply({turn});setTimeout(finish,15);}
  return;
 }
 if(method==='turn/interrupt') {
  const turn=thread.turns.find(t=>t.id===params.turnId);turn.status='interrupted';
  notify('turn/completed',{threadId:thread.id,turn});return reply({});
 }
});
`;

let directory: string;
let service: CodexConversationService | undefined;
let events: CodexStreamEvent[];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "cadground-model-selection-"));
  const config = join(directory, "chat.json");
  await writeFile(config, "{}");
  vi.stubEnv("CADGROUND_LOCAL_MODE", "1");
  vi.stubEnv("CADGROUND_LOCAL_CHAT_CONFIG", config);
  events = [];
});
afterEach(async () => {
  await service?.stop();
  service = undefined;
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
function create(scenario = "success", early = false) {
  service = new CodexConversationService({ cwd: directory, mcpRoot: process.cwd(), workspaceId: "models",
    sceneId: "demo", sceneKey: "builtin:demo", projectRoot: directory, taskStatePath: join(directory, "tasks.json"),
    launch: (_command, _args, options) => spawn(process.execPath,
      ["-e", `const scenario=${JSON.stringify(scenario)},early=${early};${SERVER}`], options) });
  service.subscribe(event => events.push(structuredClone(event)));
  return service;
}
async function send(settings: ChatSettings = { modelMode: "auto" }) {
  const thread = await service!.startThread(settings);
  const turn = await service!.startTurn(thread.id, "Measure the roof", [], undefined, settings);
  return { thread, turn };
}
async function finished() {
  await vi.waitFor(() => expect(events.some(event => event.kind === "notification" && event.method === "turn/completed")).toBe(true));
  return service!.readThread("local-thread");
}

describe("local automatic model selection", () => {
  it("uses the external Claude ACP connector inside the existing chat service", async () => {
    await writeFile(join(directory, "chat.json"), JSON.stringify({ providers: {
      claude: { command: process.execPath, args: [resolve("tests/acp-agent.fixture.mjs")] },
    } }));
    service = new CodexConversationService({ provider: "claude", cwd: directory, mcpRoot: process.cwd(),
      workspaceId: "models", sceneId: "demo", sceneKey: "builtin:demo", projectRoot: directory,
      taskStatePath: join(directory, "claude", "tasks.json"), launch: spawn });
    service.subscribe(event => events.push(structuredClone(event)));
    const { thread } = await send();
    await vi.waitFor(() => expect(events.some(event => event.kind === "notification" && event.method === "turn/completed")).toBe(true));
    const saved = await service.readThread(thread.id);
    expect(saved.source).toBe("claude");
    expect(saved.turns[0]).toMatchObject({ status: "completed", error: null });
    expect(saved.turns[0]!.items).toContainEqual(expect.objectContaining({ type: "agentMessage", text: "Scene inspected." }));
  });

  it("defaults to Astra 6.3 over the harness's configured and advertised default", async () => {
    const client = create("astra");
    expect(await client.modelOptions()).toMatchObject({ defaultModel: "gpt-6.3-astra", model: "gpt-6.3-astra", effort: "high" });
    const { thread } = await send();
    expect(thread.source).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });
    const saved = await finished();
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]!.items[0]!.arguments).toEqual({ model: "gpt-6.3-astra", effort: "high" });
  });

  it.each(["configuration", "dropdown"])("honors an explicit %s model when Astra 6.3 is available", async choice => {
    if (choice === "configuration") {
      await writeFile(join(directory, "chat.json"), JSON.stringify({ providers: { codex: { model: "backup" } } }));
    }
    create("astra");
    await send(choice === "dropdown" ? { model: "backup" } : { modelMode: "auto" });
    const saved = await finished();
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]!.items[0]!.arguments).toEqual({ model: "backup", effort: "low" });
  });

  it("uses an available harness configuration and thinking effort when Astra 6.3 is unavailable", async () => {
    const client = create("configured");
    const thread = await client.startThread({ modelMode: "auto" });
    expect(thread.source).toMatchObject({ model: "recommended", effort: "low" });
  });

  it("uses the advertised default across catalog pages instead of an unavailable configured model", async () => {
    const client = create();
    const options = await client.modelOptions();
    expect(options).toMatchObject({ defaultModel: "recommended", model: "recommended", effort: "medium", warning: expect.stringContaining("gpt-6.3-astra") });
    expect(options.models.map(model => model.value)).toEqual(["backup", "recommended"]);
    const { thread } = await send();
    expect(thread.source).toMatchObject({ model: "recommended", effort: "medium" });
    const saved = await finished();
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]!.items[0]!.arguments).toEqual({ model: "recommended", effort: "medium" });
  });

  it.each([false, true])("retries one rejected automatic model, including completion before the RPC response (%s)", async early => {
    create("reject-first", early);
    const { turn } = await send();
    expect(turn.status).not.toBe("failed");
    const saved = await finished();
    expect(saved.turns.map(turn => turn.items[0]!.arguments)).toEqual([
      { model: "recommended", effort: "medium" }, { model: "backup", effort: "low" },
    ]);
    expect(saved.turns.map(turn => turn.status)).toEqual(["failed", "completed"]);
    expect(await service!.modelOptions()).toMatchObject({ defaultModel: "backup" });
    expect(events).toContainEqual(expect.objectContaining({ method: "cadground/modelSelected", params: {
      threadId: "local-thread", model: "backup", message: expect.stringContaining("Retrying with backup"),
    } }));
    expect(service!.hasActiveTurns).toBe(false);
  });

  it("stops after two rejected models and retains the original input", async () => {
    create("all");
    const { turn } = await send();
    expect(turn.status).toBe("failed");
    const saved = await finished();
    expect(saved.turns).toHaveLength(2);
    expect(saved.turns[1]!.items[0]!.content).toEqual([{ type: "text", text: "Measure the roof", text_elements: [] }]);
  });

  it("forgets rejected models when the signed-in account changes", async () => {
    create("account-switch");
    await send();
    await finished();
    expect(await service!.modelOptions()).toMatchObject({ defaultModel: "recommended" });
  });

  it("honors Stop while preparing the replacement model", async () => {
    const client = create("reject-first");
    let stopped: Promise<void> | undefined;
    client.subscribe(event => {
      if (event.kind === "notification" && event.method === "cadground/modelSelected" && event.params.model === "backup") {
        stopped = client.interruptTurn("local-thread", "turn-1");
      }
    });
    await expect(send()).rejects.toThrow("stopped");
    await stopped;
    expect((await client.readThread("local-thread")).turns).toHaveLength(1);
  });

  it.each(["network", "after-tool"])("does not retry a %s failure", async scenario => {
    create(scenario);
    await send();
    const saved = await finished();
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]!.status).toBe("failed");
  });

  it("validates manual choices, permits explicit custom IDs and never replaces a manual choice", async () => {
    const client = create("all");
    await expect(client.startThread({ model: "unknown" })).rejects.toThrow("Choose Automatic");
    await send({ model: "unknown", modelMode: "custom" });
    const saved = await finished();
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]!.items[0]!.arguments).toMatchObject({ model: "unknown" });
  });
});
