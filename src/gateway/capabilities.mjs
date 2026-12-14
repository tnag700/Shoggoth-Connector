const flags = ['vision','tools','parallelToolCalls','reasoning','structuredOutputs'];
const efforts = ['none','minimal','low','medium','high','xhigh','max'];
const inputs = ['text','image','audio','video','pdf'];

function flag(...values) {
  const states = values.flatMap(v => typeof v==='boolean' ? [v] : [v?.supported,v?.enabled]);
  if (states.includes(false)) return false;
  if (states.includes(true)) return true;
}

function imageInput(list) {
  if (!Array.isArray(list)) return;
  if (list.includes('image') || list.includes('image_url')) return true;
  if (list.length && list.every(item=>inputs.includes(item))) return false;
}

function read(source) {
  const caps=source?.capabilities;
  const named=name=>Array.isArray(caps) && caps.includes(name) ? true : undefined;
  const template=source?.chat_template_caps;
  const parameters=source?.supported_parameters;
  const advertisedTools=Array.isArray(parameters) && parameters.includes('tools') ? true : undefined;
  const levels=source?.reasoning?.supported_efforts;
  const reasoningEfforts=Array.isArray(levels) ? efforts.filter(value=>levels.includes(value)) : [];
  const maximum=source?.max_output_tokens;
  return {
    vision:flag(source?.supports_vision,source?.has_vision,source?.supports_images,source?.supports_image_input,
      source?.vision,source?.modalities?.vision,source?.modalities?.image,caps?.vision,caps?.image_input,
      source?.image_input,named('vision'),named('image_input'),imageInput(source?.architecture?.input_modalities),
      imageInput(source?.input_modalities),imageInput(source?.modalities?.input)),
    tools:flag(source?.supports_tools,source?.has_tools,source?.supports_tool_calls,source?.supports_tool_use,
      source?.supports_function_calling,source?.tools,source?.tool_calls,source?.tool_use,source?.function_calling,
      template?.supports_tools,template?.supports_tool_calls,caps?.tools,caps?.tool_use,caps?.tool_calls,
      caps?.tool_call,caps?.function_calling,named('tools'),named('tool_use'),named('tool_calls'),
      named('function_calling'),advertisedTools),
    parallelToolCalls:flag(source?.parallel_tool_calls,source?.supports_parallel_tool_calls,template?.supports_parallel_tool_calls,
      caps?.parallel_tool_calls),
    reasoning:flag(source?.reasoning,source?.supports_thinking,source?.supports_reasoning,source?.thinking,
      caps?.reasoning,caps?.thinking,named('thinking'),named('reasoning'),reasoningEfforts.length ? true : undefined,
      template?.supports_reasoning_effort===true ? true : undefined),
    structuredOutputs:flag(source?.structured_outputs,source?.supports_structured_outputs,caps?.structured_outputs,
      named('structured_outputs')),
    reasoningEfforts,
    maxOutputTokens:Number.isSafeInteger(maximum) && maximum>0 && maximum<=4194304 ? maximum : undefined
  };
}

// A server can list several models but /props often describes just the currently loaded one.
export function detectCapabilities(info,details,chatParts) {
  const entries=Array.isArray(details?.models) ? details.models : [];
  const models=info.models ?? [{id:info.model}];
  const server=details?.server;
  const single=models.length===1 && entries.length<=1 && (server?.model_count ?? 1)===1;
  return new Map(models.map(({id})=>{
    const rows=entries.filter(item=>item?.id===id);
    const model=read(rows.length===1 ? rows[0] : undefined);
    const alias=server?.model_alias || (typeof server?.model==='string' ? server.model : undefined);
    const match=alias ? alias===id : single && (!entries.length || rows.length===1);
    const defaults=read(match ? server : undefined);
    const result={};
    for (const key of flags) {
      const value=flag(model[key],defaults[key]);
      if (value!==undefined) result[key]=value;
    }
    // The deployed adapters can send text and inline images only. Keep other declarations diagnostic.
    if (!chatParts) result.vision=false;
    if (result.tools===undefined && result.parallelToolCalls) result.tools=true;
    if (result.tools===false) result.parallelToolCalls=false;
    if (info.protocol==='anthropic') result.structuredOutputs=false;
    const levels=model.reasoningEfforts.length ? model.reasoningEfforts : defaults.reasoningEfforts;
    if (result.reasoning && info.protocol==='openai' && levels.length) result.reasoningEfforts=levels;
    const limits=[model.maxOutputTokens,defaults.maxOutputTokens].filter(Number.isInteger);
    if (limits.length) result.maxOutputTokens=Math.min(...limits);
    return [id,result];
  }));
}

