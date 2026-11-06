import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserTaskJournal } from "./BrowserTaskJournal";
import { CodexConversationService } from "./CodexConversationService";
import type { CodexStreamEvent } from "./types";

const FAKE = String.raw`
const fs = require('node:fs');
const input = require('node:readline').createInterface({input:process.stdin});
const send = m => process.stdout.write(JSON.stringify(m)+'\n');
const file = process.env.FIXTURE_TURNS;
function turns(){return JSON.parse(fs.readFileSync(file,'utf8'));}
input.on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')return send({id:m.id,result:{}});
 if(m.method==='thread/start')return send({id:m.id,result:{thread:{id:'owned',status:{type:'idle'},turns:[]}}});
 if(m.method==='thread/resume'||m.method==='thread/inject_items')return send({id:m.id,result:{}});
 if(m.method==='thread/backgroundTerminals/list')return send({id:m.id,result:{data:[],nextCursor:null}});
 if(m.method==='thread/list')return send({id:m.id,result:{data:[{id:'owned',status:{type:'active'}},{id:'foreign',turns:[{id:'foreign-turn',status:'inProgress',items:[]}]}],nextCursor:null}});
 if(m.method==='thread/read')return send({id:m.id,result:{thread:{id:m.params.threadId,status:{type:'active'},turns:m.params.threadId==='foreign'?[{id:'foreign-turn',status:'inProgress',items:[]}]:turns()}}});
 if(m.method==='turn/start'){
  const current=turns();const turn={id:'turn-'+(current.length+1),status:'inProgress',startedAt:Date.now(),items:[{type:'userMessage',content:m.params.input},{type:'agentMessage',text:'Saved partial work.'}]};
  current.push(turn);fs.writeFileSync(file,JSON.stringify(current));
  send({method:'test/turn-created',params:{turnId:turn.id}});
  if(process.env.FIXTURE_HANG_START==='1')return;
  send({method:'turn/started',params:{threadId:m.params.threadId,turn}});
  const response=structuredClone(turn);
  if(process.env.FIXTURE_COMPLETE_BEFORE_RESPONSE==='1'){
   turn.status='completed';fs.writeFileSync(file,JSON.stringify(current));
   send({method:'turn/completed',params:{threadId:m.params.threadId,turn}});
  }
  return send({id:m.id,result:{turn:response}});
 }
 if(m.method==='turn/interrupt'){
  if(process.env.FIXTURE_HANG_INTERRUPT==='1')return;
  if(process.env.FIXTURE_COMPLETE_ON_INTERRUPT==='1'){
   const current=turns();const turn=current.find(t=>t.id===m.params.turnId);turn.status='completed';
   fs.writeFileSync(file,JSON.stringify(current));send({method:'turn/completed',params:{threadId:m.params.threadId,turn}});
  } else {
   const current=turns();const turn=current.find(t=>t.id===m.params.turnId);turn.status='interrupted';
   fs.writeFileSync(file,JSON.stringify(current));send({method:'turn/completed',params:{threadId:m.params.threadId,turn}});
  }
  return send({id:m.id,result:{}});
 }
});
`;

const temporary: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const dir of temporary.splice(0)) await rm(dir,{recursive:true,force:true}); });
async function fixture(options: {hangStart?:boolean;hangInterrupt?:boolean;completeOnInterrupt?:boolean;completeBeforeResponse?:boolean} = {}) {
 const dir=await mkdtemp(join(tmpdir(),'cadground-free-turns-'));temporary.push(dir);
 const turns=join(dir,'fixture.json');await writeFile(turns,'[]');
 const events:CodexStreamEvent[]=[];
 const create=()=>new CodexConversationService({cwd:dir,mcpRoot:dir,workspaceId:'free',sceneId:'demo',sceneKey:'builtin:demo',projectRoot:dir,
  taskStatePath:join(dir,'data','browser-tasks.json'),model:'fake',reasoningEffort:'low',
  launch:(_command,_args,spawnOptions)=>spawn(process.execPath,['-e',FAKE],{...spawnOptions,env:{...spawnOptions.env,FIXTURE_TURNS:turns,
   FIXTURE_HANG_START:options.hangStart?'1':'0',FIXTURE_HANG_INTERRUPT:options.hangInterrupt?'1':'0',FIXTURE_COMPLETE_ON_INTERRUPT:options.completeOnInterrupt?'1':'0',FIXTURE_COMPLETE_BEFORE_RESPONSE:options.completeBeforeResponse?'1':'0'}})});
 const service=create();service.subscribe(e=>events.push(e));return {service,create,events,turns,dir};
}

