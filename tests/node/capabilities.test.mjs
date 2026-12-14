import test from 'node:test';
import assert from 'node:assert/strict';
import { detectCapabilities,commonCapabilities } from '../../src/gateway/capabilities.mjs';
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
