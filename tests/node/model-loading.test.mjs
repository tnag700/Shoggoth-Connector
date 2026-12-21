import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {modelLoading,readIdleMinutes} from '../../src/worker/model-loading.mjs';
import {connect} from '../../src/worker/connector.mjs';

const idle=15*60*1000;

async function fixture(t) {
  const status={service:'basalt',started:1234,model:'test',loaded:true,loading:false,asleep:false,
    context:{max_positions:8192},models:[{id:'test',meta:{n_ctx:8192}}],auto_load:true,
    concurrency:{serving:2,queued:0,running:0,preempted:0},activity:{requests:3,in_flight:0,last_request_at:1}};
  const paths={'/v1/load':{post:{operationId:'loadModel'}},'/v1/unload':{post:{operationId:'unloadModel'}}};
  const slots=[{is_processing:false},{is_processing:false}];
  const control=new AbortController();
  const events=[],commands=[],polls=[];
  const f={status,slots,paths,control,events,commands,polls,diagnostics:[],time:0,marker:''};
  const server=createServer(async (req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const send=value=>res.end(JSON.stringify(value));
    if(req.url==='/openapi.json') return send({paths});
    if(req.url==='/v1/status') return send(status);
    if(req.url==='/slots') return send(slots);
    if(req.url==='/worker/leave') return send({});
    if(req.url==='/worker/poll') {
      const row=JSON.parse(body);
      polls.push(row);
      return send(f.poll(row));
    }
    commands.push([req.url,JSON.parse(body)]);
    if(f.error) return res.writeHead(f.error).end();
    if(req.url==='/v1/load' && f.hang) {
      // Движок успел загрузить веса, но ответ управляющего API задержался.
      if (f.lateReply) status.loaded=true;
      return;
    }
    if(!f.ignore) status.loaded=req.url==='/v1/load';
    send({model:'test',status:req.url==='/v1/load'?'loaded':'unloaded'});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{control.abort();server.closeAllConnections();server.close();});
  const local={engine:'Basalt',model:'test',models:[{id:'test'}],protocol:'openai',context:8192,
    origin:'http://127.0.0.1:'+server.address().port,headers:{}};
  f.local=local;
  f.start=(timer,getIdleMinutes)=>modelLoading(local,control.signal,{timer,getIdleMinutes,now:()=>f.time,readMarker:()=>f.marker,
    saveMarker:m=>{f.marker=m;},diagnostic:(...event)=>f.diagnostics.push(event),notify:(state,message)=>events.push([state,message])});
  f.connect=lifecycle=>connect({base:local.origin,key:'fixture',local,lifecycle,log:()=>{},
    signal:AbortSignal.any([control.signal,AbortSignal.timeout(6000)])});
  return f;
}

test('Смена движка после проверки Basalt запрещает команды выгрузки и загрузки',async t=>{
  const f=await fixture(t);
  const lifecycle=await f.start();
  f.time=idle;
  assert.equal(await lifecycle.prepare(),true);
  f.local.engine='OpenAI';
  f.local.displayEngine='Seppia';
  await lifecycle.unload();
  assert.deepEqual(f.commands,[]);
  assert.equal(lifecycle.state,'failed');
});

test('Для запуска по запросу движок должен оставаться Basalt',async t=>{
  const f=await fixture(t);
  const lifecycle=await f.start();
  f.time=idle;
  await lifecycle.unload();
  assert.equal(lifecycle.state,'loadable');
  f.local.displayEngine='Strata';
  await lifecycle.load(f.control.signal);
  assert.deepEqual(f.commands.map(([url])=>url),['/v1/unload']);
  assert.equal(lifecycle.state,'failed');
});

test('15 minutes after the last job, including local activity, probes do not count',async t=>{
  const f=await fixture(t);
  const lifecycle=await f.start();
  f.time=idle-1;
  assert.equal(await lifecycle.prepare(),false);
  lifecycle.activity();
  f.time+=idle-1;
  assert.equal(await lifecycle.prepare(),false);
  f.status.activity.requests++;
  f.time++;
  assert.equal(await lifecycle.prepare(),false);
  f.time+=idle;
  assert.equal(await lifecycle.prepare(),true);
  await lifecycle.unload();
  assert.equal(lifecycle.state,'loadable');
  const restarted=await f.start();
  assert.equal(restarted.state,'loadable');
  await restarted.load(f.control.signal);
  assert.equal(restarted.state,'ready');
  assert.equal(f.marker,'');
  assert.deepEqual(f.diagnostics.map(e=>e[0]),['unload_start','unload_ok','load_start','load_ok']);
  assert.deepEqual(f.commands,[['/v1/unload',{model:'test'}],['/v1/load',{model:'test'}]]);
});

test('work in a second profile resets the shared 15 minute timer for both models',async t=>{
  const a=await fixture(t),b=await fixture(t);
  let last;
  const timer={touch:()=>{last=a.time;},elapsed:()=>a.time-last};
  const first=await a.start(timer),second=await b.start(timer);
  a.time=b.time=idle-1;
  second.activity();
  a.time=b.time=idle+1;
  assert.equal(await first.prepare(),false);
  a.time=b.time=2*idle;
  assert.equal(await first.prepare(),true);
  await first.unload();
  assert.equal(await second.prepare(),true);
});

test('only the idle interval is read from the primary settings file',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'shoggoth-intervals-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'ui.json');
  assert.equal(readIdleMinutes(path),15);
  writeFileSync(path,JSON.stringify({server:'private',idleMinutes:42,loadTimeoutSeconds:73}));
  assert.equal(readIdleMinutes(path),42);
  writeFileSync(path,'{');
  assert.equal(readIdleMinutes(path),null);
  writeFileSync(path,'{}');
  assert.equal(readIdleMinutes(path),15);
});

