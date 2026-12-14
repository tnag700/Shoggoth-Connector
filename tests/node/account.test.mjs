import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { gateway } from '../../src/gateway/server.mjs';
import { accounts } from '../../src/gateway/accounts.mjs';
import { credentials, secret } from '../../src/gateway/access.mjs';

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'gateway-accounts-'));
  const server=gateway({dir,hold:20});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const keys=credentials(dir),primary=secret();
  keys.grant('admin',primary);
  async function post(path,body,token='') {
    const r=await fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)});
    return {status:r.status,...await r.json()};
  }
  const {token:admin}=await post('/admin/login',{},primary);
  const invite=()=>post('/admin/change',{action:'invite'},admin);
  const get=(path,token)=>fetch(base+path,{headers:{authorization:'Bearer '+token}});
  return {dir,admin,keys,post,invite,get};
}

test('Харнес получает владельца из привязки и описание каждой модели только на её сервере',async t=>{
  const {post,invite,admin,get}=await fixture(t);
  const signup=async name=>(await post('/account/register',{...await invite(),name,password:secret()})).token;
  const reader=await signup('reader'),owner=await signup('provider');
  const key=(await post('/account/harness-key',{},reader)).key;
  const info={model:'one',context:8192,engine:'Basalt',description:'Shared',owner:'spoofed',
    models:[{id:'one',context:8192,description:' C# '},{id:'two',context:4096,description:'QA',owner:'forged'}]};
  for (const [member,description] of [[owner,'Shared'],[reader,'Other']]) {
    const device=secret();
    const {id}=await post('/account/connect',{device},member);
    await post('/worker/poll',{...info,description},device);
    await post('/admin/change',{action:'settings',id:'device-'+id,trust:'trusted',alias:'admin-only'},admin);
  }
  for (const [route,field] of [['capacity','slots'],['servers','servers']]) {
    const rows=(await (await get('/v1/'+route,key)).json())[field];
    assert.equal(rows.length,2);
    assert.equal(rows.find(r=>r.description==='Shared').owner,'provider');
    assert.equal(rows.find(r=>r.description==='Other').owner,'reader');
    assert.deepEqual(rows[0].models,[{id:'one',context:8192,description:'C#'},{id:'two',context:4096,description:'QA'}]);
    assert.doesNotMatch(JSON.stringify(rows),/admin-only|spoofed|forged/);
  }
  const {models}=await (await get('/v1/capacity',key)).json();
  assert.equal(models[0].total_slots,2);
  const scoped=await (await get('/'+models.find(m=>m.id==='two').path+'/capacity',key)).json();
  assert.deepEqual(scoped.slots[0].models,[{id:'two',context:4096,description:'QA'}]);
});

