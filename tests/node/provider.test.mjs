import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { inspect, discover } from '../../src/worker/profiles.mjs';
import { readCapacity, unreserved } from '../../src/worker/engine-slots.mjs';
import { chatResponse } from '../../src/worker/providers.mjs';

const request = {
  messages:[{role:'system',content:'Respond briefly'},{role:'user',content:'weather?'},
    {role:'assistant',content:null,tool_calls:[{id:'one',type:'function',function:{name:'weather',arguments:'{"city":"Minsk"}'}}]},
    {role:'tool',tool_call_id:'one',content:'cold'}],
  tools:[{type:'function',function:{name:'weather',parameters:{type:'object',properties:{}}}}],
  max_tokens:32
};

async function serve(t,handler) {
  const calls=[];
  const server=createServer(async(req,res)=>{
    let input='';
    for await(const part of req) input+=part;
    const call={url:req.url,headers:req.headers,body:input?JSON.parse(input):null};
    calls.push(call);
    res.setHeader('content-type','application/json');
    const reply=handler(call);
    if (!reply) return res.writeHead(404).end();
    if (typeof reply!=='string') return res.end(JSON.stringify(reply));
    const bytes=Buffer.from(reply);
    const cut=bytes.indexOf('Привет')+1;
    res.write(bytes.subarray(0,cut));
    setImmediate(()=>res.end(bytes.subarray(cut)));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return {url:'http://127.0.0.1:'+server.address().port,calls};
}

async function checkChat(local) {
  const body={...request,model:local.model};
  const json=await (await chatResponse(local,body)).json();
  assert.equal(json.choices[0].finish_reason,'tool_calls');
  assert.equal(json.choices[0].message.tool_calls[0].function.arguments,'{"a":1}');
  const stream=await (await chatResponse(local,{...body,stream:true})).text();
  assert.ok(stream.endsWith('data: [DONE]\n\n'));
  const chunks=stream.split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
  const deltas=chunks.flatMap(c=>c.choices.map(ch=>ch.delta));
  assert.equal(deltas.map(d=>d.content).join(''),'Привет');
  assert.equal(deltas.map(d=>d.tool_calls?.[0].function.arguments).join(''),'{"a":1}');
  assert.equal(chunks.at(-1).usage.total_tokens,12);
  if (local.protocol==='ollama') assert.deepEqual(chunks.at(-1).timings,
    {predicted_n:4,predicted_ms:50,prompt_n:8,prompt_ms:4});
}

test('Карточка показывает движок по метаданным и сохраняет префикс адреса',async t=>{
  let props,owner;
  const {url,calls}=await serve(t,({url})=>{
    if (url==='/llm/v1/models') return {data:[{id:'llama-3',owned_by:owner}]};
    if (url==='/llm/props') return props;
  });
  for (const [metadata,ownedBy,title] of [
    [{build_info:'PolyStrata 0.2.20'},'strata','PolyStrata'],
    [{build_info:'Strata 0.1.76'},null,'Strata'],
    [{basalt:{version:'0.7.3'}},null,'Basalt'],
    [null,'basalt','Basalt'],
    [{engine:'Seppia'},null,'Seppia'],
    [null,'llamacpp','llama.cpp'],
    [{build_info:'llama.cpp b123'},null,'llama.cpp'],
    [null,'vllm','vLLM'],
    [{build_info:'untrusted title'},'private owner','OpenAI-совместимый сервер']
  ]) {
    props=metadata;
    owner=ownedBy;
    const local=await inspect(url+'/llm/v1/',undefined,'local-secret','openai');
    assert.equal(local.displayEngine,title);
    assert.equal(local.origin,url+'/llm');
    assert.ok(['OpenAI','Basalt'].includes(local.engine));
  }
  assert.ok(calls.every(c=>['/llm/v1/models','/llm/props','/llm/slots','/llm/v1/stats','/llm/metrics','/llm/metrics/prometheus','/llm/v1/telemetry','/llm/v1/status'].includes(c.url)));
  assert.equal(calls.filter(c=>c.url==='/llm/metrics').length,6);
  assert.equal(calls.filter(c=>c.url==='/llm/v1/telemetry').length,2);
  assert.equal(calls.filter(c=>c.url==='/llm/v1/status').length,2);
  assert.equal(calls.filter(c=>c.url==='/llm/metrics/prometheus').length,2);
  assert.equal(calls.filter(c=>c.url==='/llm/v1/stats').length,1);
});

test('Ollama. Обнаружение, активный контекст, NDJSON и функции',async t=>{
  const model='local:7b';
  const message={role:'assistant',content:'Привет',tool_calls:[{function:{name:'weather',arguments:{a:1}}}]};
  const {url,calls}=await serve(t,({url,body})=>{
    if(url==='/api/tags') return {models:[{model,details:{quantization_level:'Q4_K_M'}}]};
    if(url==='/api/ps') return {models:[{model,context_length:32768,size_vram:1000}]};
    if(url==='/api/show') return {template:'secret',system:'secret',model_info:{'llama.context_length':65536}};
    if(url==='/api/version') return {version:'1.2.3'};
    if(url==='/api/chat') return body.stream ? JSON.stringify({message})+'\n'+JSON.stringify({
      done:true,prompt_eval_count:8,eval_count:4,eval_duration:50000000,prompt_eval_duration:4000000}) : {message};
  });
  const local=await inspect(url);
  assert.equal(local.protocol,'ollama');
  assert.equal(local.displayEngine,'Ollama');
  assert.equal(local.details.server.version,'1.2.3');
  assert.equal(local.details.models[0].loaded,true);
  assert.equal(local.context,32768);
  assert.equal(local.details.models[0].model_info['llama.context_length'],65536);
  assert.ok(!JSON.stringify(local.details).includes('secret'));
  await checkChat(local);
  assert.equal(calls.at(-1).body.messages[3].tool_name,'weather');
  assert.equal(calls.at(-1).body.messages[2].tool_calls[0].function.arguments.city,'Minsk');
  assert.equal(calls.at(-1).body.options.num_predict,32);
});

test('Ollama. Сервер эмбеддингов не получает слот генерации даже при ручном выборе',async t=>{
  const {url}=await serve(t,({url})=>{
    if(url==='/api/tags') return {models:[{model:'embed:latest'}]};
    if(url==='/api/show') return {capabilities:['embedding']};
    if(url==='/v1/models') return {data:[{id:'embed:latest'}]};
  });
  await assert.rejects(discover(url),/генерации/);
  assert.equal(await inspect(url,'embed:latest'),null);
});

test('Anthropic. Выбор протокола по авторизации, tool_result и фрагменты SSE',async t=>{
  const {url,calls}=await serve(t,({headers,url,body})=>{
    if (headers['x-api-key']!=='client-secret' || headers['anthropic-version']!=='2023-06-01') return;
    if(url==='/v1/models') return {data:[{id:'claude',type:'model',max_input_tokens:100000,display_name:'Claude'}]};
    if(url==='/v1/messages') return body.stream ? [
      {type:'message_start',message:{usage:{input_tokens:8}}},
      {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Привет'}},
      {type:'content_block_start',index:1,content_block:{type:'tool_use',id:'two',name:'weather',input:{}}},
      ...['{"a":','1}'].map(partial_json=>({type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json}})),
      {type:'content_block_stop',index:1},{type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:4}},
      {type:'message_stop'}
    ].map(e=>'event: '+e.type+'\r\ndata: '+JSON.stringify(e)+'\r\n\r\n').join('') :
      {content:[{type:'tool_use',id:'two',name:'weather',input:{a:1}}],stop_reason:'tool_use'};
  });
  const local=await inspect(url,undefined,'client-secret');
  assert.equal(local.protocol,'anthropic');
  assert.equal(local.displayEngine,'Anthropic Messages');
  assert.equal(local.context,100000);
  assert.ok(!JSON.stringify(local.details).includes('client-secret'));
  await checkChat(local);
  const last=calls.at(-1);
  assert.equal(last.headers.authorization,undefined);
  assert.equal(last.body.messages.at(-1).content[0].tool_use_id,'one');
  assert.equal(last.body.system,'Respond briefly');
  assert.equal(last.body.tools[0].input_schema.type,'object');
});

test('Ручной выбор не делает чужих проб, метаданные скрывают ключи, пути, шаблоны и тексты',async t=>{
  const {url,calls}=await serve(t,({url})=>{
    if(url==='/v1/models') return {data:[{id:'local',meta:{n_ctx:32768,path:'C:\\secret'},api_key:'secret'}]};
    if(url==='/props') return {chat_template:'secret',default_generation_settings:{temperature:0.7,prompt:'secret'},
      system:'secret',version:'C:\\secret',model_alias:'/home/secret'};
    if(url==='/slots') return [{is_processing:false,prompt:'secret'}];
  });
  const local=await inspect(url,undefined,undefined,'openai');
  assert.equal(local.details.server.default_generation_settings.temperature,0.7);
  assert.equal(local.context,32768);
  assert.ok(!JSON.stringify(local.details).includes('secret'));
  assert.ok(calls.every(c=>!c.url.startsWith('/api/')));
  await assert.rejects(discover(url,null,'unsupported'));
});

test('Текст и несколько изображений передаются в нативном формате каждого API без потери порядка',async t=>{
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const gif='R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const cache_control={type:'ephemeral',ttl:'1h'};
  const content=[{type:'text',text:'A'},{type:'image_url',image_url:{url:'data:image/png;base64,'+png}},
    {type:'text',text:'B'},{type:'image_url',image_url:{url:'data:image/gif;base64,'+gif},cache_control}];
  const body={...request,model:'vision',messages:[{...request.messages[0],cache_control},
    {role:'user',content},...request.messages.slice(2)]};
  const {url,calls}=await serve(t,()=>({message:{content:'ok'},content:[{type:'text',text:'ok'}]}));
  for (const protocol of ['openai','anthropic','ollama'])
    await (await chatResponse({protocol,origin:url,headers:{}},body)).text();
  assert.deepEqual(calls[0].body,body);
  const anthropic=calls[1].body;
  assert.deepEqual(anthropic.system,[{type:'text',text:'Respond briefly',cache_control}]);
  assert.deepEqual(anthropic.messages[0].content,[content[0],
    {type:'image',source:{type:'base64',media_type:'image/png',data:png}},content[2],
    {type:'image',source:{type:'base64',media_type:'image/gif',data:gif},cache_control}]);
  assert.equal(anthropic.messages[2].content[0].type,'tool_result');
  assert.deepEqual(calls[2].body.messages[1],{role:'user',content:'AB',images:[png,gif]});
  assert.equal(calls[2].body.messages[3].tool_name,'weather');
});

test('Уточняем только has_vision загруженной модели Seppia и не публикуем другие поля /v1/stats',async t=>{
  let reported='one';
  const {url,calls}=await serve(t,({url})=>{
    if(url==='/v1/models') return {data:[{id:'one',owned_by:'seppia'},{id:'two',owned_by:'seppia'}]};
    if(url==='/v1/stats') return {model:reported,has_vision:true,gpu:{name:'PRIVATE'},last_request:{generated_tokens:99}};
  });
  const one=await inspect(url,['one','two'],null,'openai');
  assert.equal(one.details.models[0].has_vision,true);
  assert.equal(one.details.models[1].has_vision,undefined);
  assert.ok(!JSON.stringify(one.details).includes('PRIVATE'));
  reported='two';
  const next=await inspect(url,['one'],null,'openai',one);
  assert.equal(next.details.models[0].has_vision,undefined);
  assert.equal(calls.some(c=>c.url.includes('chat/completions')),false);
});

test('При замене движка и сохранении ID модели обновляем сведения о зрении сразу',async t=>{
  let engine='seppia';
  const {url}=await serve(t,({url})=>{
    if (url==='/v1/models') return {data:[{id:'one',owned_by:engine}]};
    if (url==='/v1/stats') return {model:'one',has_vision:true};
    if (url==='/metrics') return {engine:{model:'one',images:false},requests:[{text:'PRIVATE'}]};
  });
  const previous=await inspect(url,['one'],null,'openai');
  engine='strata';
  const current=await inspect(url,['one'],null,'openai',previous);
  assert.equal(current.details.models[0].has_vision,false);
  assert.ok(!JSON.stringify(current.details).includes('PRIVATE'));
});

test('Без /slots нужны оба счётчика, после потери показаний приём закрывается',async t=>{
  let rows;
  const {url}=await serve(t,({url})=>{
    if(url==='/v1/models') return {data:[{id:'m',owned_by:'llamacpp'}]};
    if(url==='/props') return {total_slots:2};
    if(url==='/slots') return rows;
  });
  const inspectLocal=previous=>inspect(url,'m',undefined,'openai',previous);
  const blind=await inspectLocal();
  assert.equal(blind.busy,true);
  rows=[0,1].map(id=>({id,is_processing:false}));
  const known=await inspectLocal(blind);
  assert.equal(known.slotSample.capacity.free,2);
  assert.equal((await inspectLocal({...known,metricsPath:'/metrics'})).busy,true);
});

test('Strata за прокси: каталог без слотов даёт одно место, занятость проверяется и перед POST',async t=>{
  let telemetry, metrics, status, rows;
  const {url}=await serve(t,({url})=>{
    if(url==='/v1/models') return {data:['q','other'].map(id=>({id,owned_by:'strata',context_length:262144}))};
    if(url==='/v1/telemetry') return telemetry;
    if(url==='/metrics') return metrics;
    if(url==='/v1/status') return status;
    if(url==='/slots') return rows;
  });
  const inspectLocal=previous=>inspect(url,['q'],undefined,'openai',previous);
  const local=await inspectLocal();
  assert.equal(local.busy,false);
  assert.equal(local.queue.limit,0);
  assert.equal(local.slotSample.capacity.total,1);
  const sample=()=>readCapacity(local,new AbortController().signal);
  const one=await sample();
  assert.equal(one.free,1);
  assert.equal(unreserved(one,new Map([['job',{pending:false}]])),0);
  status={service:'strata',model:'q',loaded:true,activity:{in_flight:1}};
  assert.equal((await sample()).free,0);
  metrics={engine:{model:'q'},live:{state:'generating'},requests:[{generated:99}]};
  status=undefined;
  assert.equal((await sample()).free,0);
  metrics.live.state='idle';
  assert.equal((await sample()).free,1);
  telemetry={model:{id:'q',loaded:true},work:{active:1,queued:0,slots_effective:3}};
  assert.equal((await sample()).free,2);
  telemetry.work.queued=1;
  assert.equal((await sample()).free,0);
  const monitored=await inspectLocal(local);
  assert.equal(monitored.busy,true);
  telemetry=metrics=undefined;
  assert.equal((await inspectLocal(monitored)).busy,true);
  rows=[0,1].map(id=>({id,is_processing:false}));
  assert.equal((await inspectLocal(monitored)).slotSample.capacity.free,2);
});
