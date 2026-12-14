import {launchBrowser} from './browser-test.mjs';
import { readFileSync, mkdtempSync, rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { gatewayUrl,home } from '../../src/worker/connector.mjs';
import { credentials, secret,digest } from '../../src/gateway/access.mjs';
import { gateway } from '../../src/gateway/server.mjs';

const live=process.argv.includes('--live');
const loginName='member-with-long-username-123456';
const data=mkdtempSync(join(tmpdir(),'shoggoth-panel-'));
const keys=credentials(data);
const token=live ? readFileSync(join(home,'private','admin.txt'),'utf8').trim() : secret();
const browser=await launchBrowser();
const server=gateway({dir:data,hold:20,ttl:60000});
try {
  let base=gatewayUrl;
  if (!live) {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    base='http://127.0.0.1:'+server.address().port;
    keys.grant('admin',token);
    const gpu=secret();
    keys.grant('device',gpu);
    const crash=await fetch(base+'/worker/leave',{method:'POST',headers:{authorization:'Bearer '+gpu},
      body:JSON.stringify({reason:'process_exit',exitCode:17,update:'checking'})});
    assert.equal(crash.status,200);
    const upload=await fetch(base+'/worker/diagnostics',{method:'POST',headers:{authorization:'Bearer '+gpu},
      body:JSON.stringify({entries:[{time:Date.now(),reason:'process_exit',code:17,update:'checking'}],version:'1.14.4'})});
    assert.equal(upload.status,200);
    writeFileSync(join(data,'policy-'+digest(gpu).slice(0,12)+'.json'),JSON.stringify({trust:'trusted'}));
    await fetch(base+'/worker/poll',{method:'POST',headers:{authorization:'Bearer '+gpu},body:JSON.stringify({
      model:'qwen4-35b-a3b-nvfp4',context:500000,engine:'OpenAI',description:'Сервер <AMD>',connectorVersion:'1.13.4',
      chatParts:1,details:{models:[{id:'qwen4-35b-a3b-nvfp4',has_vision:true}]},
      hardware:{gpuPercent:72,temperatureC:63,vramMiB:10240,vramTotalMiB:16384},
      models:[{id:'qwen4-35b-a3b-nvfp4',context:500000},{id:'model/test',context:8192}],
      queue:{limit:2,reason:'basalt'}
    })});
  }
  const page=await browser.newPage({viewport:{width:1360,height:840}});
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const login=async key=>{
    await page.fill('#key',key);
    await page.click('#signin button');
  };
  await page.goto(base+'/admin');
  for (const [scheme,color] of [['dark','rgb(16, 24, 32)'],['light','rgb(244, 247, 248)']]) {
    await page.emulateMedia({colorScheme:scheme});
    assert.equal(await page.locator('html').evaluate(el=>getComputedStyle(el).backgroundColor),color);
  }
  assert.equal(await page.locator('#signin input').count(),1);
  assert.equal(await page.locator('#key').getAttribute('type'),'password');
  if (!live) {
    await login(secret());
    await page.waitForSelector('#authError:not(:empty)');
  }
  await login(token);
  await page.waitForSelector('.grid .badge');
  assert.equal(await page.locator('#key').inputValue(),'');
  assert.equal(await page.locator('#newProject, #projects').count(),0);
  if (!live) {
    assert.equal(await page.locator('#free').textContent(),'1');
    assert.equal(await page.locator('#waiting').textContent(),'Мест: 2');
    assert.match(await page.locator('#devices').textContent(),/Сервер <AMD>/);
    assert.match(await page.locator('#devices').textContent(),/Последнее отключение.*код 17.*проверка/);
    await page.getByRole('button',{name:'Журнал устройства'}).click();
    await page.waitForSelector('#modal .report-entry');
    assert.match(await page.locator('#modal').textContent(),/код 17/);
    await page.keyboard.press('Escape');
    assert.match(await page.locator('#devices').textContent(),/Зрение · заявлено .*Инструменты · предполагается/);
    assert.match(await page.locator('#devices .telemetry').textContent(),/GPU 72%.*63 °C.*VRAM 10 \/ 16/);
    assert.match(await page.locator('#devices').textContent(),/model\/test/);
    await page.click('#invite');
    await page.waitForSelector('#downloadInvite');
    assert.equal(await page.locator('#code').isVisible(),false);
    const [download]=await Promise.all([page.waitForEvent('download'),page.click('#downloadInvite')]);
    assert.equal(download.suggestedFilename(),'invite.shoggoth');
    const file=JSON.parse(readFileSync(await download.path(),'utf8'));
    assert.equal(file.version,1);
    assert.ok(file.until>Date.now());
    assert.ok(file.url.startsWith(base+'/account/#join='));
    assert.match(file.code,/^[a-f0-9]{20}$/);
    await page.locator('dialog summary').click();
    assert.equal(file.url,await page.locator('#link').innerText());
    assert.equal(file.code,await page.locator('#code').innerText());
    await page.getByText('Закрыть',{exact:true}).click();
    const registration={link:file.url.split('#join=')[1],code:file.code,name:loginName,password:secret()};
    const register=()=>fetch(base+'/account/register',{method:'POST',body:JSON.stringify(registration)});
    assert.match(await page.locator('#devices').textContent(),/Коннектор v1.13.4/);
    const signup=await register();
    assert.equal(signup.status,201);
    const session=await signup.json();
    const seen=await fetch(base+'/account/presence',{method:'POST',
      headers:{authorization:'Bearer '+session.token},body:JSON.stringify({connectorVersion:'1.13.2'})});
    assert.equal(seen.status,200);
    assert.equal((await register()).status,403);
    await page.click('#invite');
    await page.waitForSelector('#downloadInvite');
    await page.getByText('Закрыть',{exact:true}).click();
    await page.locator('#invites button').click();
    await page.locator('dialog .danger').click();
    await page.waitForSelector('#invites .empty');
    await page.locator('#online-members .tag').filter({hasText:'@'+loginName}).waitFor();
    assert.match(await page.locator('#online-members').textContent(),/v1.13.2/);
    await page.locator('#devices .icon').click();
    assert.deepEqual(await page.locator('#trust option').evaluateAll(options=>options.map(o=>o.value)),['blocked','trusted']);
    await page.fill('#alias','Рендер <GPU>');
    await page.selectOption('#limit','1');
    await page.getByText('Сохранить',{exact:true}).click();
    await page.getByText('Рендер <GPU>',{exact:true}).waitFor();
    await page.locator('#devices .actions button').first().click();
    await page.waitForSelector('.badge.paused');
    await page.locator('#devices .actions button').first().click();
    await page.waitForSelector('.badge.on');
    await page.locator('[data-filter=offline]').click();
    await page.waitForSelector('#devices .empty');
    await page.locator('[data-filter=all]').click();
  }
  const remove=page.locator('#accounts button.danger');
  assert.equal(await remove.count(),await page.locator('#accounts .item').count());
  for(const [width,height] of [[1360,840],[860,860],[390,920],[320,760]]) {
    await page.setViewportSize({width,height});
    await page.waitForSelector('.grid .badge');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    if (live) continue;
    await page.screenshot({path:join(tmpdir(),'shoggoth-ui-'+width+'.png'),fullPage:true});
    await remove.click();
    const confirm=page.locator('#confirm-login');
    const submit=page.locator('dialog .danger');
    assert.ok(await submit.isDisabled());
    await confirm.fill('wrong');
    assert.ok(await submit.isDisabled());
    await confirm.fill(loginName);
    assert.ok(await submit.isEnabled());
    assert.ok(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.screenshot({path:join(tmpdir(),'shoggoth-confirm-'+width+'.png')});
    await page.getByText('Отмена',{exact:true}).click();
    await remove.waitFor();
  }
  if (!live) {
    await page.getByText('Заблокировать',{exact:true}).click();
    await page.locator('dialog .primary').click();
    await page.getByText('Разблокировать',{exact:true}).waitFor();
    await remove.click();
    await page.fill('#confirm-login',loginName);
    await page.locator('dialog .danger').click();
    await page.waitForSelector('#accounts .empty');
    await page.locator('summary').click();
    await page.locator('#events .item').filter({hasText:'admin.delete_member'}).filter({hasText:loginName}).waitFor();
  }
  console.log('Panel:',live?'VPS':'local',await page.locator('#online').innerText(),'online');
  await page.click('#logout');
  await page.waitForSelector('#signin');
  assert.equal(await page.locator('#devices').innerText(),'');
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  rmSync(data,{recursive:true,force:true});
}
