// Real Chat, SessionHub and provider protocol; deterministic local fake AI.
// CADGROUND_BASE_PATH=/cadground/ node --import tsx tests/chat-recovery.fixture.ts
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { request as httpRequest, type ServerResponse } from "node:http";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import { WebSocket } from "ws";
import { SessionHub } from "../src/hub/SessionHub";
import { CadgroundEngine } from "../src/core/CadgroundEngine";
import { BROWSER_PROTOCOL_VERSION } from "../src/bridge/protocol";

if (process.env.CADGROUND_BASE_PATH !== "/cadground/") {
  throw new Error("Run with CADGROUND_BASE_PATH=/cadground/");
}
const root = await mkdtemp(join(tmpdir(), "cadground-c09-browser-"));
const statePath = join(root, "project/fixture-state.json");
const controls = { offline: false, nextFailure: 0, dropCompletion: true, stopDelay: 3000 };
const streams = new Set<ServerResponse>();
let agent: ChildProcess | undefined;
const fakeAgent = String.raw`
const fs = require('node:fs');
const statePath = 'fixture-state.json';
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath)) : {starts:0,interrupts:0,threads:[]};
const workers = new Map();
const send = value => process.stdout.write(JSON.stringify(value)+'\n');
const save = () => fs.writeFileSync(statePath,JSON.stringify(state));
save();
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line), params=request.params??{};
 const reply=result=>send({id:request.id,result});
 if(request.method==='initialized') return;
 if(request.method==='initialize') return reply({userAgent:'C09 fake provider'});
 if(request.method==='account/read') return reply({account:{type:'chatgpt'}});
 if(request.method==='model/list') return reply({data:[],nextCursor:null});
 if(request.method==='thread/list') return reply({data:state.threads,nextCursor:null});
 if(request.method==='thread/start') {
  const thread={id:'qa-'+(state.threads.length+1),name:'C09 fixture',preview:'',cwd:process.cwd(),
   createdAt:Date.now()/1000,updatedAt:Date.now()/1000,status:{type:'idle'},turns:[]};
  state.threads.push(thread);save();return reply({thread});
 }
 const thread=state.threads.find(t=>t.id===params.threadId);
 if(request.method==='thread/read'||request.method==='thread/resume') {
  const saved={...thread,turns:thread.turns.map(turn=>({...turn,items:turn.items.map(item=>
   item.type==='userMessage'||item.type==='agentMessage'?{...item,id:'saved-'+turn.id+'-'+item.id}:item)}))};
  return reply({thread:saved});
 }
 if(request.method==='thread/inject_items') return reply({});
 if(request.method==='thread/backgroundTerminals/clean') {
  for(const turn of thread.turns) {
   clearInterval(workers.get(turn.id));workers.delete(turn.id);
  }
  return reply({});
 }
 if(request.method==='turn/start') {
  state.starts++;
  const turn={id:'turn-'+state.starts,status:'inProgress',error:null,startedAt:Date.now()/1000,completedAt:null,durationMs:null,
   items:[{id:'user-'+state.starts,type:'userMessage',content:params.input},
    {id:'answer-'+state.starts,type:'agentMessage',text:'Saved partial result before Stop.'}]};
  thread.turns.push(turn);thread.status={type:'active'};save();
  fs.writeFileSync('outputs/saved-result.txt','Known saved output. 0.90 m opening.\n');
  workers.set(turn.id,setInterval(()=>fs.appendFileSync('outputs/work-ticks.txt','tick\n'),100));
  send({method:'turn/started',params:{threadId:thread.id,turn}});
  return reply({turn});
 }
 if(request.method==='turn/interrupt') {
  state.interrupts++;save();reply({});
  const turn=thread.turns.find(t=>t.id===params.turnId);
  setTimeout(()=>{
   clearInterval(workers.get(turn.id));workers.delete(turn.id);
   turn.status='interrupted';turn.completedAt=Date.now()/1000;thread.status={type:'idle'};save();
   send({method:'turn/completed',params:{threadId:thread.id,turn}});
  },Number(process.env.FIXTURE_STOP_DELAY));
  return;
 }
 send({id:request.id,error:{code:-32601,message:'Unexpected fixture method: '+request.method}});
});
`;
const hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"), (_command, _args, options) => {
  agent = spawn(process.execPath, ["-e", fakeAgent], {
    ...options, env: { ...options.env, FIXTURE_STOP_DELAY: String(controls.stopDelay) },
  });
  return agent;
}, join(root, "conversions"), join(root, "poisson"), join(root, "geometry"), undefined, "default", root);
await hub.start();
const renderer = new WebSocket(`${hub.origin.replace("http", "ws")}/ws`);
await new Promise<void>((resolve, reject) => { renderer.once("open", resolve); renderer.once("error", reject); });
const bootstrap = new Promise<void>(resolve => renderer.on("message", raw => {
  if (JSON.parse(raw.toString()).kind === "session.bootstrap") resolve();
}));
renderer.send(JSON.stringify({kind:"hello",pageId:"c09-fixture",protocolVersion:BROWSER_PROTOCOL_VERSION,sceneId:"demo",
  document:{source:{kind:"builtin",id:"demo"},scene:{...new CadgroundEngine().snapshot(),
    coordinates:{units:"meters",handedness:"right",upAxis:"Z"},pointCloud:{name:"Fixture",pointCount:1,
      centroid:[0,0,0],volume:{kind:"aabb",min:[-1,-1,-1],max:[1,1,1]}}}}}));
