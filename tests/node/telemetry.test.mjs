import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {observeGeneration,requestedFeatures} from '../../src/gateway/generation.mjs';
import {telemetry,updateGauges} from '../../src/gateway/telemetry.mjs';
import {gauges,machineSample,slotSample} from '../../src/worker/gauges.mjs';

test('SSE: границы UTF-8, роль, reasoning, timings и повторное usage',()=>{
  let now=105;
  const observer=observeGeneration({sentAt:100,stream:true,waitMs:24},()=>now);
  const event=value=>{
    const bytes=Buffer.from('data: '+JSON.stringify(value)+'\r\n\r\n');
    for (const byte of bytes) observer.push(Buffer.from([byte]));
  };
  event({choices:[{delta:{role:'assistant',content:''}}]});
  now=140;
  event({choices:[{delta:{reasoning_content:'приватно'}}]});
  now=300;
  event({choices:[{finish_reason:'length'}],timings:{prompt_n:50,cache_n:50,prompt_ms:200,
    predicted_n:20,predicted_ms:500,draft_n:10,draft_n_accepted:7}});
  for (let i=0;i<2;i++) event({choices:[],usage:{prompt_tokens:100,completion_tokens:20}});
  observer.push(Buffer.from('data: [DONE]'));
  assert.deepEqual(observer.finish(),{output:20,decoded:20,decodeMs:500,processed:50,prefillMs:200,
    draft:10,accepted:7,cached:50,cacheBase:100,firstMs:40,waitMs:24});
});

test('Ошибка, оборванный поток и слишком большой JSON не попадают в историю',()=>{
  for (const text of ['data: {"error":{}}\ndata: [DONE]','data: {"choices":[]}', 'data: {','data: [DONE]',
    'data: {"choices":[{"finish_reason":"error"}]}\ndata: [DONE]']) {
    const observer=observeGeneration({stream:true});
    observer.push(Buffer.from(text));
    assert.equal(observer.finish(),undefined);
  }
  const json=observeGeneration({stream:false});
  json.push(Buffer.alloc(1024*1024+1,32));
  json.push(Buffer.from('{"choices":[{"message":{}}]}'));
  assert.equal(json.finish(),undefined);
});

test('Без streaming нет времени первого токена. Ноль отличается от пропуска',()=>{
  const observer=observeGeneration({stream:false});
  observer.push(Buffer.from(JSON.stringify({choices:[{message:{content:'текст'}}],
    timings:{predicted_ms:0,predicted_n:9,draft_n:2,draft_n_accepted:3},usage:{completion_tokens:0}})));
  const sample=observer.finish();
  assert.equal(sample.firstMs,undefined);
  assert.equal(sample.draft,undefined);
  assert.equal(sample.decodeMs,undefined);
  assert.equal(sample.output,0);
});

test('Только числовые показатели, один активный слот и актуальное задание',()=>{
  const slot={model:'q',is_processing:true,generated:12,n_ctx:9000,ctx_used:36,tok_s:65,
    ttft_s:0.6,drafts_offered:10,drafts_accepted:0,prompt:'SECRET'};
  assert.equal(slotSample([slot,slot],'q'),undefined);
  assert.equal(slotSample([slot],'other'),undefined);
  assert.equal(slotSample([{...slot,is_processing:false}],'q'),undefined);
  const live=slotSample([slot],'q');
  assert.equal(live.draftPercent,0);
  assert.equal(live.ttftMs,600);
  const hardware=machineSample({hardware:{ram_used:1024**3,gpus:[{name:'SECRET',temp:71,util:20,mem_used:1024**2}]}});
  assert.equal(hardware.vramMiB,1);
  assert.equal(hardware.ramMiB,1024);
  const w={job:{sent:true,id:'new'}};
  updateGauges(w,{running:'old',live});
  assert.equal(w.job.live,undefined);
  updateGauges(w,{connectorVersion:'1.14.0',running:'new',live:{...live,prompt:'SECRET',cachePercent:500},
    hardware:{...hardware,powerW:'SECRET'}});
  assert.equal(w.job.live.value.cachePercent,undefined);
  assert.equal(w.job.live.value.decodeTps,65);
  assert.equal(JSON.stringify([w,live,hardware]).includes('SECRET'),false);
  updateGauges(w,{hardware:null});
  assert.equal(w.hardware,undefined);
});

