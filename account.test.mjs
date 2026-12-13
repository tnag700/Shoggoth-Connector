import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync,writeFileSync } from 'node:fs';
import {newFactor,otp} from './security.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { gateway } from './server.mjs';
import { credentials, secret } from './access.mjs';

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'gateway-accounts-'));
  const server=gateway({dir,hold:20});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const keys=credentials(dir),primary=secret(),seed=newFactor();
  keys.grant('admin',primary);
  writeFileSync(join(dir,'admin.totp'),seed);
  async function post(path,body,token='') {
    const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)});
    return {status:r.status,...await r.json()};
  }
  const {token:admin}=await post('/admin/login',{code:otp(seed)},primary);
  const invite=()=>post('/admin/change',{action:'invite'},admin);
  return {dir,admin,keys,post,invite};
}

test('Ссылка и код образуют одну пару, гонка регистрации не создаёт вторую учётную запись',async t=>{
  const {post,invite,dir,keys}=await fixture(t);
  const a=await invite(),b=await invite();
  const data={name:'member1',password:secret(),code:a.code,link:a.link};
  for (const invalid of [{link:''},{code:''},{link:b.link},{code:b.code}])
    assert.equal((await post('/account/register',{...data,...invalid})).status,403);
  const old=secret();
  keys.grant('invite',old);
  assert.equal((await post('/enroll',{device:secret()},old)).status,401);
  const attempts=await Promise.all([post('/account/register',data),post('/account/register',{...data,name:'member2'})]);
  assert.deepEqual(attempts.map(x=>x.status).sort(),[201,403]);
  const stored=readdirSync(dir).map(f=>f+readFileSync(join(dir,f),'utf8')).join('');
  for (const secret of [data.password,data.link,data.code,attempts.find(a=>a.status===201).token])
    assert.ok(!stored.includes(secret));
});

test('Кабинет изолирует карты. Блокировка отзывает сеансы, код привязки и ключи',async t=>{
  const {post,invite,admin}=await fixture(t);
  const password=secret(),name='my-user';
  const account=await post('/account/register',{...await invite(),name,password});
  assert.equal(account.status,201);
  const other=await post('/account/register',{...await invite(),name:'other',password});
  assert.equal((await post('/admin/change',{action:'invite'},account.token)).status,401);
  assert.equal((await post('/account/login',{name,password:secret()})).status,401);
  assert.equal((await post('/account/login',{name,password})).status,200);
  const first=await post('/account/pair',{},account.token);
  const second=await post('/account/pair',{},account.token);
  const device=secret();
  assert.equal((await post('/enroll',{device},first.code)).status,401);
  const {id}=await post('/enroll',{device},second.code);
  assert.ok(id);
  assert.equal((await post('/account/devices',{},account.token)).devices[0].id,id);
  assert.deepEqual((await post('/account/devices',{},other.token)).devices,[]);
  assert.equal((await post('/account/revoke',{id},other.token)).status,404);
  const pending=await post('/account/pair',{},account.token);
  assert.equal((await post('/admin/change',{action:'suspend',name,suspended:true},admin)).status,200);
  assert.equal((await post('/account/devices',{},account.token)).status,401);
  assert.equal((await post('/account/login',{name,password})).status,401);
  assert.equal((await post('/worker/control',{},device)).status,401);
  assert.equal((await post('/enroll',{device:secret()},pending.code)).status,401);
  await post('/admin/change',{action:'suspend',name,suspended:false},admin);
  assert.equal((await post('/account/login',{name,password})).status,200);
  await post('/account/logout',{},other.token);
  assert.equal((await post('/account/pair',{},other.token)).status,401);
});

test('После новой привязки отозванного устройства им управляет только новый владелец',async t=>{
  const {post,invite}=await fixture(t);
  const device=secret();
  async function connect(name) {
    const {token}=await post('/account/register',{...await invite(),name,password:secret()});
    const {code}=await post('/account/pair',{},token);
    const {id}=await post('/enroll',{device},code);
    return {token,id};
  }
  const first=await connect('first');
  assert.equal((await post('/account/revoke',{id:first.id},first.token)).status,200);
  const second=await connect('second');
  assert.equal(second.id,first.id);
  assert.deepEqual((await post('/account/devices',{},first.token)).devices,[]);
  assert.equal((await post('/account/revoke',{id:first.id},first.token)).status,404);
  assert.equal((await post('/worker/control',{},device)).status,200);
});
