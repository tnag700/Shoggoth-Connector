import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync,writeFileSync } from 'node:fs';
import {newFactor,otp} from './security.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateway } from './server.mjs';
import { secret, credentials, digest } from './access.mjs';
import { connect } from './connector.mjs';
import { profile, detectQueue, inspect } from './profiles.mjs';
import { strataArgs } from './install.mjs';

const info = { gpu:'RTX 5070 Ti', vramMiB:16303, context:65536, model:'qwen4', engine:'Basalt' };
const chat = { model: info.model, messages:[{role:'user',content:'ping'}] };
async function listen(t, server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-test-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const base = await listen(t, gateway({dir, hold:35, ...options}));
  const keys = credentials(dir);
  const api = secret(), gpu = secret();
  keys.grant('consumer',api);
  const grant=keys.grant;
  keys.grant=(kind,value)=>{
    grant(kind,value);
    if(kind==='device') writeFileSync(join(dir,'policy-'+digest(value).slice(0,12)+'.json'),JSON.stringify({trust:'trusted'}));
  };
  keys.grant('device',gpu);
  function call(path, key=api, body, extra={}) {
    return fetch(base + path, { method:body ? 'POST':'GET', headers:{authorization:'Bearer '+key},
      body:body ? JSON.stringify(body):undefined, signal:AbortSignal.timeout(3000), ...extra });
  }
  const slots = async () => (await (await call('/v1/capacity')).json()).slots;
  const primary=secret(),seed=newFactor();
  writeFileSync(join(dir,'admin.totp'),seed);
  keys.grant('admin',primary);
  const {token:admin}=await (await call('/admin/login',primary,{code:otp(seed)})).json();
  return { base, api, gpu, keys, call, slots, admin };
}

test('Выбор профиля по фактической памяти, архитектуре и модели', () => {
  const plan = (gpu, sm, vramMiB) => profile({gpu,sm,vramMiB});
  assert.equal(plan('NVIDIA GeForce RTX 5070 Ti',12,16303).engine,'Basalt');
  assert.equal(plan('RTX 5090',12,32600).engine,'Basalt');
  assert.equal(plan('RTX 3090',8.6,24576).engine,'Seppia');
  assert.equal(plan('RTX 4090',8.9,24450).engine,'Seppia');
  assert.equal(plan('RTX 4080',8.9,16376).engine,'Strata');
  assert.equal(plan('RTX 5070',12,12287).quant,'UD-Q3_K_XL');
  assert.equal(plan('RTX 3060 Ti',8.6,8064).quant,'UD-Q2_K_XL');
  assert.throws(() => plan('RTX 2060',7.5,6144));
  for (const p of [plan('RTX 3060',8.6,12000),plan('RTX 4080',8.9,16376)]) {
    const args = strataArgs(p.engine, {index:0}, p, 'D:/foo');
    assert.ok(args.includes('--yes') && args.includes(p.quant));
    assert.ok(args.includes('local') || args.includes('127.0.0.1'));
  }
});

test('Одно приглашение выдаёт один отзывной ключ без прав клиента', async t => {
  const { call, api, keys,admin } = await setup(t);
  const device=secret();
  const {link,code}=await (await call('/admin/change',admin,{action:'invite'})).json();
  const {token}=await (await call('/account/register',undefined,{name:'test-user',password:secret(),link,code})).json();
  const {code:invite}=await (await call('/account/pair',token,{})).json();
  assert.equal((await call('/enroll',code,{device})).status,401);
  assert.equal((await call('/enroll',invite,{device})).status,201);
  assert.equal((await call('/enroll',invite,{device:secret()})).status,401);
  assert.equal((await call('/v1/models',device)).status,401);
  assert.equal((await call('/worker/poll',api,info)).status,401);
  assert.equal((await call('/worker/poll',device,info)).status,200);
  keys.revoke('device-'+digest(device).slice(0,12));
  assert.equal((await call('/worker/poll',device,info)).status,401);
  assert.equal((await (await call('/v1/capacity')).json()).slots.length,0);
});

