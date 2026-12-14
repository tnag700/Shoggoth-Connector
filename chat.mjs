const fields = new Set([
  'model','messages','tools','tool_choice','parallel_tool_calls','stream','stream_options',
  'temperature','top_p','top_k','max_tokens','max_completion_tokens','stop','seed','min_p',
  'presence_penalty','frequency_penalty','repetition_penalty','reasoning_effort','chat_template_kwargs',
  'response_format'
]);
const messageFields = new Set(['role','name','content','reasoning_content','reasoning','tool_calls','tool_call_id',
  'cache_control','reasoning_details','refusal','annotations']);
const roles = new Set(['system','developer','user','assistant','tool']);
const textFields = new Set(['type','text','cache_control']);
const partFields = new Set(['type','image_url','cache_control']);
const imageFields = new Set(['url','detail']);
const cacheFields = new Set(['type','ttl']);
const knownNames = new Set([...fields,...messageFields,...textFields,...partFields,...imageFields,...cacheFields,
  'audio','file','file_id','images','input_audio','input_image','input_text','id','metadata','logprobs','top_logprobs',
  'function_call','functions','providerOptions','provider_options','thinking','user','n','store','modalities',
  'logit_bias','prediction','service_tier','verbosity','prompt_cache_key','safety_identifier','reasoning_budget']);
export const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;

const enginePaths = new Set([
  'messages[]','messages[].content[]','messages[].content[].text','messages[].content[].type',
  'messages[].content[].cache_control','messages[].content[].image_url','messages[].content[].image_url.url',
  'messages[].content[].image_url.detail','messages[].tool_calls[]','messages[].tool_calls[].function.name',
  'messages[].tool_calls[].function.arguments','tools[]','tools[].function','tools[].function.name',
  'tools[].function.description','tools[].function.parameters'
]);

// Engine errors are untrusted at both hops. Never extract paths from human-readable messages.
export function engineField(value) {
  if (typeof value !== 'string' || value.length>128) return;
  if (fields.has(value)) return value;
  const path=value.replace(/\[\d{1,6}\]/g,'[]');
  if (value.includes('[]')) return;
  if (path.startsWith('messages[].') && messageFields.has(path.slice('messages[].'.length))) return value;
  if (enginePaths.has(path)) return value;
}

function extraField(obj,allowed,path) {
  const keys=Object.keys(obj);
  const index=keys.findIndex(key=>!allowed.has(key));
  if (index<0) return;
  const name=keys[index];
  // Even a JSON key can contain a pasted prompt or credential. Report its one-based position.
  if (!knownNames.has(name)) return path+'[key#'+(index+1)+']';
  return path ? path+'.'+name : name;
}

function invalidCache(cache,path) {
  if (cache===null || typeof cache!=='object' || Array.isArray(cache)) return path;
  if (cache.type!=='ephemeral') return path+'.type';
  if (cache.ttl!==undefined && !['5m','1h'].includes(cache.ttl)) return path+'.ttl';
  return extraField(cache,cacheFields,path);
}

// Only inline raster data. Buffer.from(base64) alone also accepts whitespace and invalid padding.
function validateImage(url,budget) {
  const prefix=typeof url==='string' && /^data:image\/(jpeg|png|gif|webp);base64,/.exec(url);
  if (!prefix) return 'invalid_image';
  const data=url.slice(prefix[0].length);
  if (data.length>4*Math.ceil(budget.bytes/3)) return 'images_too_large';
  if (!data.length || data.length%4 || /[^A-Za-z0-9+/=]/.test(data)) return 'invalid_image';
  const bytes=Buffer.from(data,'base64');
  if (bytes.length>budget.bytes) return 'images_too_large';
  if (bytes.toString('base64')!==data) return 'invalid_image';
  const header=bytes.toString('hex',0,12);
  const matches={
    jpeg:header.startsWith('ffd8ff'),
    png:header.startsWith('89504e470d0a1a0a'),
    gif:header.startsWith('474946383761') || header.startsWith('474946383961'),
    webp:header.startsWith('52494646') && header.endsWith('57454250')
  };
  if (bytes.length<=12 || !matches[prefix[1]]) return 'invalid_image';
  budget.bytes-=bytes.length;
}

