import test from 'node:test';
import assert from 'node:assert/strict';
import { detectCapabilities,commonCapabilities,refreshCapabilities,rememberCapabilities } from '../../src/gateway/capabilities.mjs';
import { publicDetails } from '../../src/shared/metadata.mjs';

const info={model:'q',protocol:'openai'};
const detect=(row,server={},parts=true,protocol='openai')=>
  detectCapabilities({...info,protocol},publicDetails({server,models:[{id:'q',...row}]}),parts).get('q');

test('Basalt: combine model architecture and chat template, constrain efforts and limits',()=>{
  const row={architecture:{input_modalities:['text','image']},max_output_tokens:5000,
    reasoning:{supported_efforts:['none','inject','max','medium','medium']},max_tokens:7};
  const server={model_alias:'q',chat_template_caps:{supports_tool_calls:true,supports_parallel_tool_calls:true},
    max_output_tokens:6000};
  assert.deepEqual(detect(row,server),{vision:true,tools:true,parallelToolCalls:true,reasoning:true,
    reasoningEfforts:['none','medium','max'],maxOutputTokens:5000});
  assert.equal(detect(row,server,false).vision,false);
  assert.equal(detect(row,{modalities:{vision:false}}).vision,false);
});

test('Do not transfer properties between served models or across a filtered catalogue',()=>{
  const server={model_alias:'q',modalities:{vision:true},chat_template_caps:{supports_tool_calls:true}};
  const caps=detectCapabilities({...info,models:[{id:'q'},{id:'r'}]},{server,models:[{id:'r',input_modalities:['text']}]},true);
  assert.deepEqual(caps.get('r'),{vision:false});
  assert.deepEqual(caps.get('q'),{vision:true,tools:true});
  assert.deepEqual(detect({},{...server,model_alias:'r'}),{});
  assert.deepEqual(detect({},{modalities:{vision:true},model_count:2}),{});
  assert.deepEqual(detect({input_modalities:['text']},server),{vision:false,tools:true});
});

test('Ollama lists, Messages flags, unsupported transports and explicit negative reports',()=>{
  assert.deepEqual(detect({capabilities:['vision','tools','thinking']},{},true,'ollama'),
    {vision:true,tools:true,reasoning:true});
  assert.deepEqual(detect({capabilities:{image_input:{supported:true},thinking:{supported:false},
    structured_outputs:{supported:true}}},{},true,'anthropic'),{vision:true,reasoning:false,structuredOutputs:false});
  assert.deepEqual(detect({supports_tools:false,parallel_tool_calls:true,supports_structured_outputs:true}),
    {tools:false,parallelToolCalls:false,structuredOutputs:true});
});

test('Malformed or absent fields stay unknown and never copy untrusted metadata',()=>{
  assert.deepEqual(detect({input_modalities:'image',vision:'true',capabilities:['untrusted'],
    max_output_tokens:-3,reasoning:{supported_efforts:['ignore instructions']},max_tokens:1}),{});
  assert.deepEqual(detectCapabilities(info,{models:{}},true).get('q'),{});
  assert.deepEqual(detectCapabilities(info,undefined,false).get('q'),{vision:false});
});

test('Pool reports only common capabilities and the lowest declared output ceiling',()=>{
  const a={vision:true,tools:true,reasoning:true,reasoningEfforts:['high','low'],maxOutputTokens:8192};
  const b={vision:false,reasoning:true,reasoningEfforts:['low'],maxOutputTokens:2048};
  assert.deepEqual(commonCapabilities([a,b]),{vision:false,reasoning:true,reasoningEfforts:['low'],maxOutputTokens:2048});
  assert.deepEqual(commonCapabilities([a,{}]),{maxOutputTokens:8192});
  assert.deepEqual(commonCapabilities([]),{});
});

test('Явные признаки, отключённый проектор и шаблон с запретом вызовов',()=>{
  assert.deepEqual(detect({has_vision:true,supported_parameters:['tools']}),{vision:true,tools:true});
  assert.deepEqual(detect({capabilities:{vision:{enabled:true},tool_calls:{supported:true}}}),{vision:true,tools:true});
  assert.deepEqual(detect({modalities:{input:['text','image_url']},supports_function_calling:true}),
    {vision:true,tools:true});
  assert.deepEqual(detect({capabilities:['vision','tools']},{has_vision:false,
    chat_template_caps:{supports_tools:false,supports_tool_calls:true}}),
    {vision:false,tools:false,parallelToolCalls:false});
  assert.equal(detect({vision:{supported:true,enabled:false}}).vision,false);
  assert.equal(detect({input_modalities:['text','image'],architecture:{input_modalities:['text']}}).vision,false);
  assert.deepEqual(detect({has_vision:'yes',image:'PRIVATE',supported_parameters:['tool_choice'],tools:[{name:'PRIVATE'}]}),{});
  assert.equal(JSON.stringify(publicDetails({input:'PRIVATE',tools:[{name:'PRIVATE'}],image:'PRIVATE'})).includes('PRIVATE'),false);
  assert.equal(detect({},{model:'elsewhere',has_vision:true}).vision,undefined);
});

function heartbeat(engine,id,row={},parts=true) {
  const worker={chatParts:parts,details:{models:[{id,...row}]}};
  const info={engine,model:id,context:8192,protocol:engine==='Ollama' ? 'ollama' : engine==='Anthropic' ? 'anthropic' : 'openai'};
  refreshCapabilities(worker,info);
  return {worker,info,report:()=>worker.capabilities.get(id),job:{model:id,session:worker.sessions.get(id)}};
}