test('72 часа, взвешенная скорость, перезапуск, разные модели и срок жизни датчиков',t=>{
  const dir=mkdtempSync(join(tmpdir(),'generation-'));
  let stats=telemetry(dir);
  t.after(()=>{stats.close();rmSync(dir,{recursive:true,force:true});});
  const now=Date.now()-Date.now()%60000;
  const w={id:'123456789abc',info:{model:'q'},job:{sent:true,id:'j'}};
  stats.record(w,'q',{output:25,decoded:25,decodeMs:500,firstMs:200,waitMs:0,private:'SECRET'},now);
  stats.record(w,'q',{output:55,decoded:55,decodeMs:1500,waitMs:100},now);
  stats.record(w,'other',{output:9},now);
  stats.close();
  stats=telemetry(dir);
  assert.equal(readFileSync(join(dir,'generation.sqlite')).includes('SECRET'),false);
  updateGauges(w,{running:'j',live:{generated:17},hardware:{powerW:123},connectorVersion:'1.14.0'},now);
  assert.equal(stats.snapshot(w,now).live.generated,17);
  assert.equal(stats.snapshot(w,now+5000).live,undefined);
  assert.equal(stats.snapshot(w,now+30000).hardware,undefined);
  const rows=stats.snapshot(w,now+72*3600000-1).models;
  assert.equal(rows.length,1);
  assert.deepEqual(JSON.parse(JSON.stringify(rows[0])),{model:'q',requests:2,outputTokens:80,
    countedOutputs:2,decodeTps:40,ttftMs:200,queueMs:50});
  stats.sweep(now+72*3600000);
  assert.equal(stats.snapshot(w,now+72*3600000),undefined);
});

test('Датчики выключены по умолчанию. Отключение отменяет публикацию уже полученного ответа',async t=>{
  const paths=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    paths.push(url);
    assert.equal(options.redirect,'error');
    return Response.json({history:['PRIVATE'],hardware:{gpus:[{power:89}]}});
  });
  const samples=gauges({origin:'http://localhost:8081',engine:'Basalt'},new AbortController().signal);
  assert.equal(samples().hardware,null);
  assert.equal(paths.length,0);
  samples(null,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(samples(null,false).hardware,null);
  assert.equal(samples(null,true).hardware,undefined);
  await new Promise(resolve=>setImmediate(resolve));
  const result=samples(null,true);
  assert.equal(result.hardware.powerW,89);
  assert.equal(JSON.stringify(result).includes('PRIVATE'),false);
  assert.deepEqual(paths,['http://localhost:8081/metrics','http://localhost:8081/metrics']);
});

test('Учитываем только запрошенную функцию с полными аргументами и завершённым ответом',()=>{
  const features=requestedFeatures({tools:[null,{}, {type:'function',function:{name:'example'}}]});
  assert.equal(requestedFeatures({tools:{}}).names.size,0);
  function sample(name,args,end='tool_calls',tail='') {
    const job={stream:true,features,sentAt:0};
    const observer=observeGeneration(job,()=>50);
    const frame=choice=>observer.push(Buffer.from('data: '+JSON.stringify({choices:[choice]})+'\n'));
    const chunk=fn=>frame({delta:{tool_calls:[{index:0,function:fn}]}});
    chunk({name:name.slice(0,3),arguments:''});
    chunk({name:name.slice(3),arguments:args});
    if (end) frame({finish_reason:end,delta:{}});
    if (tail) observer.push(Buffer.from(tail));
    return observer.finish();
  }
  const ok=sample('example','{"a":"PRIVATE"}');
  assert.equal(ok.tools,true);
  assert.ok(!JSON.stringify(ok).includes('PRIVATE'));
  for (const bad of ['{','[]','null','"text"',' '.repeat(65536)+'{}'])
    assert.equal(sample('example',bad).tools,undefined);
  assert.equal(sample('other','{}').tools,undefined);
  assert.equal(sample('example','{}','length').tools,undefined);
  assert.equal(sample('example','{}',null),undefined);
  assert.equal(sample('example','{}','tool_calls','data: {"error":{}}\n'),undefined);
  assert.equal(sample('example','{}','tool_calls','data: {"choices":'),undefined);
});