test('Локальная занятость видна в списке слотов и запрещает выдачу новой задачи', async t => {
  const { call, gpu, api, slots } = await setup(t);
  await call('/worker/poll',gpu,{...info,busy:true});
  assert.equal((await slots())[0].available,false);
  assert.equal((await call('/v1/chat/completions',api,chat)).status,429);
  assert.equal((await (await call('/v1/models?available=true')).json()).data.length,0);
  await call('/worker/poll',gpu,info);
  assert.equal((await slots())[0].available,true);
  assert.equal((await call('/v1/chat/completions',api,{...chat,unknown:true})).status,400);
});

test('Одинаковые модели делят нагрузку, разные получают собственные /props', async t => {
  const { api,gpu,call,keys,slots } = await setup(t,{timeout:150});
  const second=secret(), third=secret();
  keys.grant('device',second);
  keys.grant('device',third);
  await call('/worker/poll',gpu,info);
  await call('/worker/poll',second,{...info,context:32768});
  await call('/worker/poll',third,{...info,model:'inkling'});
  const data = (await (await call('/v1/models')).json()).data;
  assert.equal(data.length,2);
  assert.equal((await call('/props')).status,409);
  const scope='/'+data[0].path;
  const props=await (await call(scope+'/props')).json();
  assert.equal(props.total_slots,2);
  assert.equal(props.n_ctx,32768);
  assert.equal((await call(scope+'/chat/completions',api,{...chat,model:'inkling'})).status,503);
  const replies=await Promise.all([0,1,2].map(() => call('/v1/chat/completions',api,chat).then(r=>r.status)));
  assert.deepEqual(replies.sort(),[429,504,504]);
  assert.equal((await slots()).filter(s => s.available).length,3);
});

test('Слот исчезает после потери связи и отклоняет не поддерживаемые данные', async t => {
  const {api,gpu,call,slots}=await setup(t,{ttl:90});
  await call('/worker/poll',gpu,info);
  assert.equal((await slots()).length,1);
  assert.equal((await call('/v1/chat/completions',api,{...chat,messages:[{role:'user',content:[{type:'image_url'}]}]})).status,400);
  await sleep(110);
  assert.equal((await slots()).length,0);
  assert.equal((await call('/v1/chat/completions',api,chat)).status,503);
});

test('Отмена генерации до ответа освобождает слот и обесценивает запоздалый результат', async t => {
  const {api,gpu,call,slots}=await setup(t);
  await call('/worker/poll',gpu,info);
  const cancel = new AbortController();
  const req=call('/v1/chat/completions',api,chat,{signal:cancel.signal}).catch(e=>e.name);
  const job=await (await call('/worker/poll',gpu,info)).json();
  assert.ok(job.id);
  cancel.abort();
  assert.equal(await req,'AbortError');
  await sleep(30);
  const control=await (await call('/worker/poll',gpu,{...info,running:job.id})).json();
  assert.equal(control.cancel,true);
  assert.equal((await call('/worker/result',gpu,{}, {headers:{authorization:'Bearer '+gpu,'x-job-id':job.id}})).status,409);
  await call('/worker/poll',gpu,info);
  assert.equal((await slots())[0].available,true);
  await call('/worker/leave',gpu,{});
  assert.equal((await slots()).length,0);
});

const queuedInfo = {...info,queue:{limit:2,reason:'basalt'}};
async function until(check) {
  for(let i=0;i<60;i++) {
    if(await check()) return;
    await sleep(12);
  }
  assert.fail('Ожидаемое состояние не наступило');
}
const submission = (call,api,n,extra) => call('/v1/chat/completions',api,{...chat,seed:n},extra);
const answer = (call,gpu,job) => call('/worker/result',gpu,{seed:job.request.seed},{
  headers:{authorization:'Bearer '+gpu,'x-job-id':job.id,'x-engine-status':'200'}
});

test('Определение очереди требует читаемой занятости, известного движка или явного подтверждения',()=>{
  const basalt={basalt:{version:'0.7.3'},total_slots:1}, slots=[{is_processing:false}];
  assert.equal(detectQueue(basalt,slots).limit,2);
  assert.equal(detectQueue(basalt,null).limit,0);
  assert.equal(detectQueue({},slots).limit,0);
  assert.equal(detectQueue({...basalt,supports_queue:false},slots).limit,0);
  assert.equal(detectQueue({max_queue:1},slots).limit,1);
  assert.equal(detectQueue({max_queue:100},slots).limit,8);
});