await bootstrap;
const server = await createServer({
  server:{host:"127.0.0.1",port:9058,strictPort:true,proxy:{
    "/cadground/hub":{target:hub.origin,rewrite:path=>path.slice("/cadground/hub".length)},
  }},
  plugins:[{name:"c09-controls",configureServer(vite) {
    vite.middlewares.use((request,response,next)=>{
      void (async()=>{
        const url=new URL(request.url!,"http://localhost");
        const json=(status:number,value:unknown)=>{response.writeHead(status,{"Content-Type":"application/json"});response.end(JSON.stringify(value));};
        if(url.pathname==="/qa/control") {
          controls.offline=url.searchParams.get("offline")==="1";
          controls.nextFailure=Number(url.searchParams.get("nextFailure")??0);
          if(controls.offline) for(const stream of streams) stream.end();
          json(200,controls);return;
        }
        if(url.pathname==="/qa/state") {
          const state=JSON.parse(await readFile(statePath,"utf8"));
          const output=await readFile(join(root,"project/outputs/saved-result.txt"));
          const ticks=await readFile(join(root,"project/outputs/work-ticks.txt"));
          json(200,{starts:state.starts,interrupts:state.interrupts,threads:state.threads,tickBytes:ticks.length,
            outputHash:createHash("sha256").update(output).digest("hex")});return;
        }
        if(url.pathname==="/qa/crash") {
          const state=JSON.parse(await readFile(statePath,"utf8"));
          for(const thread of state.threads) {
            for(const turn of thread.turns) {
              if(turn.status==="inProgress") {turn.status="failed";turn.error={message:"Controlled provider process failure"};}
            }
            thread.status={type:"idle"};
          }
          await writeFile(statePath,JSON.stringify(state));
          if(!agent) throw new Error("No fixture agent is running");
          agent.kill("SIGKILL");json(200,{crashed:true});return;
        }
        if(!url.pathname.startsWith("/cadground/hub/codex/")) {next();return;}
        if(controls.offline) {json(503,{ok:false,error:"Controlled connection outage"});return;}
        if(request.method==="POST" && /\/(threads|turns)$/.test(url.pathname) && controls.nextFailure) {
          const status=controls.nextFailure;controls.nextFailure=0;
          json(status,{ok:false,error:status===429?"Rate limit reached. Try again later.":"AI service unavailable. Try again later."});return;
        }
        if(url.pathname.endsWith("/codex/events")) {
          // Drop only browser completion events. The Hub still receives the real
          // provider notification and releases its task ownership normally.
          const upstream=httpRequest(hub.origin+request.url!.slice("/cadground/hub".length), res=>{
            response.writeHead(res.statusCode!,res.headers);response.flushHeaders();streams.add(response);
            let pending="";
            res.setEncoding("utf8");
            res.on("data",chunk=>{
              pending+=chunk;
              let boundary:number;
              while((boundary=pending.indexOf("\n\n"))>=0) {
                const frame=pending.slice(0,boundary);pending=pending.slice(boundary+2);
                if(controls.dropCompletion && frame.includes('"method":"turn/completed"')) continue;
                response.write(frame+"\n\n");
              }
            });
            res.on("end",()=>response.end());
          });
          upstream.on("error",error=>{
            if(!response.destroyed) {console.error(error);response.destroy(error);}
          });
          response.on("close",()=>{streams.delete(response);upstream.destroy();});
          upstream.end();return;
        }
        next();
      })().catch(error=>{console.error(error);response.writeHead(500,{"Content-Type":"text/plain"});response.end(String(error));});
    });
  }}],
});
await server.listen();
console.log("C09 fixture: http://localhost:9058/cadground/tests/chat-recovery.fixture.html (fake AI, no provider calls)");
process.on("SIGINT",async()=>{
  controls.offline=true;
  for(const stream of streams) stream.end();
  renderer.close();await server.close();await hub.stop();await rm(root,{recursive:true,force:true});process.exit(0);
});
