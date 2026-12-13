import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { gateway } from './server.mjs';
import { accounts } from './accounts.mjs';
import { credentials, secret } from './access.mjs';

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'gateway-accounts-'));
  const server=gateway({dir,hold:20});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const keys=credentials(dir),primary=secret();
  keys.grant('admin',primary);
  async function post(path,body,token='') {
    const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)});
    return {status:r.status,...await r.json()};
  }
  const {token:admin}=await post('/admin/login',{},primary);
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

test('Активный вход продлевается только на последней неделе, пропущенный срок требует входа',async t=>{
  const {post,invite,dir,keys}=await fixture(t);
  const {token,until}=await post('/account/register',{...await invite(),name:'renew',password:secret(),remember:true});
  const reopen=()=>accounts({dir,keys,fail:()=>{throw Error('expired')}});
  const day=86400000;
  const clock=t.mock.method(Date,'now',()=>until-8*day);
  const active=reopen();
  const expires=()=>active.desktopSessionsFor(active.current(token),token)[0].until;
  assert.equal(expires(),until);
  clock.mock.mockImplementation(()=>until-6*day);
  assert.equal(expires(),until+24*day);
  clock.mock.mockImplementation(()=>until+day);
  assert.equal(reopen().current(token).name,'renew');
  clock.mock.mockImplementation(()=>until+24*day);
  assert.throws(()=>active.current(token),/expired/);
  assert.throws(()=>reopen().current(token),/expired/);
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

test('Удаление во время проверки пароля не выдаёт сеанс на освобождённый логин',async t=>{
  const {dir,keys,post,invite}=await fixture(t);
  const name='race', password=secret();
  const user=await post('/account/register',{...await invite(),name,password,remember:true});
  const reopen=()=>accounts({dir,keys,fail:(_,message)=>{throw Error(message)}});
  const members=reopen();
  const [profile]=members.list();
  const signingIn=members.signIn({name,password,remember:true},false);
  members.remove({...profile,confirm:name},()=>assert.fail('Нет привязанных серверов'));
  await assert.rejects(signingIn,/login_failed/);
  const restarted=reopen();
  assert.deepEqual(restarted.list(),[]);
  assert.throws(()=>restarted.current(user.token),/login_required/);
});

test('Вход из приложения переживает перезапуск, сеансы можно завершать по одному',async t=>{
  const {post,invite,dir,keys,admin}=await fixture(t);
  const credentials={name:'desktop',password:secret()};
  const first=await post('/account/register',{...await invite(),...credentials,remember:true});
  assert.equal(first.status,201);
  const second=await post('/account/login',{...credentials,remember:true});
  const browser=await post('/account/login',credentials);
  const reopen=()=>accounts({dir,keys,fail:()=>{throw Error('expired')}});
  assert.equal(reopen().current(first.token).name,'desktop');
  assert.throws(()=>reopen().current(browser.token));
  const result=await post('/account/devices',{},second.token);
  assert.equal(result.sessions.length,2);
  assert.equal(result.sessions.filter(s=>s.current).length,1);
  const id=result.sessions.find(s=>!s.current).id;
  const other=await post('/account/register',{...await invite(),name:'stranger',password:secret()});
  assert.equal((await post('/account/end-session',{id},other.token)).status,404);
  assert.equal((await post('/account/end-session',{id},second.token)).status,200);
  assert.equal((await post('/account/devices',{},first.token)).status,401);
  assert.throws(()=>reopen().current(first.token));
  assert.equal(reopen().current(second.token).name,'desktop');
  assert.equal((await post('/account/logout',{},second.token)).status,200);
  assert.throws(()=>reopen().current(second.token));
  const last=await post('/account/login',{...credentials,remember:true});
  await post('/admin/change',{action:'suspend',name:'desktop',suspended:true},admin);
  await post('/admin/change',{action:'suspend',name:'desktop',suspended:false},admin);
  assert.throws(()=>reopen().current(last.token));
  const files=readdirSync(dir).map(f=>readFileSync(join(dir,f),'utf8')).join('');
  for(const key of [credentials.password,first.token,second.token,last.token]) assert.ok(!files.includes(key));
});

test('Прямая привязка без кода не отменяет код браузера, повтор и отзыв безопасны',async t=>{
  const {post,invite}=await fixture(t);
  const {token}=await post('/account/register',{...await invite(),name:'owner',password:secret()});
  const {token:other}=await post('/account/register',{...await invite(),name:'friend',password:secret()});
  const {code}=await post('/account/pair',{},token);
  const device=secret();
  assert.equal((await post('/account/connect',{device})).status,401);
  assert.equal((await post('/account/connect',{device:token},token)).status,400);
  const grant=await post('/account/connect',{device},token);
  assert.equal(grant.status,201);
  assert.equal((await post('/account/connect',{device},token)).id,grant.id);
  assert.equal((await post('/account/connect',{device},other)).status,409);
  assert.equal((await post('/enroll',{device:secret()},code)).status,201);
  assert.equal((await post('/worker/control',{},device)).trust,'blocked');
  assert.equal((await post('/account/devices',{},token)).devices.length,2);
  assert.equal((await post('/account/revoke',{id:grant.id},token)).status,200);
  assert.equal((await post('/worker/control',{},device)).status,401);
});