test('custom idle time is shared and rechecked after the gateway permits unloading',async t=>{
  const a=await fixture(t),b=await fixture(t);
  let minutes=17, last;
  const getIdleMinutes=()=>minutes;
  const timer={touch:()=>{last=a.time;},elapsed:()=>a.time-last};
  const first=await a.start(timer,getIdleMinutes),second=await b.start(timer,getIdleMinutes);
  a.time=b.time=17*60000-1;
  assert.equal(await first.prepare(),false);
  a.time=b.time=17*60000;
  assert.equal(await second.prepare(),true);
  minutes=23;
  await second.unload();
  assert.deepEqual(b.commands,[]);
  assert.equal(await first.prepare(),false);
  a.time=b.time=23*60000;
  assert.equal(await first.prepare(),true);
  await first.unload();
  assert.equal(first.state,'loadable');
});

test('legacy short intervals still require fifteen full minutes of inactivity',async t=>{
  const f=await fixture(t);
  const lifecycle=await f.start(undefined,()=>7);
  f.time=15*60000-1;
  assert.equal(await lifecycle.prepare(),false);
  f.time++;
  assert.equal(await lifecycle.prepare(),true);
});

test('bad idle settings cannot cause premature unload',async t=>{
  const f=await fixture(t);
  let minutes;
  const lifecycle=await f.start(undefined,()=>minutes);
  f.time=2*idle;
  for(minutes of [0,null,-1,1.5,'1',1441]) assert.equal(await lifecycle.prepare(),false);
  minutes=15;
  assert.equal(await lifecycle.prepare(),true);
});

test('gateway timeout reports a failed load even if the engine replies later',async t=>{
  const loadTimeoutMs=1000;
  const f=await fixture(t);
  const lifecycle=await f.start();
  f.time=idle;
  f.hang=true;
  f.lateReply=true;
  f.poll=row=>{
    if(row.idleUnload) return {unload:true};
    if(row.loadState==='loadable') return {loadId:'abc',requestId:'ab0123456789',model:'test'};
    if(row.confirmLoad) return {startLoad:true,loadTimeoutMs};
    if(row.loadState==='loading') return {cancel:false};
    f.control.abort();
    return {};
  };
  await f.connect(lifecycle);
  assert.equal(f.polls.at(-1).loadState,'failed');
  assert.match(f.events.at(-1)[1],/Истекло время/);
  assert.deepEqual(f.diagnostics.at(-1),['load_timeout',undefined,0,'ab0123456789']);
  assert.deepEqual(f.commands.map(([path])=>path),['/v1/unload','/v1/load']);
});

