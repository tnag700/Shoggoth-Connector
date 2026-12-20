import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateway } from '../../src/gateway/server.mjs';
import { secret, credentials, digest } from '../../src/gateway/access.mjs';
import { connect } from '../../src/worker/connector.mjs';
import { detectQueue, inspect, serverAddress, catalog } from '../../src/worker/profiles.mjs';

const info = { gpu:'RTX 5070 Ti', vramMiB:16303, context:65536, model:'qwen4', engine:'Basalt' };
const chat = { model: info.model, messages:[{role:'user',content:'ping'}] };
async function listen(t, server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve=>server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-test-'));
  const base = await listen(t, gateway({dir, hold:35, ...options}));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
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
  const primary=secret();
  keys.grant('admin',primary);
  const {token:admin}=await (await call('/admin/login',primary,{})).json();
  return { base, api, gpu, keys, call, slots, admin };
}

test('Без адреса даже старое согласие на установку не запускает коннектор и не меняет привязку',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'connector-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const env={SystemRoot:process.env.SystemRoot,PATH:dir,LOCALAPPDATA:dir,GPU_INSTALL:'Basalt/NVFP4'};
  const storage=join(dir,'ShoggothGateway','private');
  mkdirSync(storage,{recursive:true});
  writeFileSync(join(storage,'approved-Basalt-NVFP4'),'');
  const device=join(storage,'device.dpapi');
  writeFileSync(device,'unchanged');
  for (const action of ['desktop','start','reset']) {
    const child=spawn(process.execPath,['src/worker/connector.mjs',action],{env,windowsHide:true});
    let stderr='';
    child.stderr.on('data',part=>stderr+=part);
    child.stdin.end();
    const [exit]=await once(child,'close');
    assert.equal(exit,1);
    assert.match(stderr,/Укажите адрес/);
    assert.equal(readFileSync(device,'utf8'),'unchanged');
    assert.equal(existsSync(join(storage,'running.pid')),false);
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

test('После потери связи невыданное задание дожидается только своего устройства',async t=>{
  const {call,api,gpu,slots,keys}=await setup(t,{hold:10,ttl:180,waitMs:1800});
  const poll=async key=>(await call('/worker/poll',key,queuedInfo)).json();
  await poll(gpu);
  const ticket='a'.repeat(32);
  const headers={authorization:'Bearer '+api,'x-shoggoth-queue-id':ticket};
  const result=submission(call,api,17,{headers});
  await until(async()=> (await slots())[0]?.available===false);
  await sleep(220);
  assert.deepEqual(await slots(),[]);
  const status=await call('/v1/queue',api,undefined,{headers});
  assert.equal((await status.json()).state,'assigned');
  const second=secret();
  keys.grant('device',second);
  assert.equal((await poll(second)).id,undefined);
  assert.equal((await submission(call,api,18,{headers})).status,409);
  const job=await poll(gpu);
  assert.equal(job.request.seed,17);
  await answer(call,gpu,job);
  assert.equal((await result).status,200);
  assert.equal((await poll(gpu)).id,undefined);
});

test('До выдачи можно дождаться восстановления движка, но остановка снимает задание',async t=>{
  const {call,api,gpu,slots}=await setup(t,{hold:15,waitMs:1500});
  const instance='b'.repeat(32);
  const poll=async ()=>(await call('/worker/poll',gpu,{...queuedInfo,instance})).json();
  await poll();
  for (const reason of ['engine_unavailable','stop']) {
    const result=submission(call,api,37);
    await until(async()=> (await slots())[0]?.available===false);
    await call('/worker/leave',gpu,{instance,reason});
    assert.deepEqual(await slots(),[]);
    const returned=await poll();
    if (reason==='stop') {
      assert.equal(returned.id,undefined);
      assert.equal((await result).status,503);
      continue;
    }
    assert.equal(returned.request?.seed,37);
    await answer(call,gpu,returned);
    assert.equal((await result).status,200);
    assert.equal((await poll()).id,undefined);
  }
});

for (const reason of ['revoke','key_removed','blocked','paused','stop']) {
  test('Резерв отключённого коннектора снимается сразу при '+reason,async t=>{
    const {call,api,gpu,admin,keys,slots}=await setup(t,{hold:10});
    const instance='d'.repeat(32);
    const id='device-'+digest(gpu).slice(0,12);
    const headers={authorization:'Bearer '+api,'x-shoggoth-queue-id':'b'.repeat(32)};
    const state=async()=> (await (await call('/v1/queue',api,undefined,{headers})).json()).state;
    await call('/worker/poll',gpu,{...queuedInfo,instance});
    const result=submission(call,api,38,{headers}).then(r=>r.status,err=>err.name);
    await until(async()=> (await slots())[0]?.available===false);
    await call('/worker/leave',gpu,{instance,reason:'engine_unavailable'});
    await call('/worker/leave',gpu,{instance:'e'.repeat(32),reason:'stop'});
    assert.equal(await state(),'assigned');
    if (reason==='stop') await call('/worker/leave',gpu,{instance,reason});
    if (reason==='key_removed') keys.revoke(id);
    if (reason==='revoke') await call('/admin/change',admin,{action:'revoke',id});
    if (reason==='blocked') await call('/admin/change',admin,{action:'settings',id,trust:reason});
    if (reason==='paused') await call('/worker/control',gpu,{localPaused:true});
    assert.equal(await state(),'unknown');
    assert.equal(await result,503);
  });
}

test('Переподключение не перезапускает таймер задания',async t=>{
  const {call,api,gpu,slots}=await setup(t,{hold:10,timeout:600,waitMs:1500});
  await call('/worker/poll',gpu,queuedInfo);
  const result=submission(call,api,39);
  await until(async()=> (await slots())[0]?.available===false);
  await call('/worker/leave',gpu,{reason:'engine_unavailable'});
  await sleep(350);
  const job=await (await call('/worker/poll',gpu,queuedInfo)).json();
  assert.equal(job.request?.seed,39);
  await sleep(350);
  assert.equal((await answer(call,gpu,job)).status,409);
  assert.equal((await result).status,504);
});

test('Шлюз не выдаёт повторно уже отправленную генерацию после потери связи',async t=>{
  const {call,api,gpu,slots}=await setup(t,{hold:10,ttl:150});
  await call('/worker/poll',gpu,queuedInfo);
  const result=submission(call,api,25);
  const job=await (await call('/worker/poll',gpu,queuedInfo)).json();
  assert.equal(job.request.seed,25);
  await sleep(190);
  assert.deepEqual(await slots(),[]);
  assert.equal((await result).status,503);
  assert.equal((await (await call('/worker/poll',gpu,queuedInfo)).json()).id,undefined);
  assert.equal((await answer(call,gpu,job)).status,409);
});

test('При возврате проверяем контекст устройства, без мест или памяти сразу возвращаем 503',async t=>{
  for (const [server,maxBytes] of [[info,4096],[queuedInfo,1],[queuedInfo,4096]]) {
    const {call,api,gpu,slots}=await setup(t,{hold:10,ttl:170,maxBytes});
    await call('/worker/poll',gpu,server);
    const result=submission(call,api,14);
    await until(async()=> (await slots())[0]?.available===false);
    await sleep(220);
    assert.deepEqual(await slots(),[]);
    const returned=await call('/worker/poll',gpu,{...server,context:4096});
    assert.equal((await returned.json()).id,undefined);
    const response=await result;
    assert.equal(response.status,503);
    const reason=server===info || maxBytes===1 ? 'worker_offline' : 'model_offline';
    assert.equal((await response.json()).error.message,reason);
  }
});

test('Ожидание повторного подключения ограничено бюджетом очереди и снимается при отмене',async t=>{
  const {call,api,gpu,slots}=await setup(t,{hold:10,ttl:160,waitMs:500});
  await call('/worker/poll',gpu,queuedInfo);
  const result=submission(call,api,7);
  await until(async()=> (await slots())[0]?.available===false);
  await sleep(200);
  assert.deepEqual(await slots(),[]);
  await sleep(540);
  await slots();
  assert.equal((await result).status,504);
  await call('/worker/poll',gpu,queuedInfo);
  const stop=new AbortController();
  const canceled=submission(call,api,8,{signal:stop.signal}).catch(e=>e.name);
  await until(async()=> (await slots())[0]?.available===false);
  await sleep(200);
  assert.deepEqual(await slots(),[]);
  stop.abort();
  assert.equal(await canceled,'AbortError');
  await sleep(30);
  assert.equal((await (await call('/worker/poll',gpu,queuedInfo)).json()).id,undefined);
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
  assert.equal((await slots())[0].available,false);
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

test('Поздний running завершённой генерации не занимает свободный слот без очереди',async t=>{
  const {call,api,gpu,slots}=await setup(t);
  const server={model:info.model,context:info.context,engine:'Seppia',queue:{limit:0,reason:'no_slots'}};
  const poll=async extra=>(await call('/worker/poll',gpu,{...server,...extra})).json();
  await poll();
  const first=submission(call,api,1);
  const done=await poll();
  assert.ok(done.id);
  assert.equal((await answer(call,gpu,done)).status,200);
  assert.equal((await first).status,200);

  // The result overtook a heartbeat on another HTTP connection.
  assert.deepEqual(await poll({running:done.id}),{cancel:true});
  assert.equal((await slots())[0].available,true);
  const second=submission(call,api,2);
  const next=await poll();
  assert.equal(next.request.seed,2);
  assert.deepEqual(await poll({running:done.id}),{cancel:true});
  assert.deepEqual(await poll({running:next.id}),{cancel:false});
  assert.equal((await submission(call,api,3)).status,429);
  assert.equal((await answer(call,gpu,next)).status,200);
  assert.equal((await second).status,200);

  // A real busy signal still wins, even with a late ID in the same poll.
  await poll({running:next.id,busy:true});
  await poll({running:next.id});
  assert.equal((await slots())[0].available,false);
  assert.equal((await submission(call,api,4)).status,429);
  await poll();
  assert.equal((await slots())[0].available,true);
});

test('Участник без своей карты получает генерацию по личному ключу только на допущенном сервере',async t=>{
  const {call,api,gpu,admin}=await setup(t);
  const grant=await (await call('/admin/change',admin,{action:'invite'})).json();
  const {token}=await (await call('/account/register','',{...grant,name:'reader',password:secret()})).json();
  const {key}=await (await call('/account/harness-key',token,{})).json();
  const trusted=trust=>call('/admin/change',admin,{action:'settings',id:'device-'+digest(gpu).slice(0,12),trust});
  await trusted('blocked');
  await call('/worker/poll',gpu,info);
  assert.equal((await submission(call,key,20)).status,503);
  await trusted('trusted');
  await call('/worker/poll',gpu,info);
  const request=submission(call,key,21);
  const job=await (await call('/worker/poll',gpu,info)).json();
  assert.equal(job.request.seed,21);
  await answer(call,gpu,job);
  assert.equal((await (await request).json()).seed,21);
  await call('/account/revoke-harness-key',token,{});
  assert.equal((await submission(call,key,22)).status,401);
  assert.equal((await call('/v1/capacity',api)).status,200);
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
  const check=()=>inspect(new URL(url).port,'qwen4',undefined,'openai');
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

test('Обновление дожидается полного SSE-ответа и отключает освободившийся слот', async t=>{
  const {base,gpu,api,call,slots}=await setup(t);
  let drain=false,finish;
  const release=new Promise(resolve=>{finish=resolve;});
  const origin=await listen(t,createServer(async(req,res)=>{
    req.resume();
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: first\n\n');
    await release;
    res.end('data: last\n\ndata: [DONE]\n\n');
  }));
  const stop=new AbortController();
  const worker=connect({base,key:gpu,local:{...info,origin,headers:{}},signal:stop.signal,
    draining:()=>drain,log:()=>{}});
  try {
    await until(async()=> (await slots()).length===1);
    const response=await call('/v1/chat/completions',api,{...chat,stream:true});
    const result=response.text();
    drain=true;
    await sleep(100);
    assert.equal((await slots())[0].available,false);
    finish();
    assert.equal(await result,'data: first\n\ndata: last\n\ndata: [DONE]\n\n');
    await until(async()=> (await slots()).length===0);
  } finally { finish(); stop.abort(); await worker; }
});

test('Запрос из открытого poll при перезапуске отрабатывает ровно один раз', async t=>{
  const {base,gpu,api,call,slots}=await setup(t,{hold:1500});
  let drain=false,requests=0;
  const origin=await listen(t,createServer((req,res)=>{
    req.resume();
    requests++;
    res.writeHead(200,{'content-type':'application/json'});
    res.end('{"choices":[]}');
  }));
  const stop=new AbortController();
  const worker=connect({base,key:gpu,local:{...info,origin,headers:{}},signal:stop.signal,
    draining:()=>drain,log:()=>{}});
  try {
    await until(async()=> (await slots()).length===1);
    drain=true;
    const response=await call('/v1/chat/completions',api,chat);
    assert.deepEqual(await response.json(),{choices:[]});
    await until(async()=> (await slots()).length===0);
    assert.equal(requests,1);
  } finally { stop.abort(); await worker; }
});

test('Предложение можно получить снова до выдачи, тело получает только его устройство и только один раз', async t=>{
  const {call,api,gpu,keys,slots}=await setup(t);
  const poll=async()=> (await call('/worker/poll',gpu,{...info,jobDownload:1})).json();
  await poll();
  const response=call('/v1/chat/completions',api,chat);
  const offer=await poll();
  assert.ok(offer.id);
  assert.equal(offer.download,true);
  assert.equal(offer.request,undefined);
  assert.deepEqual(await poll(),offer);
  const download=key=>call('/worker/job',key,undefined,{
    method:'POST',headers:{authorization:'Bearer '+key,'x-job-id':offer.id}});
  const other=secret();
  keys.grant('device',other);
  assert.equal((await download(other)).status,409);
  const job=await (await download(gpu)).json();
  assert.deepEqual(job.request,chat);
  assert.equal((await download(gpu)).status,409);
  assert.equal((await answer(call,gpu,job)).status,200);
  assert.equal((await response).status,200);
  assert.equal((await slots())[0].available,true);
});

test('Запоздалый опрос не сбрасывает уже начатую загрузку', async t=>{
  const {call,api,gpu}=await setup(t);
  const instance='1'.repeat(32);
  const poll=async (pollSequence,extra={})=>(await call('/worker/poll',gpu,{
    ...info,jobDownload:1,instance,pollSequence,...extra
  })).json();
  await poll(1);
  const result=submission(call,api,41);
  const offer=await poll(3);
  const download=await call('/worker/job',gpu,undefined,{
    method:'POST',headers:{authorization:'Bearer '+gpu,'x-job-id':offer.id}});
  const job=await download.json();
  assert.equal(job.request.seed,41);
  assert.deepEqual(await poll(4,{running:job.id}),{cancel:false});
  // Запоздалый запрос из того же процесса и опрос от другого экземпляра.
  assert.deepEqual(await poll(2),{retry:true});
  assert.deepEqual(await poll(5,{instance:'2'.repeat(32)}),{retry:true});
  assert.equal((await answer(call,gpu,job)).status,200);
  assert.equal((await result).status,200);
});

test('При смене экземпляра до выдачи старое предложение теряет силу', async t=>{
  const {call,api,gpu}=await setup(t);
  const poll=async instance=>(await call('/worker/poll',gpu,{...info,jobDownload:1,instance})).json();
  const download=id=>call('/worker/job',gpu,undefined,{
    method:'POST',headers:{authorization:'Bearer '+gpu,'x-job-id':id}});
  const first='1'.repeat(32), second='2'.repeat(32);
  await poll(first);
  const result=submission(call,api,42).catch(err=>err.name);
  const previous=await poll(first);
  const current=await poll(second);
  assert.ok(previous.id && current.id);
  assert.equal((await download(previous.id)).status,409);
  const job=await (await download(current.id)).json();
  assert.equal(job.request.seed,42);
  await answer(call,gpu,job);
  assert.equal((await result).status,200);
});

test('Повреждённое тело задания не попадает в журнал коннектора', async t=>{
  const stop=new AbortController();
  const lines=[],events=[];
  let offered=false;
  const base=await listen(t,createServer(async(req,res)=>{
    let bytes='';
    for await (const part of req) bytes+=part;
    if (req.url==='/worker/job') return res.end('{"request":CANARY}');
    if (req.url==='/worker/poll' && !JSON.parse(bytes).running) {
      if (offered) stop.abort();
      else {
        offered=true;
        return res.end(JSON.stringify({id:'job',requestId:'0123456789ab',model:info.model,download:true}));
      }
    }
    res.end('{}');
  }));
  await connect({base,key:secret(),local:info,log:line=>lines.push(line),diagnostic:(...args)=>events.push(args),
    signal:AbortSignal.any([stop.signal,AbortSignal.timeout(3000)])});
  assert.equal(stop.signal.aborted,true);
  assert.doesNotMatch(JSON.stringify({lines,events}),/CANARY/);
  assert.deepEqual(events.map(([event,,,label])=>[event,label]),[
    ['job_start','0123456789ab'],['job_download_failed','0123456789ab']
  ]);
});

test('До загрузки всего задания коннектор подтверждает его ID и принимает отмену', async t => {
  const {base,api,gpu,call,slots}=await setup(t);
  const stop=new AbortController();
  const calls=[];
  const origin=await listen(t,createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    calls.push(JSON.parse(body).messages[0].content.length);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end('{"choices":[]}');
  }));

  // Задерживаем последнюю часть настоящего ответа шлюза, пока коннектор
  // не подтвердит выдачу на другом соединении. Второй запрос отменяет клиент.
  let pending;
  let downloads=0;
  const cancel=new AbortController();
  const heartbeats=[];
  const proxy=await listen(t,createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    const upstream=await fetch(base+req.url,{method:'POST',body,headers:{
      authorization:req.headers.authorization,
      'x-job-id':req.headers['x-job-id']??'', 'x-engine-status':req.headers['x-engine-status']??''
    }});
    const text=await upstream.text();
    if (req.url==='/worker/job') {
      downloads++;
      pending={res,text,id:req.headers['x-job-id']};
      res.writeHead(upstream.status);
      res.write(text.slice(0,100));
      return;
    }
    if (pending && req.url==='/worker/poll' && JSON.parse(body).running===pending.id) {
      heartbeats.push(pending.id);
      if (heartbeats.length===1) pending.res.end(pending.text.slice(100));
      else {
        // With node --expose-gc, exercise cancellation after the headers and
        // a collection while the response body is still open.
        global.gc?.();
        cancel.abort();
      }
      pending=undefined;
    }
    res.writeHead(upstream.status);
    res.end(text);
  }));
  const worker=connect({base:proxy,key:gpu,local:{...info,origin,headers:{}},signal:stop.signal,log:()=>{}});
  try {
    await until(async()=> (await slots())[0]?.available);
    const request={...chat,messages:[{role:'user',content:'x'.repeat(1_500_000)}]};
    const response=await call('/v1/chat/completions',api,request);
    assert.deepEqual(await response.json(),{choices:[]});
    assert.equal(heartbeats.length,1);
    await until(async()=> (await slots())[0]?.available);
    await assert.rejects(call('/v1/chat/completions',api,request,{signal:AbortSignal.any([
      cancel.signal,AbortSignal.timeout(5000)])}),{name:'AbortError'});
    for(let i=0;i<80 && !(await slots())[0]?.available;i++) await sleep(50);
    assert.equal((await slots())[0].available,true);
    assert.equal(downloads,2);
    assert.deepEqual(calls,[1_500_000]);
  } finally { stop.abort(); await worker; }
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
  const worker=connect({base,key:gpu,local:{...info,origin,headers:{Authorization:'Bearer local-only'}},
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

test('Готовый сервер без NVIDIA. Выбор нескольких моделей и один общий слот',async t=>{
  const {call,api,gpu,base,slots,admin}=await setup(t);
  const served=[];
  const origin=await listen(t,createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer engine-only');
    res.setHeader('content-type','application/json');
    if(req.url==='/llm/v1/models') return res.end(JSON.stringify({data:[
      {id:'a',context_length:8192,input_modalities:['text']},
      {id:'org/b',max_model_len:16384,architecture:{input_modalities:['text','image']},supports_tools:true},{id:'a'},{id:'private'},{id:42}
    ]}));
    if(req.url==='/llm/v1/chat/completions'){
      let body='';
      for await(const part of req) body+=part;
      served.push(JSON.parse(body).model);
      return res.end(JSON.stringify({choices:[]}));
    }
    res.writeHead(404).end();
  }));
  const addr=origin+'/llm/v1/';
  assert.equal(serverAddress(addr),origin+'/llm');
  assert.equal(serverAddress('8080'),'http://127.0.0.1:8080');
  for(const s of ['http://name:secret@localhost','ftp://localhost','https://server/?token=key','https://server/#secret','99999'])
    assert.throws(()=>serverAddress(s));
  assert.deepEqual((await catalog(addr,'engine-only')).map(m=>m.id),['a','org/b','private']);
  await assert.rejects(inspect(addr,undefined,'engine-only'),/Выберите/);
  const local=await inspect(addr,['a','org/b'],'engine-only');
  local.description='AMD · тестовый сервер';
  const stop=new AbortController();
  const worker=connect({base,key:gpu,local,signal:stop.signal,log:()=>{}});
  try {
    for(let i=0;i<60 && !(await slots()).length;i++) await sleep(15);
    const capacity=await (await call('/v1/capacity')).json();
    assert.equal(capacity.slots.length,1);
    assert.deepEqual(capacity.models.map(m=>[m.id,m.n_ctx]),[['a',8192],['org/b',16384]]);
    assert.equal(capacity.slots[0].description,local.description);
    assert.equal(capacity.slots[0].owner,null);
    assert.equal(capacity.slots[0].gpu,undefined);
    assert.equal(capacity.slots[0].details,undefined);
    const {servers}=await (await call('/v1/servers')).json();
    assert.equal(servers[0].protocol,'openai');
    assert.equal(servers[0].details.models[1].max_model_len,16384);
    assert.deepEqual(capacity.models.map(m=>m.capabilities),[{vision:false},{vision:true,tools:true,confidence:{vision:'declared',tools:'declared'}}]);
    assert.deepEqual(servers[0].capabilitiesByModel['org/b'],capacity.models[1].capabilities);
    assert.equal(servers[0].imageTransport,true);
    const scopedModels=await (await call('/'+capacity.models[1].path+'/models')).json();
    assert.deepEqual(scopedModels.data.map(m=>m.capabilities),[{vision:true,tools:true,confidence:{vision:'declared',tools:'declared'}}]);
    assert.equal((await call('/v1/servers',gpu)).status,401);
    assert.ok(!JSON.stringify(servers).includes('private'));
    assert.equal((await (await call('/admin/state',admin)).json()).devices[0].info.description,local.description);
    for(const text of ['engine-only',origin,'private']) assert.ok(!JSON.stringify(capacity).includes(text));
    const path='/'+capacity.models[1].path;
    const scoped=await (await call(path+'/capacity')).json();
    assert.equal(scoped.models.length,1);
    assert.equal(scoped.slots[0].model,'org/b');
    assert.equal((await call(path+'/chat/completions',api,{...chat,model:'org/b'})).status,200);
    assert.equal((await call('/v1/chat/completions',api,{...chat,model:'private'})).status,503);
    assert.deepEqual(served,['org/b']);
  } finally {stop.abort();await worker;}
});

test('Несколько моделей сервера делят общую очередь, описание и список проверяются',async t=>{
  const {call,api,gpu}=await setup(t);
  const poll=body=>call('/worker/poll',gpu,body);
  const server={model:'a',context:4096,engine:'OpenAI',queue:{limit:1,reason:'explicit'},
    models:[{id:'a',context:4096},{id:'b',context:8192}],busy:true};
  for(const description of ['x'.repeat(201),'a\nb',false,{},null])
    assert.equal((await poll({...server,models:[{...server.models[0],description}]})).status,400);
  for(const patch of [{description:'x'.repeat(201)},{description:'a\nb'},{models:[]},{models:[...server.models,...server.models]},
    {models:[{id:'c',context:512}]},{gpu:'NVIDIA'},{models:[server.models[0],{id:'bad id',context:8192}]}])
    assert.equal((await poll({...server,...patch})).status,400);
  assert.equal((await poll(server)).status,200);
  const cap=async()=> (await (await call('/v1/capacity')).json()).models;
  const waiting=call('/v1/chat/completions',api,{...chat,model:'a'});
  for(let i=0;i<50 && (await cap())[0].queued===0;i++) await sleep(10);
  assert.deepEqual((await cap()).map(m=>m.free_phantom_slots),[0,0]);
  assert.equal((await call('/v1/chat/completions',api,{...chat,model:'b'})).status,429);
  const job=await (await poll({...server,busy:false})).json();
  assert.equal(job.request.model,'a');
  assert.deepEqual((await cap()).map(m=>m.free_slots),[0,0]);
  await answer(call,gpu,job);
  assert.equal((await waiting).status,200);
});

test('Диагностика готового сервера работает без nvidia-smi и без локальной установки',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'connector-empty-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const url=await listen(t,createServer((req,res)=>{
    if(req.url!=='/v1/models') return res.writeHead(404).end();
    res.end(JSON.stringify({data:[{id:'rx-test',context_length:32768}]}));
  }));
  const env={SystemRoot:process.env.SystemRoot, PATH:dir, LOCALAPPDATA:dir, GPU_SERVER:url+'/v1'};
  const run=async action=>{
    const child=spawn(process.execPath,['src/worker/connector.mjs',action],{env,windowsHide:true});
    let stdout='',stderr='';
    child.stdout.on('data',part=>stdout+=part);
    child.stderr.on('data',part=>stderr+=part);
    child.stdin.end();
    const [exit]=await once(child,'exit');
    assert.equal(exit,0,stderr);
    return stdout;
  };
  if (process.platform==='win32') {
    // The first settings save must work even before the user supplies a server.
    env.GPU_SERVER='';
    const welcome=JSON.parse(await run('info'));
    assert.equal(welcome.needsServer,true);
    assert.ok(existsSync(join(dir,'ShoggothGateway','private')));
    writeFileSync(join(dir,'ShoggothGateway','private','ui.json'),JSON.stringify({server:url}));
    env.GPU_SERVER=url;
  }
  assert.deepEqual(JSON.parse(await run('catalog')),{protocol:'openai',models:['rx-test']});
  assert.match(await run('plan'),/rx-test/);
  if(process.platform==='win32'){
    const server=JSON.parse(await run('info'));
    assert.deepEqual(server.models,['rx-test']);
    assert.equal(server.context,32768);
    assert.equal(server.origin,url);
    for (const field of ['gpu','memory','free','disk','ram']) assert.ok(!(field in server));
  }
});