// An API dialect or an owner's description alone says nothing about a particular model.
// Match complete chat model IDs and common quantization suffixes only. Qwen4 can run
// without the projector, so never infer vision just from its name.
const chatEngines=new Set(['OpenAI','Anthropic','Ollama','Basalt','Seppia','Strata','PolyStrata',
  'llama.cpp','vLLM','SGLang','LM Studio']);
function infer(engine,id) {
  if (!chatEngines.has(engine)) return {};
  const name=id.toLowerCase().split('/').at(-1).replace(/\.gguf$/,'')
    .replace(/[-:](?:nvfp4|fp[48]|bf16|f16|(?:gsq-rco-)?i?q[2-8](?:_[a-z0-9]+)*)$/,'');
  if (engine==='OpenAI' && /^gpt-4o(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?$/.test(name))
    return {vision:true,tools:true};
  if (['Anthropic','OpenAI'].includes(engine) && /^claude-(?:sonnet|haiku|opus)-4(?:-[0-9])?(?:-\d{8})?$/.test(name))
    return {vision:true,tools:true};
  if (/^qwen4(?:-35b-a3b|:35b)$/.test(name)) return {tools:true};
  if (/^qwen(?:2\.5|3)-vl-\d+(?:\.\d+)?b(?:-a\d+b)?-instruct$/.test(name)) return {vision:true,tools:true};
  if (/^qwen(?:2\.5|3)(?:-coder)?-\d+(?:\.\d+)?b(?:-a\d+b)?-instruct$/.test(name)) return {tools:true};
  if (/^qwen3:\d+(?:\.\d+)?b$/.test(name)) return {tools:true};
  return {};
}

const confidenceOrder=['inferred','declared','confirmed'];
function mark(report,name,level) {
  report[name]=true;
  report.confidence ??= {};
  report.confidence[name]=level;
}

// A pool route may move between workers. A single positive report is not a pool guarantee.
export function commonCapabilities(rows) {
  const result={};
  if (!rows.length) return result;
  for (const key of flags) {
    if (rows.some(row=>row[key]===false)) result[key]=false;
    else if (rows.every(row=>row[key]===true)) {
      result[key]=true;
      const weakest=Math.min(...rows.map(row=>confidenceOrder.indexOf(row.confidence?.[key])));
      if (weakest>=0) mark(result,key,confidenceOrder[weakest]);
    }
  }
  const levels=efforts.filter(level=>rows.every(row=>row.reasoningEfforts?.includes(level)));
  if (levels.length) result.reasoningEfforts=levels;
  const limits=rows.map(row=>row.maxOutputTokens).filter(Number.isInteger);
  if (limits.length) result.maxOutputTokens=Math.min(...limits);
  return result;
}

// Bind observations to one published model and its current engine revision. Keep object
// identity across heartbeats so a delayed result cannot validate a replacement model.
export function refreshCapabilities(worker,info) {
  const entries=Array.isArray(worker.details?.models) ? worker.details.models : [];
  const reports=detectCapabilities(info,worker.details,worker.chatParts);
  const sessions=new Map();
  for (const [id,report] of reports) {
    const row=entries.find(m=>m?.id===id);
    const context=info.models?.find(m=>m.id===id)?.context ?? info.context;
    const server=worker.details?.server;
    const key=JSON.stringify([info.protocol,info.engine,context,worker.chatParts,row?.digest,row?.revision,
      server?.model_alias,server?.version,server?.build_info]);
    const old=worker.sessions?.get(id);
    const blocked=flags.filter(name=>report[name]===false).join(',');
    let session=old?.key===key ? old : {key,blocked,confirmed:new Set()};
    if (session.blocked!==blocked) {
      // Reject in-flight evidence from before the restriction, but keep unrelated observations.
      const confirmed=new Set([...session.confirmed].filter(name=>report[name]!==false));
      session={key,blocked,confirmed};
    }
    sessions.set(id,session);
    const guesses=infer(info.engine,id);
    for (const name of flags) {
      if (report[name]===false) continue;
      if (session.confirmed.has(name)) mark(report,name,'confirmed');
      else if (report[name]===true) mark(report,name,'declared');
      else if (guesses[name]) mark(report,name,'inferred');
    }
  }
  worker.sessions=sessions;
  worker.capabilities=reports;
}

export function rememberCapabilities(worker,job,sample) {
  const session=worker.sessions.get(job.model);
  if (!session || session!==job.session || !sample) return;
  const report=worker.capabilities.get(job.model);
  for (const name of ['vision','tools','parallelToolCalls','reasoning']) {
    if (sample[name]!==true || report[name]===false) continue;
    session.confirmed.add(name);
    mark(report,name,'confirmed');
  }
}
