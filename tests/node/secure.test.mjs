import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {gateway} from '../../src/gateway/server.mjs';
import {security} from '../../src/gateway/security.mjs';
import {credentials,secret,digest} from '../../src/gateway/access.mjs';

const info={gpu:'NVIDIA RTX',engine:'Basalt',model:'test',context:8192,vramMiB:16303,queue:{limit:2,reason:'basalt'}};
const chat={model:'test',messages:[{role:'user',content:'audit-canary'}],max_tokens:5};
const postChat='/v1/chat/completions';
async function setup(t,prepare) {
  const dir=mkdtempSync(join(tmpdir(),'gateway-policy-'));
  const keys=credentials(dir),primary=secret(),consumer=secret(),device=secret();
  keys.grant('admin',primary);
  keys.grant('device',device);
  keys.grant('consumer',consumer);
  prepare?.({dir,keys,consumer,device});
  const server=gateway({dir,hold:15});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const call=async(path,key,body)=>{
    const response=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key},
      body:body&&JSON.stringify(body),signal:AbortSignal.timeout(3500)});
    return {status:response.status,...await response.json()};
  };
  const {token,until,status}=await call('/admin/login',primary,{});
  assert.equal(status,200);
  const change=body=>call('/admin/change',token,body);
  const id=digest(device).slice(0,12);
  const set=trust=>change({action:'settings',id:'device-'+id,trust});
  return {dir,call,primary,device,consumer,id,token,until,change,set,keys};
}

test('Ключ администратора открывает часовой сеанс, выход и отзыв закрывают доступ',async t=>{
  const {call,primary,token,until,keys,device,consumer}=await setup(t);
  assert.notEqual(token,primary);
  assert.ok(until>Date.now()+3590000 && until<=Date.now()+3600000);
  assert.equal((await call('/admin/state',primary)).status,401);
  for(const key of [device,consumer,token,'']) {
    assert.equal((await call('/admin/login',key,{})).status,401);
  }
  assert.equal((await call('/admin/state',token)).status,200);
  assert.equal((await call('/admin/logout',token,{})).status,200);
  assert.equal((await call('/admin/state',token)).status,401);
  const next=await call('/admin/login',primary,{});
  assert.equal(next.status,200);
  assert.notEqual(next.token,token);
  keys.revoke('admin-'+digest(primary).slice(0,12));
  assert.equal((await call('/admin/state',next.token)).status,401);
  assert.equal((await call('/admin/login',primary,{})).status,401);
});

test('Ограничение ошибочных входов не блокирует владельца и не пишет ключ в журнал',async t=>{
  const {call,primary,dir}=await setup(t);
  const invalid=secret();
  for(let i=0;i<5;i++) assert.equal((await call('/admin/login',invalid,{})).status,401);
  assert.equal((await call('/admin/login',invalid,{})).status,429);
  assert.equal((await call('/admin/login',primary,{})).status,200);
  const journal=readFileSync(join(dir,'security.jsonl'),'utf8');
  assert.equal(journal.split('admin.denied').length-1,5);
  assert.ok(!journal.includes(primary) && !journal.includes(invalid));
});

test('После обновления общий ключ работает без квот, прежний проектный ключ не получает весь пул',async t=>{
  const scoped=secret();
  const {call,keys,dir,consumer,device,token,change,set}=await setup(t,({dir,keys,consumer,device})=>{
    keys.grant('consumer',scoped);
    for(const [key,devices] of [[consumer,null],[scoped,[digest(device).slice(0,12)]]]) {
      const id='consumer-'+digest(key).slice(0,12);
      writeFileSync(join(dir,'project-'+id+'.json'),JSON.stringify({
        id,devices,day:new Date().toISOString().slice(0,10),requests:1,usedRequests:1,tokens:1,seconds:10
      }));
    }
    writeFileSync(join(dir,'policy-'+digest(device).slice(0,12)+'.json'),JSON.stringify({trust:'project'}));
  });
  assert.equal((await call('/worker/poll',device,{...info,busy:true})).paused,true);
  const state=await call('/admin/state',token);
  assert.equal(state.devices[0].trust,'blocked');
  assert.equal('projects' in state,false);
  assert.equal((await call('/v1/capacity',consumer)).slots.length,0);
  assert.equal((await set('project')).status,400);
  assert.equal((await change({action:'project-create',name:'test',devices:[],requests:0,tokens:0,seconds:20})).status,400);
  await set('trusted');
  assert.equal((await call('/v1/capacity',consumer)).slots.length,1);
  assert.equal((await call('/v1/capacity',scoped)).status,401);
  assert.equal((await call(postChat,scoped,chat)).status,401);
  assert.equal(keys.allowed('consumer',scoped),false);
  const waiting=call(postChat,consumer,chat);
  await waitForQueue(call,consumer);
  await set('blocked');
  assert.equal((await waiting).status,503);
  assert.equal(JSON.parse(readFileSync(join(dir,'project-consumer-'+digest(consumer).slice(0,12)+'.json'),'utf8')).usedRequests,1);
});