const pixel='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const visionChat={...chat,messages:[{role:'user',content:[
  {type:'text',text:'private prompt'},{type:'image_url',image_url:{url:pixel}}]}]};

test('Смешанный пул сохраняет изображение при ожидании и не выдаёт его старому коннектору',async t=>{
  const {call,api,gpu,keys,slots}=await setup(t);
  const post=()=>call('/v1/chat/completions',api,visionChat);
  await call('/worker/poll',gpu,queuedInfo);
  const legacy=await post();
  assert.equal(legacy.status,503);
  assert.equal((await legacy.json()).error.message,'connector_update_required');
  const second=secret();
  keys.grant('device',second);
  const modern={...queuedInfo,chatParts:1};
  await call('/worker/poll',second,modern);
  const first=post();
  await until(async()=> (await slots()).some(s=>!s.available));
  const pending=post();
  await until(async()=> (await (await call('/v1/models')).json()).data[0].queued===1);
  assert.ok(!(await (await call('/worker/poll',gpu,queuedInfo)).json()).id);
  for (const promise of [first,pending]) {
    const job=await (await call('/worker/poll',second,modern)).json();
    assert.deepEqual(job.request,visionChat);
    await answer(call,second,job);
    assert.equal((await promise).status,200);
  }
  const changed=post();
  await until(async()=> (await slots()).some(s=>!s.available));
  assert.ok(!(await (await call('/worker/poll',second,queuedInfo)).json()).id);
  assert.equal((await (await changed).json()).error.message,'connector_update_required');
});

