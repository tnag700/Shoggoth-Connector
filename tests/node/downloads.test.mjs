import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {gateway} from '../../src/gateway/server.mjs';
import {payload} from '../../src/gateway/downloads.mjs';
import {credentials,secret} from '../../src/gateway/access.mjs';

test('signed ZIP ranges use the normal device gate and preserve full downloads',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'release-ranges-'));
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const token=secret();
  credentials(dir).grant('device',token);
  const bytes=Buffer.from('0123456789');
  const manifest={size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),version:'1.2.3'};
  manifest.signature=sign('sha256',payload(manifest),privateKey).toString('base64');
  const folder=join(dir,'release');
  mkdirSync(folder);
  writeFileSync(join(folder,'latest.json'),JSON.stringify(manifest));
  writeFileSync(join(folder,manifest.sha256+'.zip'),bytes);
  const server=gateway({dir,hold:20,releaseKey:publicKey});
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/releases/windows-x64/zip';
  const get=range=>fetch(url,{headers:{authorization:'Bearer '+token,...(range?{range}:{})}});
  assert.equal((await fetch(url,{headers:{range:'bytes=0-1'}})).status,401);
  const full=await get();
  assert.equal(full.status,200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()),bytes);
  for (const [range,value,bounds] of [['bytes=0-0','0','0-0'],['bytes=3-5','345','3-5'],
    ['bytes=8-','89','8-9'],['bytes=-3','789','7-9'],['bytes=8-20','89','8-9']]) {
    const response=await get(range);
    assert.equal(response.status,206);
    assert.equal(response.headers.get('content-range'),'bytes '+bounds+'/10');
    assert.equal(response.headers.get('content-length'),String(value.length));
    assert.equal(await response.text(),value);
  }
  for(const range of ['bytes=10-','bytes=6-2','bytes=-0','bytes=-','bytes=1-2,4-6','items=1-3']) {
    const response=await get(range);
    assert.equal(response.status,416);
    assert.equal(response.headers.get('content-range'),'bytes */10');
  }
});
