import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

function textContent(value) {
  return Array.isArray(value) ? value.filter(part=>part.type==='text').map(part=>part.text).join('') : value ?? '';
}

function argumentsOf(call) {
  const value = call.function.arguments;
  return typeof value === 'string' ? JSON.parse(value || '{}') : value ?? {};
}

function ollamaRequest(body) {
  const names = new Map();
  const messages = body.messages.map(m => {
    const message = {role:m.role === 'developer' ? 'system' : m.role, content:textContent(m.content)};
    if (Array.isArray(m.content)) {
      const images=m.content.filter(part=>part.type==='image_url').map(part=>part.image_url.url.split(',')[1]);
      if (images.length) message.images=images;
    }
    if (m.tool_calls?.length) message.tool_calls = m.tool_calls.map(call=>{
      names.set(call.id,call.function.name);
      return {function:{name:call.function.name,arguments:argumentsOf(call)}};
    });
    if (m.role === 'tool') message.tool_name = m.name || names.get(m.tool_call_id);
    return message;
  });
  const options = {num_predict:body.max_completion_tokens ?? body.max_tokens, temperature:body.temperature,
    top_p:body.top_p, top_k:body.top_k, seed:body.seed, min_p:body.min_p, repeat_penalty:body.repetition_penalty,
    stop:typeof body.stop === 'string' ? [body.stop] : body.stop};
  const format = body.response_format?.type === 'json_object' ? 'json' : body.response_format?.json_schema?.schema;
  return {model:body.model,stream:!!body.stream,messages,options,tools:body.tools,format};
}

function anthropicParts(m) {
  const parts=Array.isArray(m.content) ? m.content : [{type:'text',text:m.content}];
  const blocks=[];
  for (const part of parts) {
    if (part.type==='image_url') {
      const [prefix,data]=part.image_url.url.split(',');
      const media_type=prefix.slice(5,-7); // data:<media_type>;base64
      blocks.push({type:'image',source:{type:'base64',media_type,data},cache_control:part.cache_control});
    } else if (part.text) {
      blocks.push({type:'text',text:part.text,cache_control:part.cache_control});
    }
  }
  return blocks;
}

function anthropicRequest(body) {
  const messages = [], system = [];
  for (const m of body.messages) {
    if (m.role === 'system' || m.role === 'developer') {
      const parts=anthropicParts(m);
      if (m.cache_control && parts.length) parts.at(-1).cache_control=m.cache_control;
      system.push(...parts);
      continue;
    }
    if (m.role === 'tool') {
      const result = {type:'tool_result',tool_use_id:m.tool_call_id,content:textContent(m.content),cache_control:m.cache_control};
      const previous = messages.at(-1);
      if (previous?.content[0]?.type === 'tool_result') previous.content.push(result);
      else messages.push({role:'user', content:[result]});
      continue;
    }
    const content = anthropicParts(m);
    for (const call of m.tool_calls ?? [])
      content.push({type:'tool_use',id:call.id,name:call.function.name,input:argumentsOf(call)});
    if (m.cache_control && content.length) content.at(-1).cache_control=m.cache_control;
    if (content.length) messages.push({role:m.role,content});
  }
  const tools = body.tools?.map(t=>({name:t.function.name,description:t.function.description,
    input_schema:t.function.parameters ?? {type:'object',properties:{}}}));
  const choice = body.tool_choice;
  const tool_choice = typeof choice === 'object' && choice ? {type:'tool',name:choice.function.name} :
    choice ? {type:choice === 'required' ? 'any' : choice} : undefined;
  const instructions=system.some(part=>part.cache_control) ? system : system.map(part=>part.text).join('\n\n');
  return {model:body.model,stream:!!body.stream,messages,system:instructions || undefined,
    tools:tools?.length ? tools : undefined,tool_choice:tools?.length ? tool_choice : undefined,
    max_tokens:body.max_completion_tokens ?? body.max_tokens ?? 4096,
    temperature:body.temperature,top_p:body.temperature == null ? body.top_p : undefined,top_k:body.top_k,
    stop_sequences:typeof body.stop === 'string' ? [body.stop] : body.stop};
}

function toolCall(id,name,args) {
  return {id:id || 'call_'+randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args ?? {})}};
}

function reason(value,hasTools) {
  if (value === 'max_tokens' || value === 'length') return 'length';
  return hasTools || value === 'tool_use' ? 'tool_calls' : 'stop';
}

function completion(data,model,ollama) {
  if (data.error || (ollama ? !data.message : !Array.isArray(data.content))) throw Error('Некорректный ответ API');
  const message = {role:'assistant',content:''};
  const calls = [];
  if (ollama) {
    message.content = data.message.content ?? '';
    if (data.message.thinking) message.reasoning_content = data.message.thinking;
    for (const c of data.message.tool_calls ?? []) calls.push(toolCall(c.id,c.function.name,argumentsOf(c)));
  } else {
    for (const c of data.content) {
      if (c.type === 'text') message.content += c.text;
      if (c.type === 'thinking') message.reasoning_content = (message.reasoning_content ?? '') + c.thinking;
      if (c.type === 'tool_use') calls.push(toolCall(c.id,c.name,c.input));
    }
  }
  if (calls.length) message.tool_calls = calls;
  const input = data.prompt_eval_count ?? data.usage?.input_tokens ?? 0;
  const output = data.eval_count ?? data.usage?.output_tokens ?? 0;
  return {timings:ollamaTimings(data),id:data.id ?? 'chatcmpl-'+randomUUID(),object:'chat.completion',model,
    choices:[{index:0,message,finish_reason:reason(data.stop_reason ?? data.done_reason,calls.length)}],
    usage:{prompt_tokens:input,completion_tokens:output,total_tokens:input+output}};
}