describe('Free browser task interruption',()=>{
 it('persists a terminal reason, publishes it, permits a fresh message and never changes another writer',async()=>{
  const {service,create,events}=await fixture();
  try{
   await service.startTurn('owned','hello');
   await service.stopForBrowserDisconnect();
   expect(service.hasActiveTurns).toBe(false);
   expect(events).toContainEqual(expect.objectContaining({kind:'notification',method:'turn/completed',params:expect.objectContaining({turn:expect.objectContaining({id:'turn-1',status:'interrupted',interruptionReason:expect.stringContaining('Free editor')})})}));
   expect((await service.readThread('owned')).turns[0]).toMatchObject({status:'interrupted',interruptionReason:expect.any(String)});
   expect((await service.readThread('foreign')).turns[0]).toMatchObject({status:'inProgress'});
   await service.startTurn('owned','continue');
   expect(service.hasActiveTurns).toBe(true);
   await service.stopForBrowserDisconnect();
   const reopened=create();
   try {expect((await reopened.listThreads()).data[0]!.turns.map(t=>t.status)).toEqual(['interrupted','interrupted']);}
   finally {await reopened.stop();}
  }finally{await service.stop();}
 });
 it('counts pending turn starts, cancels before a start response and recovers its unknown turn ID',async()=>{
  const {service,create,events}=await fixture({hangStart:true});
  try{
   const starting=service.startTurn('owned','pending');
   const rejected=expect(starting).rejects.toThrow(/changed|stopped/);
   await vi.waitFor(()=>expect(events.some(e=>e.kind==='notification'&&e.method==='test/turn-created')).toBe(true));
   expect(service.hasActiveTurns).toBe(true);
   await service.stopForBrowserDisconnect();await rejected;
   const reopened=create();
   try{expect((await reopened.readThread('owned')).turns[0]).toMatchObject({id:'turn-1',status:'interrupted',interruptionReason:expect.any(String)});}
   finally{await reopened.stop();}
  }finally{await service.stop();}
 });
 it('preserves a pending first turn when continuing immediately after browser disconnect',async()=>{
  const options={hangStart:true};
  const {service,events}=await fixture(options);
  try{
   const thread=await service.startThread();
   const starting=service.startTurn(thread.id,'Create partial work');
   const rejected=expect(starting).rejects.toThrow(/changed|stopped/);
   await vi.waitFor(()=>expect(events.some(e=>e.kind==='notification'&&e.method==='test/turn-created')).toBe(true));
   await service.stopForBrowserDisconnect();await rejected;
   options.hangStart=false;
   // Continue before a history read can resolve the interrupted first turn.
   await service.startTurn(thread.id,'Continue from saved partial work');
   const restored=await service.readThread(thread.id);
   expect(restored.turns).toHaveLength(2);
   expect(restored.turns[0]).toMatchObject({id:'turn-1',status:'interrupted',interruptionReason:expect.stringContaining('Free editor')});
   expect(restored.turns[0]!.items).toContainEqual({type:'agentMessage',text:'Saved partial work.'});
   expect(restored.turns[1]).toMatchObject({id:'turn-2',status:'inProgress'});
   expect((await service.readThread('foreign')).turns[0]!.status).toBe('inProgress');
  }finally{await service.stopForBrowserDisconnect();}
 });
 it('bounds unresponsive interruption and blocks new work when cleanup cannot be confirmed',async()=>{
  const {service}=await fixture({hangInterrupt:true});
  try{
   await service.startTurn('owned','hello');
   const before=Date.now();await expect(service.stopForBrowserDisconnect()).rejects.toThrow('could not confirm');
   expect(Date.now()-before).toBeLessThan(2500);
   await expect(service.startTurn('owned','new')).rejects.toThrow('could not confirm');
   expect(service.hasActiveTurns).toBe(false);
  }finally{await service.stop();}
 });
 it('reconciles only a recorded start intent after service restart, preserving old and foreign turns',async()=>{
  const {service,create,turns,dir}=await fixture();
  // Simulate persisted app-server history after an unclean worker exit.
  await service.startTurn('owned','hello');
  const journalPath=join(dir,'data/browser-tasks.json');
  const beforeCrash=await readFile(journalPath);
  await service.stop();
  // The real Stop above cleans up the fixture process. Restore the journal
  // bytes an abrupt service exit would have left, without inventing an intent.
  await writeFile(journalPath,beforeCrash);
  await writeFile(turns,JSON.stringify([{id:'turn-1',status:'inProgress',items:[]},{id:'other-turn',status:'completed',items:[]}]));
  const reopened=create();
  try{
   const thread=await reopened.readThread('owned');
   expect(thread.turns[0]).toMatchObject({status:'interrupted',interruptionReason:expect.stringContaining('restarted')});
   expect(thread.turns[1]).toMatchObject({status:'completed'});
   expect((await reopened.readThread('foreign')).turns[0]!.status).toBe('inProgress');
   expect((await readFile(join(dir,'data/browser-tasks.json'),'utf8'))).toContain('turn-1');
  }finally{await reopened.stop();}
 });
 it('keeps a completed result when completion wins the disconnect race',async()=>{
  const {service,events}=await fixture({completeOnInterrupt:true});
  try{
   await service.startTurn('owned','finish');await service.stopForBrowserDisconnect();
   const terminals=events.filter(e=>e.kind==='notification'&&e.method==='turn/completed');
   expect(terminals).toHaveLength(1);
   expect(terminals[0]).toMatchObject({params:{turn:{status:'completed'}}});
   expect((await service.readThread('owned')).turns[0]!.status).toBe('completed');
  }finally{await service.stop();}
 });
 it('does not resurrect a turn completed before its start response arrives',async()=>{
  const {service,events}=await fixture({completeBeforeResponse:true});
  try{
   const turn=await service.startTurn('owned','quick');expect(turn.status).toBe('completed');expect(service.hasActiveTurns).toBe(false);
   await service.stopForBrowserDisconnect();
   expect(events.filter(e=>e.kind==='notification'&&e.method==='turn/completed')).toHaveLength(1);
  }finally{await service.stop();}
 });
 it('rejects overlapping starts in the same Free conversation without losing the first intent',async()=>{
  const {service,events}=await fixture({hangStart:true});
  try{
   const starting=service.startTurn('owned','one');
   const rejected=expect(starting).rejects.toThrow(/changed|stopped/);
   await vi.waitFor(()=>expect(events.some(e=>e.kind==='notification'&&e.method==='test/turn-created')).toBe(true));
   await expect(service.startTurn('owned','two')).rejects.toThrow('already has an active');
   await service.stopForBrowserDisconnect();await rejected;
   expect((await service.readThread('owned')).turns[0]!.status).toBe('interrupted');
  }finally{await service.stop();}
 });
 it('fails closed and reports journal write errors without an uncaught stdout callback',async()=>{
  const {service,events}=await fixture();
  const errors=vi.spyOn(console,'error').mockImplementation(()=>{});
  vi.spyOn(BrowserTaskJournal.prototype,'bind').mockImplementationOnce(()=>{throw new Error('fixture disk unavailable');});
  try{
   await expect(service.startTurn('owned','one')).rejects.toThrow(/stopped|changed/);
   expect(events).toContainEqual(expect.objectContaining({kind:'status',status:'error',message:expect.stringContaining('task state')}));
   await expect(service.startTurn('owned','two')).rejects.toThrow('task state');
   expect(errors).toHaveBeenCalled();expect(service.hasActiveTurns).toBe(false);
  }finally{await service.stop();}
 });
 it('keeps copied Free interruption history on Pro without writing or journaling Pro tasks',async()=>{
  const {service,create,dir}=await fixture();
  await service.startTurn('owned','Free turn');await service.stopForBrowserDisconnect();await service.stop();
  const path=join(dir,'data/browser-tasks.json');const before=await readFile(path,'utf8');
  vi.stubEnv('CADGROUND_BROWSER_MODE','managed');const pro=create();
  try{
   expect((await pro.readThread('owned')).turns[0]!.status).toBe('interrupted');
   await pro.beginAuthorizedTask('a'.repeat(64));await pro.startTurn('owned','Pro turn');
   expect((await pro.readThread('owned')).turns.map(t=>t.status)).toEqual(['interrupted','inProgress']);
   expect(await readFile(path,'utf8')).toBe(before);
  }finally{await pro.finishAuthorizedTask();}
 });
 it('does not assign an unresolved inherited Free intent to an identical new Pro task',async()=>{
  const {service,create,dir}=await fixture();await service.stop();
  const path=join(dir,'data/browser-tasks.json');const journal=new BrowserTaskJournal(path);
  journal.begin('owned',[{type:'text',text:'same',text_elements:[]}],[]);journal.interrupt('Free editor disconnected');
  const before=await readFile(path,'utf8');
  vi.stubEnv('CADGROUND_BROWSER_MODE','managed');const pro=create();
  try{
   await pro.beginAuthorizedTask('a'.repeat(64));await pro.startTurn('owned','same');
   expect((await pro.readThread('owned')).turns[0]!.status).toBe('inProgress');
   expect(await readFile(path,'utf8')).toBe(before);
  }finally{await pro.finishAuthorizedTask();}
 });
 it('does not interrupt managed Pro tasks through the Free-only operation',async()=>{
  vi.stubEnv('CADGROUND_BROWSER_MODE','managed');const {service}=await fixture();
  try{await expect(service.stopForBrowserDisconnect()).rejects.toThrow(/Free/);}
  finally{await service.stop();}
 });
});