// Check both gateway admission and the connector before it contacts the local engine.
export function chatError(body,diagnostics={}) {
  function reject(code,field) {
    diagnostics.field=field;
    return code;
  }
  if (!body || typeof body!=='object' || Array.isArray(body)) return reject('invalid_chat','$');
  if (typeof body.model!=='string' || !modelPattern.test(body.model)) return reject('invalid_chat','model');
  if (!Array.isArray(body.messages) || !body.messages.length) return reject('invalid_chat','messages');
  if (body.stream!==undefined && typeof body.stream!=='boolean') return reject('invalid_chat','stream');
  const extra=extraField(body,fields,'');
  if (extra) return reject('unsupported_parameter',extra);
  if (body.max_completion_tokens!==undefined && body.max_tokens!==undefined)
    return reject('ambiguous_tokens','max_completion_tokens');
  const cap=body.max_completion_tokens ?? body.max_tokens;
  if (cap!=null && (!Number.isSafeInteger(cap) || cap<1 || cap>4194304))
    return reject('invalid_tokens',body.max_completion_tokens!==undefined?'max_completion_tokens':'max_tokens');

  const budget={count:0,bytes:8*1024*1024};
  for (const [i,msg] of body.messages.entries()) {
    const path='messages['+i+']';
    if (!msg || typeof msg!=='object' || Array.isArray(msg)) return reject('invalid_message',path);
    if (!roles.has(msg.role)) return reject('invalid_role',path+'.role');
    const unknown=extraField(msg,messageFields,path);
    if (unknown) return reject('unsupported_parameter',unknown);
    for (const name of ['annotations','reasoning_details','refusal']) {
      if (msg[name]===undefined) continue;
      const value=msg[name];
      if (msg.role!=='assistant' || (value!==null && (name==='refusal' ? typeof value!=='string' :
          !Array.isArray(value) || value.some(v=>!v || typeof v!=='object' || Array.isArray(v)))))
        return reject('invalid_message',path+'.'+name);
      diagnostics.extended=true;
    }
    if (msg.cache_control!==undefined) {
      const bad=invalidCache(msg.cache_control,path+'.cache_control');
      if (bad) return reject('invalid_cache_control',bad);
      diagnostics.extended=true;
    }
    if (msg.content==null || typeof msg.content==='string') continue;
    if (!Array.isArray(msg.content)) return reject('invalid_content',path+'.content');
    for (const [j,part] of msg.content.entries()) {
      const at=path+'.content['+j+']';
      if (!part || typeof part!=='object' || Array.isArray(part)) return reject('invalid_content_part',at);
      if (part.type!=='text' && part.type!=='image_url') return reject('unsupported_content_part',at+'.type');
      const unexpected=extraField(part,part.type==='text'?textFields:partFields,at);
      if (unexpected) return reject('unsupported_parameter',unexpected);
      if (part.cache_control!==undefined) {
        const bad=invalidCache(part.cache_control,at+'.cache_control');
        if (bad) return reject('invalid_cache_control',bad);
        diagnostics.extended=true;
      }
      if (part.type==='text') {
        if (typeof part.text!=='string') return reject('invalid_content_part',at+'.text');
        continue;
      }
      const image=part.image_url, field=at+'.image_url';
      if (msg.role!=='user') return reject('invalid_image_role',field);
      if (!image || typeof image!=='object' || Array.isArray(image)) return reject('invalid_image',field);
      const key=extraField(image,imageFields,field);
      if (key) return reject('unsupported_parameter',key);
      if (image.detail!==undefined && !['auto','low','high'].includes(image.detail))
        return reject('invalid_image',field+'.detail');
      if (++budget.count>16) return reject('too_many_images',field);
      const issue=validateImage(image.url,budget);
      if (issue) return reject(issue,field+'.url');
      diagnostics.extended=true;
    }
  }
  return null;
}
