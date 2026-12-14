import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {gateway} from '../../src/gateway/server.mjs';
import {credentials,secret} from '../../src/gateway/access.mjs';

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'opencode-owners-'));
  const server=gateway({dir,hold:45,waitMs:5000});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    rmSync(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port;
  const root=secret();
  credentials(dir).grant('admin',root);
  async function post(url,token,body={},headers={}) {
    const r=await fetch(base+url,{method:'POST',headers:{authorization:'Bearer '+token,...headers},
      body:JSON.stringify(body),signal:AbortSignal.timeout(6000)});
    return {status:r.status,...await r.json()};
  }
  const admin=(await post('/admin/login',root)).token;
  const change=body=>post('/admin/change',admin,body);
  const register=async name=>(await post('/account/register','',{...await change({action:'invite'}),name,password:secret()})).token;
  const info={engine:'Basalt',model:'team/qwen:4',context:8192,queue:{limit:1,reason:'basalt'},owner:'forged'};
  const poll=token=>post('/worker/poll',token,info);
  async function connect(account) {
    const device=secret();
    const {id}=await post('/account/connect',account,{device});
    await poll(device);
    assert.equal((await change({action:'settings',id:'device-'+id,trust:'trusted'})).status,200);
    return device;
  }
  const account=await register('reader');
  const key=(await post('/account/harness-key',account)).key;
  const list=()=>post('/account/overview',account,{openCodeOwners:true});
  const send=model=>post('/v1/chat/completions',key,{model,messages:[{role:'user',content:'ping'}]});
  async function answer(device,job) {
    assert.equal(job.request.model,info.model);
    assert.equal((await post('/worker/result',device,{ok:true},
      {'x-job-id':job.id,'x-engine-status':'200'})).status,200);
  }
  return {base,register,connect,poll,send,list,answer,post,change,admin,account,model:info.model};
}

test('OpenCode выбирает владельца даже в очереди. Общий пул остаётся доступен',async t=>{
  const {register,connect,poll,send,list,answer,post,account,model}=await fixture(t);
  const first=await connect(await register('first'));
  const other=await connect(await register('second'));
  const plain=await post('/account/overview',account);
  assert.ok(!JSON.stringify(plain).includes('openCodeRoute'));
  const view=await list();
  assert.equal(view.openCodeOwners,true);
  const route=view.servers.find(s=>s.owner==='second').openCodeRoute;
  assert.match(route,/^second~[a-f0-9]{16}$/);
  const pin=model+'~'+route;
  const one=send(pin);
  const job=await poll(other);
  assert.ok(job.id);
  const two=send(pin);
  for (let tries=0;!(await list()).queue.length;tries++) {
    assert.ok(tries<50);
    await delay(10);
  }
  assert.equal((await send(pin)).status,429);
  assert.equal((await poll(first)).id,undefined);
  const auto=send(model);
  await answer(first,await poll(first));
  assert.equal((await auto).ok,true);
  await answer(other,job);
  assert.equal((await one).ok,true);
  await answer(other,await poll(other));
  assert.equal((await two).ok,true);
  await post('/worker/control',other,{localPaused:true});
  assert.equal((await send(pin)).status,503);
  assert.equal((await send(model+'~bad')).status,400);
  assert.equal((await poll(first)).id,undefined);
});

test('Уход выбранного владельца отменяет очередь. Повторный логин не наследует старый маршрут',async t=>{
  const {base,register,connect,poll,send,list,post,change,admin,model}=await fixture(t);
  const original=await register('alpha');
  const device=await connect(original);
  const second=await connect(original);
  const fallback=await connect(await register('beta'));
  const hosts=(await list()).servers.filter(s=>s.owner==='alpha');
  assert.equal(hosts.length,2);
  assert.equal(hosts[0].openCodeRoute,hosts[1].openCodeRoute);
  const pin=model+'~'+hosts[0].openCodeRoute;
  await post('/worker/leave',second);
  const one=send(pin);
  assert.ok((await poll(device)).id);
  const two=send(pin);
  for (let tries=0;!(await list()).queue.length;tries++) {
    assert.ok(tries<50);
    await delay(10);
  }
  await post('/worker/leave',device);
  assert.equal((await one).status,503);
  assert.equal((await two).status,503);
  assert.equal((await poll(fallback)).id,undefined);
  const state=await (await fetch(base+'/admin/state',{headers:{authorization:'Bearer '+admin}})).json();
  const {accountId}=state.accounts.find(a=>a.name==='alpha');
  assert.equal((await change({action:'delete_member',accountId,name:'alpha',confirm:'alpha'})).status,200);
  await connect(await register('alpha'));
  assert.notEqual((await list()).servers.find(s=>s.owner==='alpha').openCodeRoute,hosts[0].openCodeRoute);
  assert.equal((await send(pin)).status,503);
});