// Decode UTF-8 before splitting. A transport chunk can end in the middle of a character or JSON record.
async function* records(stream,ollama) {
  let pending = '';
  for await (const text of stream.pipeThrough(new TextDecoderStream())) {
    pending += text;
    if (pending.length > 8*1024*1024) throw Error('Слишком длинная строка потока');
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (!line.trim() || (!ollama && !line.startsWith('data:'))) continue;
      yield JSON.parse(ollama ? line : line.slice(5));
    }
  }
  if (pending.trim() && (ollama || pending.startsWith('data:'))) yield JSON.parse(ollama ? pending : pending.slice(5));
}

async function* streamChat(stream,model,ollama) {
  const id = 'chatcmpl-'+randomUUID();
  const frame = (delta,finish_reason=null)=>Buffer.from('data: '+JSON.stringify({
    id,object:'chat.completion.chunk',model,choices:[{index:0,delta,finish_reason}]
  })+'\n\n');
  let tools = 0, finish, input = 0, output = 0;
  const blocks = new Map();
  yield frame({role:'assistant'});
  for await (const item of records(stream,ollama)) {
    if (item.error || item.type === 'error') throw Error('Сервер прервал генерацию');
    if (ollama) {
      const m = item.message;
      if (m?.thinking) yield frame({reasoning_content:m.thinking});
      if (m?.content) yield frame({content:m.content});
      for (const call of m?.tool_calls ?? [])
        yield frame({tool_calls:[{index:tools++,...toolCall(call.id,call.function.name,argumentsOf(call))}]});
      if (!item.done) continue;
      finish = item.done_reason;
      input = item.prompt_eval_count ?? 0;
      output = item.eval_count ?? 0;
    } else {
      const d = item.delta, block = item.content_block;
      if (item.type === 'message_start') input = item.message?.usage?.input_tokens ?? 0;
      if (item.type === 'content_block_start' && block.type === 'tool_use') {
        const tool = {index:tools++,args:false};
        blocks.set(item.index,tool);
        const initial = Object.keys(block.input ?? {}).length ? JSON.stringify(block.input) : '';
        tool.args = initial.length>0;
        yield frame({tool_calls:[{index:tool.index,id:block.id,type:'function',function:{name:block.name,arguments:initial}}]});
      }
      if (d?.type === 'text_delta') yield frame({content:d.text});
      if (d?.type === 'thinking_delta') yield frame({reasoning_content:d.thinking});
      const tool = blocks.get(item.index);
      if (tool && d?.type === 'input_json_delta' && d.partial_json) {
        tool.args = true;
        yield frame({tool_calls:[{index:tool.index,function:{arguments:d.partial_json}}]});
      }
      if (tool && item.type === 'content_block_stop' && !tool.args)
        yield frame({tool_calls:[{index:tool.index,function:{arguments:'{}'}}]});
      if (item.type === 'message_delta') {
        finish = d?.stop_reason;
        output = item.usage?.output_tokens ?? 0;
      }
      if (item.type !== 'message_stop') continue;
    }
    yield frame({},reason(finish,tools));
    if (input || output) yield Buffer.from('data: '+JSON.stringify({id,model,object:'chat.completion.chunk',choices:[],
      timings:ollamaTimings(item),usage:{prompt_tokens:input,completion_tokens:output,total_tokens:input+output}})+'\n\n');
    yield Buffer.from('data: [DONE]\n\n');
    return;
  }
  throw Error('Поток оборвался до завершения генерации');
}

export async function chatResponse(local,body,signal) {
  const ollama = local.protocol === 'ollama', anthropic = local.protocol === 'anthropic';
  const route = ollama ? '/api/chat' : anthropic ? '/v1/messages' : '/v1/chat/completions';
  const payload = ollama ? ollamaRequest(body) : anthropic ? anthropicRequest(body) : body;
  const res = await fetch(local.origin+route,{method:'POST',redirect:'error',signal,
    headers:{'Content-Type':'application/json',...local.headers},body:JSON.stringify(payload)});
  if (!res.ok || (!ollama && !anthropic)) return res;
  if (!body.stream) return Response.json(completion(await res.json(),body.model,ollama));
  const readable = Readable.from(streamChat(res.body,body.model,ollama),{objectMode:false});
  return new Response(Readable.toWeb(readable),{headers:{'Content-Type':'text/event-stream'}});
}

// Ollama reports nanoseconds. Map the two timed phases onto the llama.cpp timing fields.
function ollamaTimings(item) {
  if (!Number.isFinite(item.eval_duration) && !Number.isFinite(item.prompt_eval_duration)) return;
  return {predicted_n:item.eval_count,prompt_n:item.prompt_eval_count,
    predicted_ms:Number.isFinite(item.eval_duration) ? item.eval_duration/1e6 : undefined,
    prompt_ms:Number.isFinite(item.prompt_eval_duration) ? item.prompt_eval_duration/1e6 : undefined};
}
