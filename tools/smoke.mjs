import { gatewayUrl,home } from '../src/worker/connector.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

if (!process.argv.includes('--live')) throw Error('Для реальной генерации нужен параметр --live');
const key=readFileSync(join(home,'private','consumer.txt'),'utf8').trim();
const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
const model='qwen4-35b-a3b-nvfp4';
async function snapshot() {
  const r=await fetch(gatewayUrl+'/v1/capacity',{headers,redirect:'error',signal:AbortSignal.timeout(6000)});
  assert.equal(r.status,200);
  return (await r.json()).models.find(m=>m.id===model);
}
const before=await snapshot();
assert.equal(before?.free_slots,1);
assert.equal(before?.total_slots,1);
assert.equal(before?.free_phantom_slots,2);
assert.equal(before?.queued,0);
const started=Date.now();
let finished=0;
async function request(word) {
  const r=await fetch(gatewayUrl+'/v1/chat/completions',{method:'POST',headers,redirect:'error',
    body:JSON.stringify({model,temperature:0,reasoning_effort:'none',max_tokens:16,stream:false,
      messages:[{role:'user',content:'Reply with the single word '+word+'.'}]}),signal:AbortSignal.timeout(210000)});
  const result=await r.json();
  finished++;
  return {word,status:r.status,correct:result.choices?.[0]?.message?.content?.trim()===word,elapsed:Date.now()-started};
}
const replies=Promise.all(['ORANGE','GREEN','BLUE','RED'].map(request));
let maxQueued=0;
while(finished<4) {
  const current=await snapshot();
  maxQueued=Math.max(maxQueued,current.queued);
  await sleep(180);
}
const all=await replies;
console.table(all);
console.log('Peak queued:',maxQueued);
assert.equal(all.filter(r=>r.status===200 && r.correct).length,3);
assert.equal(all.filter(r=>r.status===429).length,1);
assert.equal((await snapshot()).queued,0);