test('Одного HTTP 200 и картинки мало. Требуются токены входного изображения',()=>{
  function sample(image_tokens,requested=true,end='stop') {
    const job={features:{image:requested,names:new Set()}};
    const observer=observeGeneration(job);
    observer.push(Buffer.from(JSON.stringify({choices:[{message:{content:'ok'},finish_reason:end}],
      usage:{prompt_tokens_details:{image_tokens}}})));
    return observer.finish()?.vision;
  }
  assert.equal(sample(128),true);
  assert.equal(sample(128,false),undefined);
  assert.equal(sample(128,true,'length'),undefined);
  for (const invalid of [-1,0,1.2,'123',null,undefined,999999999]) assert.equal(sample(invalid),undefined);
});

test('Точный счётчик потока, сброс, приоритет датчика движка и срок действия',t=>{
  const dir=mkdtempSync(join(tmpdir(),'live-'));
  const stats=telemetry(dir);
  t.after(()=>{stats.close();rmSync(dir,{recursive:true,force:true});});
  let now=1000;
  const job={sent:true,id:'job',model:'q',stream:true,sentAt:900};
  const w={id:'worker',info:{model:'q'},job};
  const observer=observeGeneration(job,()=>now);
  const event=n=>observer.push(Buffer.from('data: '+JSON.stringify({x_completion_tokens:n,
    choices:[{delta:{content:'PRIVATE'}}]})+'\n'));
  event(undefined);
  assert.equal(stats.snapshot(w,now)?.live,undefined);
  event(5);
  now+=500;
  event(20);
  assert.deepEqual(stats.snapshot(w,now).live,{generated:20,decodeTps:30,model:'q',ttftMs:100});
  event(2);
  assert.equal(stats.snapshot(w,now).live.decodeTps,undefined);
  updateGauges(w,{running:'job',live:{generated:3,contextUsed:70}},now);
  assert.deepEqual(stats.snapshot(w,now).live,{generated:3,model:'q',contextUsed:70,ttftMs:100});
  assert.equal(stats.snapshot(w,now+5000)?.live,undefined);
  w.job=null;
  assert.equal(stats.snapshot(w,now)?.live,undefined);
});

test('Параллельные вызовы требуют двух полных функций с разными ID в одном ответе',()=>{
  const features=requestedFeatures({tools:[{type:'function',function:{name:'hello'}}]});
  const call=(id,args='{}')=>({id,type:'function',function:{name:'hello',arguments:args}});
  for (const [other,parallel] of [[call('b'),true],[call('a'),undefined],[call('b','{'),undefined]]) {
    const observer=observeGeneration({features});
    observer.push(Buffer.from(JSON.stringify({choices:[{message:{tool_calls:[call('a'),other]},finish_reason:'tool_calls'}]})));
    const sample=observer.finish();
    assert.equal(sample.tools,true);
    assert.equal(sample.parallelToolCalls,parallel);
  }
  const observer=observeGeneration({features,stream:true,sentAt:0},()=>5);
  for (const choice of [
    {delta:{tool_calls:[{index:1,...call('b','{')},{index:0,...call('a','{')}]}},
    {delta:{tool_calls:[0,1].map(index=>({index,function:{arguments:'}'}}))}},
    {finish_reason:'tool_calls'}
  ]) observer.push(Buffer.from('data: '+JSON.stringify({choices:[choice]})+'\n'));
  assert.equal(observer.finish().parallelToolCalls,true);
});

test('Отдельное поле рассуждения учитывается только в успешном ответе, сам текст не сохраняется',()=>{
  for (const [reasoning_content,finish_reason,expected] of [
    ['PRIVATE','stop',true],['  ','stop',undefined],[123,'stop',undefined],['PRIVATE','length',undefined]
  ]) {
    const observer=observeGeneration({});
    observer.push(Buffer.from(JSON.stringify({choices:[{message:{reasoning_content,content:'PRIVATE'},finish_reason}]})));
    const sample=observer.finish();
    assert.equal(sample.reasoning,expected);
    assert.ok(!JSON.stringify(sample).includes('PRIVATE'));
  }
});