test('Обзор доступен участнику и допущенному устройству, без выдачи ключа и раскрытия чужих данных',async t=>{
  const {post,invite,admin}=await fixture(t);
  const register=async name=>(await post('/account/register',{...await invite(),name,password:secret()})).token;
  const owner=await register('provider'), viewer=await register('viewer'), device=secret();
  const {id}=await post('/account/connect',{device},owner);
  const read=()=>post('/account/overview',{},viewer);
  const info={model:'one',context:8192,engine:'Basalt',description:'Shared',
    models:[{id:'one',context:8192},{id:'two',context:4096}],queue:{limit:2,reason:'basalt'},
    details:{server:{name:'internal-detail'}}};
  await post('/worker/poll',info,device);
  assert.equal((await post('/account/overview',{})).status,401);
  assert.equal((await post('/account/overview',{},device)).status,401);
  assert.equal((await post('/worker/overview',{},device)).status,403);
  assert.deepEqual((await read()).servers,[]);
  await post('/admin/change',{action:'settings',id:'device-'+id,trust:'trusted',alias:'internal-alias'},admin);
  const view=await read();
  assert.equal(view.status,200);
  assert.deepEqual(view.servers,[{id,owner:'provider',engine:'Basalt',description:'Shared',
    models:info.models.map(m=>({...m,capabilities:{vision:false}})),available:true,queueLimit:2,active:null}]);
  assert.deepEqual(view.queue,[]);
  assert.deepEqual((await post('/worker/overview',{},device)).servers,view.servers);
  assert.equal((await post('/account/devices',{},viewer)).hasHarnessKey,false);
  const key=(await post('/account/harness-key',{},viewer)).key;
  assert.equal((await post('/account/overview',{},key)).status,401);
  const chat=model=>post('/v1/chat/completions',{model,messages:[{role:'user',content:'private prompt'}]},key);
  const work=chat('two');
  const {id:job}=await post('/worker/poll',info,device);
  assert.ok(job);
  const queued=chat('one');
  const alsoQueued=chat('one');
  let busy;
  for(let i=0;i<30;i++) {
    busy=await read();
    if(busy.queue.length===2) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(busy.servers.length,1);
  assert.equal(busy.servers[0].available,false);
  const active=busy.servers[0].active;
  assert.ok(Number.isInteger(active.elapsedSeconds) && active.elapsedSeconds>=0);
  assert.deepEqual(active,{model:'two',elapsedSeconds:active.elapsedSeconds});
  assert.equal(busy.queue.length,2);
  assert.deepEqual(busy.queue,busy.queue.map((q,i)=>({
    model:'one',elapsedSeconds:q.elapsedSeconds,position:i+1,ahead:i
  })));
  assert.ok(busy.queue[0].elapsedSeconds>=0);
  for (const hidden of [job,key,owner,device,viewer,'viewer','private prompt','internal-detail','internal-alias'])
    assert.ok(!JSON.stringify(busy).includes(hidden));
  await post('/worker/control',{localPaused:true},device);
  assert.deepEqual((await read()).servers,[]);
  assert.equal((await queued).status,503);
  assert.equal((await alsoQueued).status,503);
  await post('/account/revoke',{id},owner);
  assert.equal((await work).status,503);
  assert.equal((await post('/worker/overview',{},device)).status,401);
  await post('/account/logout',{},viewer);
  assert.equal((await read()).status,401);
});

test('Старое устройство без аккаунта не приписывает локальную нагрузку первому запросу шлюза',async t=>{
  const {post,keys,admin}=await fixture(t);
  const device=secret();
  keys.grant('device',device);
  const {id}=await post('/worker/control',{},device);
  const settings={action:'settings',id:'device-'+id,trust:'trusted'};
  await post('/admin/change',settings,admin);
  const info={model:'qwen4',context:32768,engine:'Basalt',busy:true};
  await post('/worker/poll',info,device);
  const read=()=>post('/worker/overview',{},device);
  assert.deepEqual((await read()).servers,[{id,owner:null,engine:'Basalt',description:'',
    available:false,active:null,models:[{id:'qwen4',context:32768,capabilities:{vision:false}}],queueLimit:0}]);
  await post('/admin/change',{...settings,paused:true},admin);
  assert.deepEqual((await read()).servers,[]);
  await post('/admin/change',{...settings,trust:'blocked'},admin);
  assert.equal((await read()).status,403);
});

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

test('У каждого участника свой ключ Shoggoth до отзыва. Права устройств и сеансов не смешиваются',async t=>{
  const {post,invite,get,dir,admin,keys}=await fixture(t);
  const credentials1={name:'member1',password:secret()};
  const a=await post('/account/register',{...await invite(),...credentials1});
  const b=await post('/account/register',{...await invite(),name:'member2',password:secret()});
  const issue=token=>post('/account/harness-key',{},token);
  const capacity=async token=>(await get('/v1/capacity',token)).status;
  const first=await issue(a.token);
  assert.equal(first.status,200);
  assert.match(first.key,/^[\w-]{43}$/);
  const second=await issue(b.token);
  assert.notEqual(first.key,second.key);
  assert.equal((await issue(a.token)).key,first.key);
  assert.equal((await get('/v1/models',first.key)).status,200);
  assert.equal((await get('/v1/servers',second.key)).status,200);
  assert.equal(await capacity(a.token),401);
  assert.equal((await post('/account/connect',{device:first.key},a.token)).status,400);
  assert.equal((await post('/worker/control',{},first.key)).status,401);
  assert.equal((await post('/account/devices',{},first.key)).status,401);
  assert.equal((await get('/admin/state',first.key)).status,401);
  const device=secret();
  assert.equal((await post('/account/connect',{device},a.token)).status,201);
  for(const token of [device,admin,first.key,secret()]) {
    assert.equal((await issue(token)).status,401);
    assert.equal((await post('/account/revoke-harness-key',{},token)).status,401);
  }
  assert.equal((await post('/account/logout',{},a.token)).status,200);
  assert.equal((await issue(a.token)).status,401);
  assert.equal(await capacity(first.key),200);
  const again=await post('/account/login',credentials1);
  assert.equal((await issue(again.token)).key,first.key);
  const reopened=accounts({dir,keys,fail:()=>{throw Error('expired')}});
  assert.equal(reopened.allowsHarness(first.key),true);
  assert.equal((await post('/account/devices',{},again.token)).hasHarnessKey,true);
  const state=await (await get('/admin/state',admin)).json();
  assert.ok(!JSON.stringify(state).includes(first.key));
  for (const file of readdirSync(dir))
    assert.ok(!readFileSync(join(dir,file)).includes(first.key),'key persisted in '+file);
  assert.equal((await post('/account/revoke-harness-key',{},again.token)).status,200);
  assert.equal((await post('/account/devices',{},again.token)).hasHarnessKey,false);
  assert.equal(await capacity(first.key),401);
  assert.equal(await capacity(second.key),200);
  assert.notEqual((await issue(again.token)).key,first.key);
});

test('Блокировка, удаление и повторная регистрация не возвращают старый ключ Shoggoth',async t=>{
  const {post,get,invite,admin}=await fixture(t);
  const login={name:'member',password:secret()};
  const register=async()=>post('/account/register',{...await invite(),...login});
  const a=await register();
  const issue=async token=>(await post('/account/harness-key',{},token)).key;
  const capacity=async token=>(await get('/v1/capacity',token)).status;
  const first=await issue(a.token);
  assert.equal(await capacity(first),200);
  const {accounts:[{accountId,name}]}=await (await get('/admin/state',admin)).json();
  const change=body=>post('/admin/change',{accountId,name,...body},admin);
  assert.equal((await change({action:'suspend',suspended:true})).status,200);
  assert.equal(await capacity(first),401);
  assert.equal((await change({action:'suspend',suspended:false})).status,200);
  const second=await issue((await post('/account/login',login)).token);
  assert.equal(await capacity(first),401);
  assert.equal(await capacity(second),200);
  assert.equal((await change({action:'delete_member',confirm:name})).status,200);
  const next=await issue((await register()).token);
  assert.equal(await capacity(second),401);
  assert.equal(await capacity(next),200);
});

test('Онлайн без сервера, несколько версий, выход и защита данных сеанса',async t=>{
  const {post,invite,admin,get}=await fixture(t);
  const credentials={name:'reader',password:secret()};
  const first=(await post('/account/register',{...await invite(),...credentials})).token;
  const second=(await post('/account/login',credentials)).token;
  const third=(await post('/account/login',credentials)).token;
  const viewer=(await post('/account/register',{...await invite(),name:'viewer',password:secret()})).token;
  const read=async()=> (await post('/account/overview',{},viewer)).onlineMembers;
  const pulse=(token,connectorVersion)=>post('/account/presence',{connectorVersion,name:'fake',ip:'ignored'},token);
  assert.deepEqual(await read(),[]);
  assert.equal((await pulse('','1.13.0')).status,401);
  for (const bad of [null,12,{},['1.0.0'],'v1.13.0','1.2','1.2.3\n','1.2.3.4','<a>','123456.1.2'])
    assert.equal((await pulse(first,bad)).status,400);
  assert.equal((await pulse(first,'1.9.0')).status,200);
  assert.equal((await pulse(second,'1.13.0')).status,200);
  assert.equal((await pulse(third,'1.13.0')).status,200);
  const expected=[{name:'reader',versions:['1.13.0','1.9.0']}];
  assert.deepEqual(await read(),expected);
  assert.deepEqual((await (await get('/admin/state',admin)).json()).onlineMembers,expected);
  await post('/account/logout',{},third);
  assert.deepEqual(await read(),expected);
  await pulse(first,'1.13.0');
  assert.deepEqual(await read(),[{name:'reader',versions:['1.13.0']}]);
  await post('/account/logout',{},second);
  await post('/account/logout',{},first);
  assert.deepEqual(await read(),[]);
  assert.equal((await pulse(first,'1.13.0')).status,401);
});

test('Присутствие истекает без сигнала и не восстанавливается из сохранённого входа',async t=>{
  const {post,invite,dir,keys}=await fixture(t);
  const {token}=await post('/account/register',{...await invite(),name:'reader',password:secret(),remember:true});
  const reopen=()=>accounts({dir,keys,fail:(_,code)=>{throw Error(code)}});
  const members=reopen(), now=Date.now();
  members.presence(token,'1.13.1',now);
  assert.deepEqual(members.onlineMembers(new Map(),now+74999),[{name:'reader',versions:['1.13.1']}]);
  assert.deepEqual(members.onlineMembers(new Map(),now+75000),[]);
  assert.deepEqual(reopen().onlineMembers(new Map()),[]);
});

test('Версия рабочего процесса меняется при откате и не попадает в API генерации',async t=>{
  const {post,invite,admin,get}=await fixture(t);
  const {token}=await post('/account/register',{...await invite(),name:'source',password:secret()});
  const device=secret(),{id}=await post('/account/connect',{device},token);
  const poll=connectorVersion=>post('/worker/poll',{model:'test',engine:'Basalt',context:8192,connectorVersion},device);
  const read=()=>post('/worker/overview',{},device);
  await poll('1.13.0');
  await post('/admin/change',{action:'settings',id:'device-'+id,trust:'trusted'},admin);
  const snapshot=await read();
  assert.equal(snapshot.servers[0].connectorVersion,'1.13.0');
  assert.deepEqual(snapshot.onlineMembers,[{name:'source',versions:['1.13.0']}]);
  const {key}=await post('/account/harness-key',{},token);
  const response=await get('/v1/capacity',key);
  assert.equal(response.status,200);
  assert.doesNotMatch(await response.text(),/connectorVersion|onlineMembers|1\.13\.0/);
  await poll('1.12.1');
  assert.equal((await read()).servers[0].connectorVersion,'1.12.1');
  await poll(undefined);
  assert.equal((await read()).servers[0].connectorVersion,undefined);
  assert.deepEqual((await read()).onlineMembers,[{name:'source',versions:[]}]);
  await poll({version:'1.2.0'});
  assert.equal((await read()).servers[0].connectorVersion,undefined);
  await post('/worker/leave',{},device);
  assert.deepEqual((await read()).onlineMembers,[]);
});
