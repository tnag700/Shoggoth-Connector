import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {gateway} from './server.mjs';
import {credentials,secret,digest} from './access.mjs';

const info={gpu:'NVIDIA RTX',engine:'Basalt',model:'test',context:8192,vramMiB:16303,queue:{limit:2,reason:'basalt'}};
const chat={model:'test',messages:[{role:'user',content:'audit-canary'}],max_tokens:5};
const postChat='/v1/chat/completions';
async function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'gateway-policy-'));
  const keys=credentials(dir),primary=secret(),consumer=secret(),device=secret();
  keys.grant('admin',primary);
  keys.grant('device',device);
  keys.grant('consumer',consumer);
  const server=gateway({dir,hold:15});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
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
  const create=(extra={})=>change({action:'project-create',name:'test',devices:[id],requests:2,tokens:10,seconds:10,...extra});
  return {dir,call,primary,device,consumer,id,token,until,change,set,create,keys};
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

test('Карантин, допуск конкретного проекта, обновление прав в очереди и отзыв ключа',async t=>{
  const {call,device,consumer,id,set,change,create}=await setup(t);
  const slots=async key=>(await call('/v1/capacity',key)).slots.length;
  await call('/worker/poll',device,{...info,busy:true});
  assert.equal(await slots(consumer),0);
  const project=await create();
  assert.equal(await slots(project.token),0);
  await set('project');
  assert.equal(await slots(consumer),0);
  assert.equal(await slots(project.token),1);
  const waiting=call(postChat,project.token,chat);
  for(let i=0;i<30 && !(await call('/v1/capacity',project.token)).models[0].queued;i++)
    await new Promise(resolve=>setTimeout(resolve,10));
  const result=await change({action:'project-edit',id:project.id,name:'test',devices:[],requests:3,tokens:0,seconds:10});
  assert.equal(result.status,200);
  assert.equal((await waiting).status,503);
  await set('trusted');
  assert.equal(await slots(consumer),1);
  assert.equal(await slots(project.token),0);
  assert.equal((await change({action:'project-revoke',id:project.id})).status,200);
  assert.equal((await call('/v1/capacity',project.token)).status,401);
  assert.equal((await call('/worker/control',device,{trust:'trusted'})).status,400);
  assert.equal(id.length,12);
});

test('Квоты резервируются атомарно, журнал не содержит запросы и ключи',async t=>{
  const {call,create,set,device,token,dir}=await setup(t);
  await set('trusted');
  await call('/worker/poll',device,{...info,busy:true});
  const p=await create({requests:1,tokens:5});
  const excess=await call(postChat,p.token,{...chat,max_tokens:6});
  assert.equal(excess.error.message,'daily_tokens');
  const first=call(postChat,p.token,chat);
  const second=call(postChat,p.token,chat);
  assert.equal((await Promise.race([first,second])).error.message,'daily_requests');
  await set('blocked');
  assert.deepEqual((await Promise.all([first,second])).map(x=>x.status).sort(),[429,503]);
  const {projects,events}=await call('/admin/state',token);
  assert.equal(projects.find(x=>x.id===p.id).usedTokens,5);
  assert.ok(events.some(e=>e.action==='admin.project-create'));
  const log=readFileSync(join(dir,'security.jsonl'),'utf8');
  for(const s of [token,p.token,device,'audit-canary']) assert.ok(!log.includes(s));
});