test('Метрики Strata подтверждают очередь без пробной генерации и без чтения истории',async t=>{
  const calls=[];
  let gauge='llamacpp:requests_deferred 0';
  const url=await listen(t,createServer((req,res)=>{
    calls.push(req.url);
    const routes={'/props':{total_slots:1},'/v1/models':{data:[{id:'qwen4'}]},
      '/slots':[{is_processing:true}]};
    if(req.url==='/metrics/prometheus'){
      res.setHeader('content-type','text/plain; version=0.0.4');
      res.end('llamacpp:requests_processing 1\n'+gauge+'\n');
    }else res.end(JSON.stringify(routes[req.url]));
  }));
  const check=()=>inspect(new URL(url).port,{context:65536,engine:'Strata'},'qwen4');
  const local=await check();
  assert.equal(local.busy,true);
  assert.equal(local.queue.limit,2);
  assert.deepEqual(calls,['/v1/models','/props','/slots','/metrics/prometheus']);
  gauge='# HELP llamacpp:requests_deferred Requests waiting their turn';
  assert.equal((await check()).queue.limit,0);
});

test('Физический слот и два места FIFO. Четвёртый получает 429, ответы не смешиваются',async t=>{
  const {call,api,gpu}=await setup(t);
  await call('/worker/poll',gpu,queuedInfo);
  const model=async()=>(await (await call('/v1/capacity')).json()).models[0];
  assert.equal((await model()).total_slots,1);
  assert.equal((await (await call('/props')).json()).total_slots,3);
  const first=submission(call,api,1);
  const job=await (await call('/worker/poll',gpu,queuedInfo)).json();
  assert.equal(job.request.seed,1);
  const second=submission(call,api,2);
  await until(async()=> (await model()).queued===1);
  const third=submission(call,api,3);
  await until(async()=> (await model()).queued===2);
  assert.equal((await model()).free_slots,0);
  assert.equal((await model()).free_phantom_slots,0);
  assert.equal((await submission(call,api,4)).status,429);
  await answer(call,gpu,job);
  for(const n of [2,3]) {
    const next=await (await call('/worker/poll',gpu,queuedInfo)).json();
    assert.equal(next.request.seed,n);
    await answer(call,gpu,next);
  }
  for(const [i,res] of [first,second,third].entries()) assert.equal((await (await res).json()).seed,i+1);
  assert.equal((await model()).queued,0);
  assert.equal((await model()).free_slots,1);
});

test('Ожидание ограничено временем и памятью. Отмена сразу освобождает место',async t=>{
  const {call,api,gpu}=await setup(t,{waitMs:160,maxBytes:200});
  await call('/worker/poll',gpu,{...queuedInfo,busy:true});
  const queued=async()=>(await (await call('/v1/capacity')).json()).models[0].queued;
  assert.equal((await call('/v1/chat/completions',api,{...chat,stop:'x'.repeat(250)})).status,429);
  const cancel=new AbortController();
  const request=submission(call,api,1,{signal:cancel.signal}).catch(e=>e.name);
  await until(async()=>await queued()===1);
  cancel.abort();
  assert.equal(await request,'AbortError');
  await until(async()=>await queued()===0);
  const second=submission(call,api,2);
  await until(async()=>await queued()===1);
  await sleep(180);
  assert.equal(await queued(),0);
  assert.equal((await second).status,504);
});

test('Ожидание использует освободившуюся карту с подходящими моделью и контекстом',async t=>{
  const {call,api,gpu,keys}=await setup(t);
  await call('/worker/poll',gpu,{...queuedInfo,busy:true});
  const other=secret();
  keys.grant('device',other);
  const req=submission(call,api,1);
  await until(async()=> (await (await call('/v1/capacity')).json()).models[0].queued===1);
  assert.deepEqual(await (await call('/worker/poll',other,{...info,context:32768})).json(),{});
  const job=await (await call('/worker/poll',other,info)).json();
  assert.equal(job.request.seed,1);
  await answer(call,other,job);
  assert.equal((await req).status,200);
});