test('Шлюз и коннектор передают изображение, при HTTP 400 от движка возвращают только разрешённый param',async t=>{
  const {base,gpu,api,call,slots}=await setup(t);
  let forwarded;
  const marker=secret();
  const origin=await listen(t,createServer(async(req,res)=>{
    const chunks=[];
    for await(const part of req) chunks.push(part);
    forwarded=JSON.parse(Buffer.concat(chunks).toString());
    const param=forwarded.seed===1 ? 'messages[0].content[1].image_url' : marker;
    res.writeHead(400,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{message:marker+(forwarded.seed===3?'x'.repeat(65536):''),
      param:forwarded.seed===3?'temperature':param}}));
  }));
  const stop=new AbortController();
  const worker=connect({base,key:gpu,local:{...info,origin,headers:{}},signal:stop.signal,log:()=>{}});
  try {
    for (const seed of [1,2,3]) {
      await until(async()=> (await slots())[0]?.available);
      const body={...visionChat,seed};
      const response=await call('/v1/chat/completions',api,body);
      assert.equal(response.status,400);
      assert.deepEqual(forwarded,body);
      const error=(await response.json()).error;
      assert.equal(error.message,'local_engine_failed');
      assert.equal(error.param,seed===1?'messages[0].content[1].image_url':undefined);
      assert.ok(!JSON.stringify(error).includes(marker));
    }
  } finally { stop.abort(); await worker; }
});