async function waitForQueue(call,consumer) {
  for(let i=0;i<60;i++) {
    if((await call('/v1/capacity',consumer)).models[0]?.queued===1) return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.fail('Запрос не встал в очередь');
}

test('Снятие допуска прерывает выдачу, журнал не содержит запросы и ключи',async t=>{
  const {call,set,device,consumer,token,dir}=await setup(t);
  await set('trusted');
  await call('/worker/poll',device,{...info,busy:true});
  assert.equal((await call('/worker/control',device,{trust:'trusted'})).status,400);
  const first=call(postChat,consumer,chat);
  await waitForQueue(call,consumer);
  const job=await call('/worker/poll',device,info);
  assert.ok(job.id);
  await set('blocked');
  assert.equal((await first).status,503);
  assert.equal((await call('/worker/poll',device,{...info,running:job.id})).cancel,true);
  const {events}=await call('/admin/state',token);
  assert.ok(events.some(e=>e.action==='admin.settings'));
  const log=readFileSync(join(dir,'security.jsonl'),'utf8');
  for(const s of [token,consumer,device,'audit-canary']) assert.ok(!log.includes(s));
});

test('Удаление требует подтверждения, отзывает доступ и освобождает логин без потери истории',async t=>{
  const {call,change,token,device,dir,consumer,primary,keys}=await setup(t);
  const name='owner',password=secret();
  const register=async password=>call('/account/register','',{...await change({action:'invite'}),name,password,remember:true});
  const owner=await register(password);
  const browser=await call('/account/login','',{name,password});
  const pending=await call('/account/pair',owner.token,{});
  const first=secret(),second=secret();
  const {id}=await call('/account/connect',owner.token,{device:first});
  await call('/account/connect',owner.token,{device:second});
  await change({action:'settings',id:'device-'+id,trust:'trusted'});
  await call('/worker/poll',first,info);
  const state=()=>call('/admin/state',token);
  const before=await state();
  const {accountId}=before.accounts[0];
  const remove={action:'delete_member',name,accountId,confirm:name};
  assert.equal((await call('/admin/change',owner.token,remove)).status,401);
  assert.equal((await change({...remove,confirm:undefined})).status,400);
  assert.equal((await change({...remove,confirm:'other'})).status,400);
  assert.equal((await change({...remove,accountId:undefined})).status,400);
  assert.equal((await call('/worker/control',first,{})).trust,'trusted');
  assert.equal((await call('/account/devices',browser.token,{})).devices.length,2);

  const generating=call(postChat,consumer,chat);
  const job=await call('/worker/poll',first,info);
  assert.ok(job.id);
  assert.equal((await change(remove)).status,200);
  assert.equal((await generating).status,503);
  assert.equal((await change(remove)).status,404);
  const after=await state();
  assert.deepEqual(after.accounts,[]);
  assert.deepEqual(after.devices.map(d=>d.id),[digest(device).slice(0,12)]);
  assert.deepEqual(after.models,[]);
  assert.deepEqual(after.events.slice(-before.events.length),before.events);
  const deletions=after.events.filter(e=>e.action==='admin.delete_member');
  assert.equal(deletions.length,1);
  assert.equal(deletions[0].subject,name);
  assert.equal(deletions[0].actor,digest(primary).slice(0,12));
  assert.ok(!existsSync(join(dir,'member-'+name+'.json')));
  assert.ok(!existsSync(join(dir,'policy-'+id+'.json')));
  for (const key of [first,second]) assert.equal((await call('/worker/control',key,{})).status,401);
  assert.equal((await call('/worker/control',device,{})).status,200);
  assert.ok(keys.allowed('consumer',consumer));
  const history=security(dir,keys,assert.fail).recent;
  assert.deepEqual(history,after.events.slice().reverse());

  const next=await register(secret());
  assert.equal(next.status,201);
  assert.equal((await change(remove)).status,409);
  assert.equal((await change({action:'suspend',name,accountId,suspended:true})).status,409);
  assert.equal((await call('/account/login','',{name,password})).status,401);
  for (const key of [owner.token,browser.token]) assert.equal((await call('/account/devices',key,{})).status,401);
  assert.equal((await call('/enroll',pending.code,{device:secret()})).status,401);
  assert.deepEqual((await call('/account/devices',next.token,{})).devices,[]);
  const journal=readFileSync(join(dir,'security.jsonl'),'utf8');
  assert.ok(journal.includes(JSON.stringify(deletions[0])));
  for(const key of [password,owner.token,pending.code,first,second,token]) assert.ok(!journal.includes(key));
});

test('Шлюз проверяет параметры длины ответа до постановки в очередь',async t=>{
  const {call,set,device,consumer}=await setup(t);
  await set('trusted');
  await call('/worker/poll',device,info);
  assert.equal((await call(postChat,consumer,{...chat,max_completion_tokens:3})).error.message,'ambiguous_tokens');
  assert.equal((await call(postChat,consumer,{...chat,max_tokens:0})).error.message,'invalid_tokens');
  assert.equal((await call(postChat,consumer,{...chat,max_tokens:1.2})).status,400);
  assert.equal((await call('/v1/capacity',consumer)).models[0].free_slots,1);
});

test('disconnect reports are scoped to a single worker run and only shown to admins',async t=>{
  const {call,token,device,dir}=await setup(t);
  const instance='d'.repeat(32);
  const leave=body=>call('/worker/leave',device,body);
  const state=async()=> (await call('/admin/state',token)).devices[0];
  await call('/worker/poll',device,{...info,instance});
  await leave({instance:'a'.repeat(32),reason:'process_exit',exitCode:1});
  assert.equal((await state()).online,true);
  for (const invalid of [{instance:'bad'}, {reason:'secret prompt'}, {update:'secret'}, {exitCode:0.5},
      {exitCode:2147483648}, {exitCode:'audit-canary'}])
    assert.equal((await leave({instance,...invalid})).status,400);
  assert.equal((await state()).online,true);
  await leave({instance,reason:'process_exit',exitCode:-1,update:'checking',message:'audit-canary'});
  const report=(await state()).lastDisconnect;
  assert.equal(report.reason,'process_exit');
  assert.equal(report.exitCode,-1);
  assert.equal(report.update,'checking');
  assert.ok(report.time<=Date.now());
  assert.equal((await call('/worker/control',device,{})).lastDisconnect,undefined);
  assert.ok(!readFileSync(join(dir,'disconnects.json'),'utf8').includes('audit-canary'));
  await call('/worker/poll',device,info);
  assert.equal((await state()).lastDisconnect.time,report.time);
  assert.equal((await leave({})).status,200);
  assert.equal((await state()).lastDisconnect.reason,'worker_disconnected');
  assert.ok(!readFileSync(join(dir,'disconnects.json'),'utf8').includes('audit-canary'));
});

test('last disconnect survives a gateway restart and expires even while idle',async t=>{
  const {disconnects}=await import('../../src/gateway/disconnects.mjs');
  const dir=mkdtempSync(join(tmpdir(),'gateway-history-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const id='123456789abc';
  const history=disconnects(dir);
  const state=store=>store.adminState({devices:[{id}]}).devices[0].lastDisconnect;
  history.record(id,{reason:'engine_unavailable'});
  const restored=disconnects(dir);
  const event=state(restored);
  assert.equal(event.reason,'engine_unavailable');
  restored.sweep(event.time+72*3600000);
  assert.equal(state(restored),undefined);
  assert.equal(state(disconnects(dir)),undefined);
});

test('an explicit diagnostic upload is private, bounded and cannot withdraw a server',async t=>{
  const {call,device,consumer,token,id,dir}=await setup(t);
  const event={time:Date.now(),reason:'process_exit',code:19,update:'enabled'};
  const upload=(entries,key=device)=>call('/worker/diagnostics',key,{entries,version:'1.14.4'});
  const report='/admin/diagnostics/'+id;
  await call('/worker/poll',device,info);
  assert.equal((await upload([event],consumer)).status,401);
  assert.equal((await upload([])).status,400);
  assert.equal((await upload(Array(61).fill(event))).status,400);
  for (const extra of [{reason:'audit-canary'},{update:'audit-canary'},{message:'audit-canary'},
      {time:Date.now()-72*3600000},{code:'audit-canary'}])
    assert.equal((await upload([{...event,...extra}])).status,400);
  assert.equal((await upload([event])).status,200);
  assert.equal((await call(report,device)).status,401);
  assert.equal((await call(report,consumer)).status,401);
  assert.deepEqual((await call(report,token)).entries,[event]);
  const state=(await call('/admin/state',token)).devices[0];
  assert.ok(state.online);
  assert.equal(state.diagnostics.count,1);
  assert.equal(state.diagnostics.entries,undefined);
  assert.equal((await call('/worker/control',device,{})).diagnostics,undefined);
  assert.ok(!readFileSync(join(dir,'disconnects.json'),'utf8').includes('audit-canary'));
  const {disconnects}=await import('../../src/gateway/disconnects.mjs');
  const history=disconnects(dir);
  assert.deepEqual(history.report(id).entries,[event]);
  history.sweep(Date.now()+72*3600000);
  assert.equal(disconnects(dir).report(id),undefined);
  await call('/admin/change',token,{action:'revoke',id:'device-'+id});
  assert.equal((await call(report,token)).status,404);
});