test('Участник и администратор независимо управляют паузой. Ключи и запросы скрыты',async t=>{
  const {call,api,gpu,keys,slots,admin}=await setup(t);
  const id='device-'+digest(gpu).slice(0,12);
  const set=patch=>call('/admin/change',admin,{action:'settings',id,...patch});
  const control=patch=>call('/worker/control',gpu,patch);
  for (const k of [gpu,api,secret()]) {
    assert.equal((await call('/admin/state',k)).status,401);
    assert.equal((await call('/admin/change',k,{action:'invite'})).status,401);
  }
  assert.equal((await call('/v1/capacity',admin)).status,401);
  await call('/worker/poll',gpu,queuedInfo);
  assert.equal((await set({limit:9})).status,400);
  await set({limit:1,alias:'Моя карта'});
  assert.equal((await slots())[0].phantom_slots,1);
  await control({noQueue:true});
  assert.equal((await slots())[0].phantom_slots,0);
  await control({noQueue:false});
  const req=submission(call,api,1);
  const job=await (await call('/worker/poll',gpu,queuedInfo)).json();
  const waiting=submission(call,api,2);
  await until(async()=> (await (await call('/v1/capacity')).json()).models[0].queued===1);
  await control({localPaused:true});
  assert.equal((await waiting).status,503);
  await set({paused:true});
  await set({paused:false});
  assert.equal((await slots()).length,0);
  const state=await (await call('/admin/state',admin)).json();
  assert.equal(state.devices[0].alias,'Моя карта');
  assert.equal(state.devices[0].inFlight,true);
  for(const value of [admin,api,gpu,'ping']) assert.ok(!JSON.stringify(state).includes(value));
  await answer(call,gpu,job);
  assert.equal((await req).status,200);
  await set({paused:true});
  await control({localPaused:false});
  assert.equal((await slots()).length,0);
  assert.equal((await control({paused:false})).status,400);
  await set({paused:false});
  assert.equal((await slots()).length,1);
});

test('Приглашение видно один раз, отзыв ключа карты закрывает текущий запрос',async t=>{
  const {call,keys,gpu,api,admin}=await setup(t);
  const change=body=>call('/admin/change',admin,body);
  const {code,link}=await (await change({action:'invite'})).json();
  const state=await (await call('/admin/state',admin)).json();
  assert.equal(state.invites.length,1);
  assert.ok(!JSON.stringify(state).includes(code));
  await change({action:'revoke',id:state.invites[0].id});
  assert.equal((await call('/account/register',api,{name:'test-user',password:secret(),link,code})).status,403);
  assert.equal((await call('/enroll',code,{device:secret()})).status,401);
  assert.equal((await change({action:'revoke',id:'consumer-'+digest(api).slice(0,12)})).status,404);
  await call('/worker/poll',gpu,queuedInfo);
  const req=submission(call,api,1);
  await call('/worker/poll',gpu,queuedInfo);
  await change({action:'revoke',id:'device-'+digest(gpu).slice(0,12)});
  assert.equal((await req).status,503);
  assert.equal((await call('/worker/poll',gpu,queuedInfo)).status,401);
});

test('Коннектор передаёт поток, вызовы инструментов и завершение, ключи разделены', async t => {
  const {base,gpu,api,call,slots}=await setup(t);
  let forwarded;
  const origin=await listen(t,createServer(async(req,res)=>{
    let body='';
    for await(const part of req) body+=part;
    forwarded={url:req.url, auth:req.headers.authorization, request:JSON.parse(body)};
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: first\n\n');
    await sleep(120);
    res.end('data: [DONE]\n\n');
  }));
  const stop = new AbortController();
  const worker=connect({base,key:gpu,card:info,local:{...info,origin,headers:{Authorization:'Bearer local-only'}},
    signal:stop.signal,log:()=>{}});
  try {
    for(let i=0;i<30 && !(await slots()).length;i++) await sleep(10);
    const request={...chat,stream:true,tools:[{type:'function',function:{name:'example'}}]};
    const response=await call('/v1/chat/completions',api,request);
    const reader=response.body.getReader();
    const first=await reader.read();
    assert.equal(Buffer.from(first.value).toString(),'data: first\n\n');
    assert.equal((await slots())[0].available,false);
    assert.deepEqual(forwarded,{url:'/v1/chat/completions',auth:'Bearer local-only',request});
    assert.equal(Buffer.from((await reader.read()).value).toString(),'data: [DONE]\n\n');
    assert.equal((await reader.read()).done,true);
  } finally { stop.abort(); await worker; }
  assert.equal((await slots()).length,0);
});