test('Поток проходит без изменений, замеры видны в обзоре, API и у администратора',async t=>{
  const {api,gpu,admin,call}=await setup(t);
  const poll={...info,connectorVersion:'1.14.0'};
  await call('/worker/poll',gpu,poll);
  const result=call('/v1/chat/completions',api,{...chat,stream:true});
  const job=await (await call('/worker/poll',gpu,poll)).json();
  assert.ok(job.id);
  await call('/worker/poll',gpu,{...poll,running:job.id,live:{generated:123,prompt:'PRIVATE'}});
  const overview=async()=> (await (await call('/worker/overview',gpu,{})).json()).servers[0].performance;
  assert.deepEqual((await overview()).live,{model:info.model,generated:123});
  const body=['{"choices":[{"delta":{"content":"PRIVATE"}}]}',
    '{"timings":{"predicted_n":20,"predicted_ms":250},"choices":[{"finish_reason":"stop"}]}',
    '{"usage":{"completion_tokens":20}}','[DONE]'].map(line=>'data: '+line+'\n\n').join('');
  const upload=await call('/worker/result',gpu,{}, {body,headers:{
    authorization:'Bearer '+gpu,'x-job-id':job.id,'x-engine-status':'200'}});
  assert.equal(upload.status,200);
  assert.equal(await (await result).text(),body);
  const stats=await overview();
  assert.equal(stats.live,undefined);
  assert.equal(stats.models[0].decodeTps,80);
  assert.equal(stats.models[0].outputTokens,20);
  assert.equal(JSON.stringify(stats).includes('PRIVATE'),false);
  assert.deepEqual((await (await call('/v1/servers')).json()).servers[0].performance,stats);
  assert.deepEqual((await (await call('/admin/state',admin)).json()).devices[0].performance,stats);
});

