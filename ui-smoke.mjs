import {launchBrowser} from './browser-test.mjs';
import { readFileSync, mkdtempSync, rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { gatewayUrl,home } from './connector.mjs';
import { credentials, secret,digest } from './access.mjs';
import { gateway } from './server.mjs';

const live=process.argv.includes('--live');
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
    writeFileSync(join(data,'policy-'+digest(gpu).slice(0,12)+'.json'),JSON.stringify({trust:'trusted'}));
    await fetch(base+'/worker/poll',{method:'POST',headers:{authorization:'Bearer '+gpu},body:JSON.stringify({
      model:'qwen4-35b-a3b-nvfp4',context:500000,engine:'OpenAI',description:'Сервер <AMD>',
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
    assert.match(await page.locator('#devices').textContent(),/model\/test/);
    await page.click('#invite');
    await page.waitForSelector('#code');
    assert.equal((await page.locator('#code').innerText()).length,20);
    assert.ok((await page.locator('#link').innerText()).includes('/account/#join='));
    const [download]=await Promise.all([page.waitForEvent('download'),page.getByText('Скачать приглашение').click()]);
    assert.equal(download.suggestedFilename(),'invite.shoggoth');
    assert.equal(readFileSync(await download.path(),'utf8'),await page.locator('#link').innerText());
    await page.getByText('Закрыть',{exact:true}).click();
    await page.locator('#invites button').click();
    await page.locator('dialog .danger').click();
    await page.waitForSelector('#invites .empty');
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
  for(const [width,height] of [[1360,840],[860,860],[390,920],[320,760]]) {
    await page.setViewportSize({width,height});
    await page.waitForSelector('.grid .badge');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    if (!live) await page.screenshot({path:join(tmpdir(),'shoggoth-ui-'+width+'.png'),fullPage:true});
  }
  console.log('Panel:',live?'VPS':'local',await page.locator('#online').innerText(),'online');
  await page.click('#logout');
  await page.waitForSelector('#signin');
  assert.equal(await page.locator('#devices').innerText(),'');
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  rmSync(data,{recursive:true,force:true});
}
