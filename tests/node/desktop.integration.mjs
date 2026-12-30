import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gateway } from '../../src/gateway/server.mjs';
import { credentials, secret } from '../../src/gateway/access.mjs';
import { issueInvite } from '../../src/gateway/accounts.mjs';
import { gatewayUrl } from '../../src/worker/connector.mjs';

const root=mkdtempSync(join(tmpdir(),'connector-integration-'));
const servers=[];
// Optional arguments are paths to real OpenCode CLIs. Use isolated profiles and a deterministic engine.
const clients=process.argv.slice(2).map(file=>resolve(file));
async function chat(req,res) {
  let text='';
  req.setEncoding('utf8');
  for await (const chunk of req) text+=chunk;
  const body=JSON.parse(text);
  if (!body.stream || body.model!=='model-0') return res.writeHead(400).end();
  const image=body.messages.some(m=>m.role==='user' && Array.isArray(m.content) &&
    m.content.some(p=>p.type==='image_url' && p.image_url?.url?.startsWith('data:image/png;base64,')));
  const result=body.messages.find(m=>m.role==='tool');
  const read=body.tools?.find(t=>t.function?.name==='read');
  // OpenCode 1 requires filePath, OpenCode 2 requires path.
  const pathField=read?.function.parameters.required.includes('path') ? 'path' : 'filePath';
  const call=read && !result;
  const delta=call ? {role:'assistant',tool_calls:[{index:0,id:'call_demo',type:'function',
    function:{name:'read',arguments:JSON.stringify({[pathField]:join(root,'профиль OpenCode','project','fixture.txt')})}}]} :
    {role:'assistant',content:image && JSON.stringify(result?.content ?? '').includes('LOCAL_FIXTURE_82931') ? 'TOOL_ROUNDTRIP_OK' : 'Fixture'};
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const chunk=(delta,finish_reason)=>'data: '+JSON.stringify({id:'chatcmpl-demo',model:body.model,
    object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),choices:[{index:0,delta,finish_reason}]})+'\n\n';
  res.write(chunk(delta,null));
  res.end(chunk({},call ? 'tool_calls' : 'stop')+'data: [DONE]\n\n');
}
const start=async s=>{
  servers.push(s);
  s.listen(0,'127.0.0.1');
  await once(s,'listening');
  return 'http://127.0.0.1:'+s.address().port;
};
async function run(args) {
  const child=spawn('dotnet',args,{windowsHide:true,stdio:'inherit',env:{...process.env,LOCALAPPDATA:root}});
  const [code]=await once(child,'close');
  if (code!==0) throw Error('Desktop integration failed');
}
try {
  const dir=join(root,'fixture'),bin=join(root,'bin');
  const base=await start(gateway({dir,hold:100}));
  const {link,code,until}=issueInvite(credentials(dir));
  const admin=secret();
  credentials(dir).grant('admin',admin);
  const url=gatewayUrl+'/account/#join='+link;
  writeFileSync(join(root,'invite.shoggoth'),JSON.stringify({version:1,url,code,until}));
  writeFileSync(join(root,'legacy.shoggoth'),url);
  const engines=[];
  const unexpectedRequests=[];
  for (const i of [0,1]) {
    engines.push(await start(createServer((req,res)=>{
      if(req.headers.authorization!=='Bearer engine-'+i) return res.writeHead(401).end();
      if (clients.length && i===0 && req.method==='POST' && req.url==='/v1/chat/completions') return chat(req,res);
      if (req.method!=='GET') unexpectedRequests.push([req.method,req.url]);
      if(i===0 && req.url==='/props') return res.end(JSON.stringify({total_slots:1,basalt:{version:'0.12.0'}}));
      if(i===1 && req.url==='/props') return res.end(JSON.stringify({total_slots:1}));
      if(req.url==='/slots') return res.end(JSON.stringify([{id:0,is_processing:false}]));
      if(i===0 && req.url==='/openapi.json') return res.end(JSON.stringify({paths:{
        '/v1/load':{post:{operationId:'loadModel'}},'/v1/unload':{post:{operationId:'unloadModel'}}
      }}));
      if(i===0 && req.url==='/v1/status') return res.end(JSON.stringify({service:'basalt',started:1,
        model:'model-0',models:[{id:'model-0',meta:{n_ctx:32768}}],auto_load:true,loaded:true,loading:false}));
      if(i===1 && ['/openapi.json','/v1/status'].includes(req.url)) unexpectedRequests.push([req.method,req.url]);
      if(req.url!=='/v1/models') return res.writeHead(404).end();
      res.end(JSON.stringify({data:[{id:'model-'+i,context_length:32768,owned_by:i===0?'basalt':'llamacpp',
        architecture:{input_modalities:i===0?['text','image']:['text']},supports_tools:true,
        reasoning:{supported_efforts:['medium','high']},max_output_tokens:4096}]}));
    })));
  }
  await run(['build','tests/DesktopTests/DesktopTests.csproj','-c','Release','-o',bin,'-v','quiet']);
  const worker=join(root,'worker');
  mkdirSync(join(worker,'runtime'),{recursive:true});
  mkdirSync(join(root,'shared'));
  copyFileSync(process.execPath,join(worker,'runtime','node.exe'));
  for(const name of ['worker/profiles','worker/engine-slots','worker/providers','worker/gauges','worker/engine-stats','worker/model-loading','shared/chat','shared/metadata'])
    copyFileSync('src/'+name+'.mjs',join(root,name+'.mjs'));
  const connector=readFileSync('src/worker/connector.mjs','utf8').replace(gatewayUrl,base);
  if (connector.includes(gatewayUrl)) throw Error('Не удалось изолировать тестовый коннектор');
  writeFileSync(join(worker,'connector.mjs'),connector);
  await run([join(bin,'DesktopTests.dll'),base+'/',root,...engines,admin,...clients]);
  if (unexpectedRequests.length) throw Error('Unexpected engine requests: '+JSON.stringify(unexpectedRequests));
} finally {
  for(const s of servers){s.closeAllConnections();await new Promise(resolve=>s.close(resolve));}
  rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:200});
}
