import test from 'node:test';
import assert from 'node:assert/strict';
import {slotSample,strataSample,machineSample,seppiaSample} from '../../src/worker/engine-stats.mjs';
import {gauges,probe} from '../../src/worker/gauges.mjs';
import {setTimeout as delay} from 'node:timers/promises';

test('llama.cpp: обе формы next_token, пустые слоты и несовпадение модели',()=>{
  const active={id:1,is_processing:true,n_ctx:8192,n_prompt_tokens:35,n_prompt_tokens_processed:20,
    n_prompt_tokens_cache:10,next_token:{n_decoded:5},prompt:'PRIVATE'};
  const idle={id:0,is_processing:false};
  const slots=[idle,active];
  assert.equal(slotSample(slots,'q'),undefined);
  assert.equal(slotSample([idle,{...active,model:'other'}],'q',true),undefined);
  assert.equal(slotSample([active,active],'q',true),undefined);
  const a=slotSample(slots,'q',true);
  assert.equal(a.generated,5);
  assert.equal(a.cachePercent,33.3);
  assert.equal(a.contextUsed,35);
  assert.deepEqual(slotSample([{...active,next_token:[active.next_token]}],'q',true),a);
  assert.ok(!JSON.stringify(a).includes('PRIVATE'));
});

test('Strata и PolyStrata: текущая работа, без истории и параллельных чужих запросов',()=>{
  const active={id:12,state:'decoding',prompt_tokens:120,generated:18,first_engine_token_s:0.21};
  const payload={work:{active:1,requests:[active],slots:[{state:'idle'},
    {state:'decoding',request_id:12,prompt_tokens:120,generated:18,tok_s:62}]},
    model:{id:'q',context:8192},rates:{prefill_tok_s:501},recent:[{output_tokens:9000}],
    devices:[{mem_used:1048576,temp:61}],ram:{used:2097152}};
  const sample=strataSample(payload,'q');
  assert.equal(sample.generated,18);
  assert.equal(sample.contextUsed,138);
  assert.equal(sample.ttftMs,210);
  assert.equal(sample.decodeTps,62);
  assert.equal(machineSample(payload).vramMiB,1);
  assert.equal(machineSample(payload).ramMiB,2);
  assert.equal(strataSample(payload,'other'),undefined);
  for (const change of [{queued:1},{active:2},{requests:[active,active]},{active:0},
    {slots:[{state:'reading',request_id:33}]},{requests_omitted:1}]) {
    assert.equal(strataSample({...payload,work:{...payload.work,...change}},'q'),undefined);
  }
  const metrics={engine:{model:'q',max_context:32768},live:{state:'generating',generated:80,
    prompt_tokens:100,reused:40,tok_s:53},requests:[{generated:8000}]};
  const previous=strataSample(metrics,'q');
  assert.equal(previous.contextUsed,180);
  assert.equal(previous.cachePercent,40);
  assert.equal(previous.contextLimit,32768);
  assert.equal(strataSample({...metrics,live:{state:'idle'}},'q'),undefined);
});

test('Seppia: счётчик KV и оборудование без last_request и названия GPU',()=>{
  const stats={model:'q',queue:{running:true,waiting:0},kv:{used_tokens:420,max_tokens:8192},
    last_request:{generated_tokens:999,decode_tok_s:300},gpu:{name:'PRIVATE',vram_used_bytes:1048576,util_pct:0,temp_c:65},
    system:{ram_total_bytes:1073741824}};
  assert.deepEqual(seppiaSample(stats,'q'),{contextUsed:420,contextLimit:8192});
  assert.equal(seppiaSample({...stats,queue:{running:false}},'q'),undefined);
  assert.deepEqual(seppiaSample({...stats,queue:{running:1,waiting:0}},'q'),{contextUsed:420,contextLimit:8192});
  assert.equal(seppiaSample({...stats,queue:{running:2,waiting:0}},'q'),undefined);
  assert.equal(seppiaSample(stats,'other'),undefined);
  const h=machineSample(stats);
  assert.equal(h.gpuPercent,0);
  assert.equal(h.ramTotalMiB,1024);
  assert.ok(!JSON.stringify(h).includes('PRIVATE'));
});

test('Переход с недоступного /v1/telemetry на /metrics, отключённые датчики и завершение задания',async t=>{
  const paths=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    paths.push(url);
    assert.equal(options.redirect,'error');
    if (url.endsWith('telemetry')) return new Response('unavailable',{status:404});
    return Response.json({engine:{model:'q'},live:{state:'generating',tok_s:42,generated:110},
      hardware:{gpu_temp:60},requests:[{text:'PRIVATE'}]});
  });
  const control=new AbortController();
  const poll=gauges({origin:'http://localhost:8080',displayEngine:'PolyStrata',protocol:'openai'},control.signal);
  const job={id:'a',model:'q',signal:control.signal};
  poll(job,false);
  await delay(350);
  const sample=poll(job,false);
  assert.equal(sample.hardware,null);
  assert.equal(sample.live.decodeTps,42);
  assert.equal(poll(null,false).live,undefined);
  assert.deepEqual(paths,['http://localhost:8080/v1/telemetry','http://localhost:8080/metrics']);
});

test('Просроченный ответ датчика не попадает в следующую задачу, отмена и ошибки необязательных API',async t=>{
  let finish;
  t.mock.method(globalThis,'fetch',async url=>{
    if (url.endsWith('oversize')) return new Response(' '.repeat(2*1024*1024)+'{}');
    if (url.endsWith('bad')) return new Response('not json');
    if (url.endsWith('error')) throw Error('offline');
    return await new Promise(resolve=>{finish=resolve;});
  });
  const control=new AbortController();
  const local={origin:'http://localhost:8080',protocol:'openai',displayEngine:'llama.cpp'};
  for (const path of ['/oversize','/bad','/error']) assert.equal(await probe(local,path,control.signal),undefined);
  const poll=gauges(local,control.signal);
  const a={id:'a',model:'q',signal:control.signal};
  poll(a,false);
  await delay(350);
  const b={...a,id:'b'};
  poll(b,false);
  finish(Response.json([{is_processing:true,model:'q',generated:555}]));
  await delay(20);
  assert.equal(poll(b,false).live,undefined);
  control.abort();
});