test('Пассивное подтверждение доходит до каталога и обзора только для текущей модели',async t=>{
  const {api,gpu,call,admin}=await setup(t);
  const poll={...info,engine:'OpenAI',protocol:'openai',chatParts:1,connectorVersion:'1.14.1',
    models:[{id:info.model,context:info.context},{id:'other',context:8192}],
    details:{models:[{id:info.model,owned_by:'strata'}]}};
  const get=async path=>(await call(path)).json();
  const caps=async()=> (await get('/v1/servers')).servers[0].capabilitiesByModel;
  await call('/worker/poll',gpu,poll);
  assert.deepEqual(await caps(),{qwen4:{},other:{}});
  assert.equal((await get('/v1/servers')).servers[0].engine,'Strata');
  const body={...visionChat,tools:[{type:'function',function:{name:'example',parameters:{type:'object'}}}]};
  const answer=JSON.stringify({choices:[{message:{tool_calls:[{type:'function',
    function:{name:'example',arguments:'{}'}}]},finish_reason:'tool_calls'}],
    usage:{prompt_tokens_details:{image_tokens:123}}});
  async function complete(nextPoll,status='200') {
    const result=call('/v1/chat/completions',api,body);
    const job=await (await call('/worker/poll',gpu,poll)).json();
    assert.ok(job.id);
    if (nextPoll) await call('/worker/poll',gpu,{...nextPoll,running:job.id});
    const upload=await call('/worker/result',gpu,{}, {body:answer,headers:{
      authorization:'Bearer '+gpu,'x-job-id':job.id,'x-engine-status':status}});
    assert.equal(upload.status,200);
    const text=await (await result).text();
    if (status==='200') assert.equal(text,answer);
  }
  await complete(null,'400');
  assert.deepEqual(await caps(),{qwen4:{},other:{}});
  await complete(null);
  await call('/worker/poll',gpu,{...poll,details:undefined});
  const rich={vision:true,tools:true,confidence:{vision:'confirmed',tools:'confirmed'}};
  const expected={qwen4:rich,other:{}};
  assert.deepEqual(await caps(),expected);
  assert.deepEqual((await (await call('/admin/state',admin)).json()).devices[0].capabilitiesByModel,expected);
  const overview=await (await call('/worker/overview',gpu,{})).json();
  assert.deepEqual(overview.servers[0].models[0].capabilities,rich);
  assert.deepEqual((await get('/v1/models')).data.find(m=>m.id===info.model).capabilities,rich);
  assert.deepEqual((await get('/v1/capacity')).models.find(m=>m.id===info.model).capabilities,rich);
  await call('/worker/poll',gpu,{...poll,models:undefined});
  const props=await get('/v1/props');
  assert.deepEqual(props.modalities,{vision:true});
  assert.deepEqual(props.chat_template_caps,{supports_tool_calls:true});
  const disabled={...poll,details:{models:[{id:info.model,owned_by:'strata',has_vision:false,has_tools:false}]}};
  await call('/worker/poll',gpu,disabled);
  assert.deepEqual((await caps()).qwen4,{vision:false,tools:false,parallelToolCalls:false});
  await complete({...poll,engineName:'PolyStrata'});
  assert.deepEqual(await caps(),{qwen4:{},other:{}});
  assert.equal((await get('/v1/servers')).servers[0].engine,'PolyStrata');
  await call('/worker/poll',gpu,{...poll,engineName:'PRIVATE'});
  assert.equal((await get('/v1/servers')).servers[0].engine,'Strata');
  await complete(null);
  await call('/worker/leave',gpu,{});
  await call('/worker/poll',gpu,poll);
  assert.deepEqual(await caps(),{qwen4:{},other:{}});
});