test('busy second slot, local queue, incomplete counters, and work at timer boundary prevent unload',async t=>{
  const f=await fixture(t);
  const lifecycle=await f.start();
  f.time=idle;
  assert.equal(await lifecycle.prepare(),true);
  f.slots[1].is_processing=true;
  await lifecycle.unload();
  f.slots[1].is_processing=false;
  f.time+=idle;
  f.status.concurrency.queued=1;
  assert.equal(await lifecycle.prepare(),false);
  f.status.concurrency.queued=0;
  delete f.status.concurrency.preempted;
  f.time+=idle;
  assert.equal(await lifecycle.prepare(),false);
  f.status.concurrency.preempted=0;
  f.time+=idle;
  f.slots.pop();
  assert.equal(await lifecycle.prepare(),false);
  assert.deepEqual(f.commands,[]);
});

test('unknown engine, missing controls and unexpected unload cannot initiate loading',async t=>{
  const f=await fixture(t);
  delete f.paths['/v1/load'];
  await assert.rejects(f.start(),/Basalt/);
  f.paths['/v1/load']={post:{operationId:'loadModel'}};
  f.status.service='other';
  await assert.rejects(f.start(),/Basalt/);
  f.status.service='basalt';
  f.status.loaded=false;
  const lifecycle=await f.start();
  assert.equal(lifecycle.state,'failed');
  await lifecycle.load(f.control.signal);
  assert.deepEqual(f.commands,[]);
});

test('load failure, stale instance and success without readiness keep generation closed',async t=>{
  for (const reason of ['error','instance','ignore']) {
    const f=await fixture(t);
    const lifecycle=await f.start();
    f.time=idle;
    await lifecycle.unload();
    if(reason==='instance') f.status.started++;
    else if(reason==='ignore') f.ignore=true;
    else f.error=503;
    await lifecycle.load(f.control.signal);
    assert.equal(lifecycle.state,'failed');
    assert.ok(f.events.at(-1)[1]);
    assert.equal(f.diagnostics.at(-1)[0],reason==='error'?'load_failed':'load_mismatch');
    if(reason==='error') assert.equal(f.diagnostics.at(-1)[1],503);
    assert.equal(f.commands.length,reason==='instance'?1:2);
  }
});

test('a late poll after pause cannot start the engine',async t=>{
  const f=await fixture(t);
  const lifecycle=await f.start();
  f.time=idle;
  f.poll=row=>{
    if(row.idleUnload) return {unload:true};
    if(row.loadState==='loadable') return {loadId:'abc',requestId:'ab0123456789',model:'test'};
    if(row.confirmLoad) return {paused:true};
    return {};
  };
  let paused=false;
  const poll=f.poll;
  f.poll=row=>{
    if(paused) f.control.abort();
    if(row.confirmLoad) paused=true;
    return poll(row);
  };
  await f.connect(lifecycle);
  assert.ok(paused);
  assert.deepEqual(f.commands,[['/v1/unload',{model:'test'}]]);
});

test('heartbeats keep cancellation active during a slow load without retrying the command',async t=>{
  const f=await fixture(t);
  const lifecycle=await f.start();
  f.time=idle;
  f.hang=true;
  f.poll=row=>{
    if(row.idleUnload) return {unload:true};
    if(row.loadState==='loadable') return {loadId:'abc',requestId:'ab0123456789',model:'test'};
    if(row.confirmLoad) return {startLoad:true};
    if(row.loadState==='loading') return {cancel:true};
    f.control.abort();
    return {};
  };
  await f.connect(lifecycle);
  assert.equal(f.polls.at(-1).loadState,'failed');
  assert.deepEqual(f.commands.map(([path])=>path),['/v1/unload','/v1/load']);
  assert.equal(f.diagnostics.at(-1)[0],'load_cancelled');
});
