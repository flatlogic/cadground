// Local browser fixture: real Files, Chat, HTTP uploads and conversion; fake AI.
// CADGROUND_BASE_PATH=/cadground/ node --import tsx tests/uploads.fixture.ts
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import { WebSocket } from "ws";
import { SessionHub } from "../src/hub/SessionHub";
import { CadgroundEngine } from "../src/core/CadgroundEngine";
import { BROWSER_PROTOCOL_VERSION } from "../src/bridge/protocol";

if (process.env.CADGROUND_BASE_PATH !== "/cadground/") {
  throw new Error("Run this fixture with CADGROUND_BASE_PATH=/cadground/");
}
process.env.CADGROUND_FREE_ORGANIZATION_ID = "local-upload-fixture";
const root = await mkdtemp(join(tmpdir(), "cadground-upload-browser-"));
const fakeAgent = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const threads = new Map();
const send = message => process.stdout.write(JSON.stringify(message)+'\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  const reply = result => send({id:request.id,result});
  if (request.method === 'initialized') return;
  if (request.method === 'initialize') return reply({userAgent:'uploads-fixture'});
  if (request.method === 'account/read') return reply({account:{type:'chatgpt'}});
  if (request.method === 'model/list') return reply({data:[],nextCursor:null});
  if (request.method === 'thread/list') return reply({data:[...threads.values()],nextCursor:null});
  if (request.method === 'thread/start') {
    const thread = {id:'fixture-'+(threads.size+1),name:'Attachment QA',preview:'',cwd:process.cwd(),
      createdAt:Math.floor(Date.now()/1000),updatedAt:Math.floor(Date.now()/1000),status:{type:'idle'},turns:[]};
    threads.set(thread.id,thread);
    return reply({thread});
  }
  if (request.method === 'thread/read' || request.method === 'thread/resume') return reply({thread:threads.get(request.params.threadId)});
  if (request.method === 'turn/start') {
    const thread = threads.get(request.params.threadId);
    const input = request.params.input;
    const paths = input.filter(item=>item.type==='localImage').map(item=>item.path);
    for (const item of input.filter(item=>item.type==='text')) {
      for (const match of item.text.matchAll(/:codex-file-citation\{path=("(?:\\.|[^"\\])*")/g)) paths.push(JSON.parse(match[1]));
    }
    const received = paths.map(file => {
      const bytes=fs.readFileSync(path.resolve(process.cwd(),file));
      return {name:path.basename(file),bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
    });
    fs.writeFileSync('outputs/fixture-received.json',JSON.stringify(received,null,2));
    const text='Fixture received '+received.length+' project attachments.\n\n'+received.map(file=>file.name+' — '+file.bytes+' bytes').join('\n\n');
    const turn={id:'turn-'+(thread.turns.length+1),status:'completed',error:null,items:[
      {id:'user-'+thread.turns.length,type:'userMessage',content:input},
      {id:'answer-'+thread.turns.length,type:'agentMessage',text}]};
    thread.turns.push(turn);
    reply({turn});
    setTimeout(()=>send({method:'turn/completed',params:{threadId:thread.id,turn}}),10);
    return;
  }
  send({id:request.id,error:{code:-32601,message:'Unexpected fixture method: '+request.method}});
});
`;
const hub = new SessionHub("127.0.0.1", 0, join(root, "clouds"),
  (_command, _args, options) => spawn(process.execPath, ["-e", fakeAgent], options),
  join(root, "conversions"), join(root, "poisson"), join(root, "geometry"), undefined, "default", root);
await hub.start();
const renderer = new WebSocket(`${hub.origin.replace("http", "ws")}/ws`);
await new Promise<void>((resolve, reject) => { renderer.once("open", resolve); renderer.once("error", reject); });
const bootstrap = new Promise<void>(resolve => renderer.on("message", raw => {
  if (JSON.parse(raw.toString()).kind === "session.bootstrap") resolve();
}));
renderer.send(JSON.stringify({kind:"hello",pageId:"uploads-fixture",protocolVersion:BROWSER_PROTOCOL_VERSION,sceneId:"demo",
  document:{source:{kind:"builtin",id:"demo"},scene:{...new CadgroundEngine().snapshot(),
    coordinates:{units:"meters",handedness:"right",upAxis:"Z"},pointCloud:{name:"Fixture",pointCount:1,
      centroid:[0,0,0],volume:{kind:"aabb",min:[-1,-1,-1],max:[1,1,1]}}}}}));
await bootstrap;
let policyUnavailable = false;
const server = await createServer({
  server: {host:"127.0.0.1",port:9057,strictPort:true,proxy:{
    "/cadground/hub": {target:hub.origin,rewrite:path=>path.slice("/cadground/hub".length)},
  }},
  plugins: [{name:"upload-qa-controls",configureServer(vite) {
    vite.middlewares.use(async (request,response,next) => {
      const url=new URL(request.url!,"http://localhost");
      if (url.pathname === "/qa/policy") {
        policyUnavailable=url.searchParams.get("fail") === "1";
        response.setHeader("Content-Type","application/json");
        response.end(JSON.stringify({policyUnavailable}));
      } else if (url.pathname === "/cadground/hub/upload-policy" && policyUnavailable) {
        response.writeHead(503,{"Content-Type":"application/json"});
        response.end(JSON.stringify({ok:false,error:"Controlled upload-policy outage"}));
      } else if (url.pathname === "/qa/received") {
        try {
          response.setHeader("Content-Type","application/json");
          response.end(await readFile(join(root,"project/outputs/fixture-received.json")));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          response.end("[]");
        }
      } else {
        next();
      }
    });
  }}],
});
await server.listen();
console.log("Uploads fixture: http://localhost:9057/cadground/tests/uploads.fixture.html (fake agent; no provider calls)");
process.on("SIGINT", async () => {
  renderer.close();
  await server.close();
  await hub.stop();
  await rm(root,{recursive:true,force:true});
  process.exit(0);
});