function tracked(call,key,id,prefix='') {
  const headers={authorization:'Bearer '+key,'x-shoggoth-queue-id':id};
  return {
    submit:(body=chat,signal)=>call(prefix+'/v1/chat/completions',key,body,{headers,signal}),
    read:async()=> (await call(prefix+'/v1/queue',key,undefined,{headers})).json()
  };
}

test('Персональная позиция, разделение по ключу и маршруту, выдача и очистка',async t=>{
  const {call,api,gpu,keys}=await setup(t);
  const other=secret();
  keys.grant('consumer',other);
  const prefix='/p/'+Buffer.from(chat.model).toString('base64url');
  const id='a'.repeat(32);
  const first=tracked(call,api,id,prefix), second=tracked(call,api,'b'.repeat(32),prefix);
  await call('/worker/poll',gpu,{...queuedInfo,busy:true});
  const one=first.submit({...chat,seed:1});
  await until(async()=> (await first.read()).position===1);
  const two=second.submit({...chat,seed:2});
  await until(async()=> (await second.read()).position===2);
  assert.deepEqual(await first.read(),{state:'waiting',position:1,ahead:0});
  assert.deepEqual(await second.read(),{state:'waiting',position:2,ahead:1});
  assert.deepEqual(await tracked(call,other,id,prefix).read(),{state:'unknown'});
  assert.deepEqual(await tracked(call,api,id).read(),{state:'unknown'});
  assert.equal((await first.submit()).status,409);
  assert.equal((await call('/v1/queue',secret())).status,401);
  assert.equal((await call('/v1/queue')).status,400);
  assert.equal((await tracked(call,api,'invalid').submit()).status,400);
  const job=await (await call('/worker/poll',gpu,queuedInfo)).json();
  assert.deepEqual(job.request,{...chat,seed:1});
  assert.deepEqual(await first.read(),{state:'assigned'});
  assert.equal((await first.submit()).status,409);
  assert.deepEqual(await second.read(),{state:'waiting',position:1,ahead:0});
  await answer(call,gpu,job);
  assert.equal((await one).status,200);
  assert.deepEqual(await first.read(),{state:'unknown'});
  const next=await (await call('/worker/poll',gpu,queuedInfo)).json();
  await answer(call,gpu,next);
  assert.equal((await two).status,200);
  assert.deepEqual(await second.read(),{state:'unknown'});
});