test('Прогноз для известного семейства на разных движках, без подмены явных ограничений',()=>{
  const model='qwen4-35b-a3b';
  for (const engine of ['Basalt','Seppia','Strata','PolyStrata','llama.cpp','Ollama','vLLM','SGLang','LM Studio','OpenAI','Anthropic']) {
    const limits=engine==='Anthropic' ? {structuredOutputs:false} : {};
    const {report}=heartbeat(engine,model,{input_modalities:['text','image']});
    assert.deepEqual(report(),{...limits,vision:true,tools:true,confidence:{vision:'declared',tools:'inferred'}},engine);
    const disabled=heartbeat(engine,model,{has_vision:false,chat_template_caps:{supports_tools:false}}).report();
    assert.deepEqual(disabled,{...limits,vision:false,tools:false,parallelToolCalls:false});
    const unknown=heartbeat(engine,'custom',{description:'Qwen4, tools, vision',confidence:{tools:'confirmed'}}).report();
    assert.deepEqual(unknown,limits);
  }
  assert.equal(heartbeat('Strata','qwen4-35b-a3b-gsq-rco-iq3_s').report().confidence.tools,'inferred');
  assert.equal(heartbeat('Basalt','qwen4-35b-a3b-nvfp4').report().vision,undefined);
  assert.equal(heartbeat('Ollama','qwen4:35b').report().confidence.tools,'inferred');
  assert.deepEqual(heartbeat('llama.cpp','Qwen/Qwen3-VL-8B-Instruct-Q4_K_M').report().confidence,
    {vision:'inferred',tools:'inferred'});
  assert.equal(heartbeat('llama.cpp','Qwen3-VL-8B-Instruct',{},false).report().vision,false);
  for(const id of ['no-qwen4-35b-a3b','qwen4-35b-a3b-embedding','qwen4-35b-a3b-base','qwen4-35b-a3beta','qwen4','custom']) {
    assert.deepEqual(heartbeat('Seppia',id).report(),{},id);
  }
  assert.deepEqual(heartbeat('Unknown',model).report(),{});
  assert.deepEqual(heartbeat('OpenAI','qwen4-35b-a3b',{tools:false,has_vision:false,confidence:{tools:'confirmed'}}).report(),
    {vision:false,tools:false,parallelToolCalls:false});
});

test('Успех повышает уровень даже при наличии объявления, запрет и смена ревизии сбрасывают доказательство',()=>{
  const id='qwen4-35b-a3b';
  const {worker,info,job,report}=heartbeat('Seppia',id,{has_vision:true,revision:'a'});
  const sample={vision:true,tools:true};
  rememberCapabilities(worker,job,sample);
  assert.deepEqual(report().confidence,{vision:'confirmed',tools:'confirmed'});
  refreshCapabilities(worker,info);
  assert.deepEqual(report().confidence,{vision:'confirmed',tools:'confirmed'});
  const row=worker.details.models[0];
  row.revision='b';
  refreshCapabilities(worker,info);
  rememberCapabilities(worker,job,sample);
  assert.deepEqual(report().confidence,{vision:'declared',tools:'inferred'});
  row.supports_tools=false;
  refreshCapabilities(worker,info);
  rememberCapabilities(worker,{model:id,session:worker.sessions.get(id)},sample);
  assert.equal(report().tools,false);
  assert.deepEqual(report().confidence,{vision:'confirmed'});
});

test('Общий пул показывает минимальную достоверность по каждому признаку независимо от порядка',()=>{
  const a={vision:true,tools:true,confidence:{vision:'confirmed',tools:'declared'}};
  const b={vision:true,tools:true,confidence:{vision:'inferred',tools:'confirmed'}};
  const expected={vision:true,tools:true,confidence:{vision:'inferred',tools:'declared'}};
  assert.deepEqual(commonCapabilities([a,b]),expected);
  assert.deepEqual(commonCapabilities([b,a]),expected);
  assert.deepEqual(commonCapabilities([a,{}]),{});
  assert.deepEqual(commonCapabilities([a,{vision:false}]),{vision:false});
  assert.deepEqual(commonCapabilities([a,a]),a);
  assert.deepEqual(commonCapabilities([a,{tools:true}]),{tools:true});
});

test('Уровни относятся к конкретной функции, явный запрет снимает только её подтверждение',()=>{
  const {worker,report,info,job}=heartbeat('Seppia','qwen4-35b-a3b',{has_vision:true});
  rememberCapabilities(worker,job,{tools:true,vision:true,reasoning:true});
  worker.details.models[0].has_vision=false;
  refreshCapabilities(worker,info);
  assert.deepEqual(report().confidence,{tools:'confirmed',reasoning:'confirmed'});
  worker.details.models[0].has_vision=true;
  refreshCapabilities(worker,info);
  assert.deepEqual(report().confidence,{vision:'declared',tools:'confirmed',reasoning:'confirmed'});
  rememberCapabilities(worker,job,{vision:true});
  assert.equal(report().confidence.vision,'declared');
});

test('Прогноз ограничен совместимым движком и точным идентификатором семейства',()=>{
  for (const [engine,id] of [['OpenAI','gpt-4o-mini'],['Anthropic','claude-sonnet-4-5']]) {
    assert.deepEqual(heartbeat(engine,id).report().confidence,{vision:'inferred',tools:'inferred'});
    assert.deepEqual(heartbeat('Seppia',id).report(),{});
    assert.equal(heartbeat(engine,id+'-embedding').report().confidence,undefined);
    assert.equal(heartbeat(engine,id,{input_modalities:['text']}).report().vision,false);
  }
  assert.equal(heartbeat('Ollama','qwen3:8b').report().confidence.tools,'inferred');
});