test('Учитываются только общие исполнители, после отмены и тайм-аута место исчезает',async t=>{
  const {call,api,gpu,keys}=await setup(t,{waitMs:1350});
  const other=secret();
  keys.grant('device',other);
  const multi={...queuedInfo,busy:true,models:[{id:info.model,context:info.context},{id:'small',context:8192}]};
  await call('/worker/poll',gpu,multi);
  await call('/worker/poll',other,{...queuedInfo,model:'other',busy:true});
  const detached=tracked(call,api,'a'.repeat(32));
  const first=tracked(call,api,'b'.repeat(32));
  const second=tracked(call,api,'c'.repeat(32));
  const abort=new AbortController();
  const a=detached.submit({...chat,model:'other'});
  await until(async()=> (await detached.read()).position===1);
  const b=first.submit({...chat,model:'small'},abort.signal).catch(e=>e.name);
  await until(async()=> (await first.read()).position===1);
  const c=second.submit();
  await until(async()=> (await second.read()).position===2);
  assert.equal((await second.read()).ahead,1);
  const view=await (await call('/worker/overview',gpu,{})).json();
  assert.deepEqual(view.queue.map(q=>[q.model,q.position,q.ahead]),
    [['other',1,0],['small',1,0],[info.model,2,1]]);
  assert.ok(view.queue.every(q=>!('ticket' in q)));
  abort.abort();
  assert.equal(await b,'AbortError');
  await until(async()=> (await second.read()).position===1);
  assert.deepEqual(await first.read(),{state:'unknown'});
  assert.equal((await a).status,504);
  assert.equal((await c).status,504);
  assert.deepEqual(await second.read(),{state:'unknown'});
});

test('Обычный запрос занимает место, отказ 429 не создаёт билет, после отмены место пересчитывается',async t=>{
  const {call,api,gpu}=await setup(t);
  await call('/worker/poll',gpu,{...queuedInfo,busy:true});
  const controller=new AbortController();
  const legacy=submission(call,api,0,{signal:controller.signal}).catch(error=>error.name);
  await until(async()=> (await (await call('/v1/capacity')).json()).models[0].queued===1);
  const a=tracked(call,api,'1'.repeat(32)), b=tracked(call,api,'2'.repeat(32));
  const pending=a.submit({...chat,seed:1});
  await until(async()=> (await a.read()).position===2);
  assert.equal((await b.submit()).status,429);
  assert.deepEqual(await b.read(),{state:'unknown'});
  controller.abort();
  assert.equal(await legacy,'AbortError');
  await until(async()=> (await a.read()).position===1);
  const job=await (await call('/worker/poll',gpu,queuedInfo)).json();
  assert.equal(job.request.seed,1);
  await answer(call,gpu,job);
  assert.equal((await pending).status,200);
  assert.deepEqual(await a.read(),{state:'unknown'});
});
