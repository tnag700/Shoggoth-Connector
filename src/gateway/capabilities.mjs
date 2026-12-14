// Only explicit declarations or successful responses. Absence means unknown, even for a familiar model name.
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

// A pool route may move between workers. A single positive report is not a pool guarantee.
export function commonCapabilities(rows) {
  const result={};
  if (!rows.length) return result;
  for (const key of flags) {
    if (rows.some(row=>row[key]===false)) result[key]=false;
    else if (rows.every(row=>row[key]===true)) result[key]=true;
  }
  const levels=efforts.filter(level=>rows.every(row=>row.reasoningEfforts?.includes(level)));
  if (levels.length) result.reasoningEfforts=levels;
  const limits=rows.map(row=>row.maxOutputTokens).filter(Number.isInteger);
  if (limits.length) result.maxOutputTokens=Math.min(...limits);
  return result;
}

// Inferences live only for this connection and model revision. Keep object identity across
// heartbeats so an in-flight reply cannot teach a newly loaded model after a swap.
export function refreshCapabilities(worker,info) {
  const entries=Array.isArray(worker.details?.models) ? worker.details.models : [];
  const reports=detectCapabilities(info,worker.details,worker.chatParts);
  const sessions=new Map();
  for (const [id,flags] of reports) {
    const row=entries.find(m=>m?.id===id);
    const context=info.models?.find(m=>m.id===id)?.context ?? info.context;
    const key=JSON.stringify([info.protocol,info.engine,context,worker.chatParts,row?.digest,row?.revision,
      worker.details?.server?.model_alias,flags.vision,flags.tools]);
    const old=worker.sessions?.get(id);
    const session=old?.key===key ? old : {key,observed:{}};
    sessions.set(id,session);
    Object.assign(flags,session.observed);
  }
  worker.sessions=sessions;
  worker.capabilities=reports;
}

export function rememberCapabilities(worker,job,sample) {
  const session=worker.sessions.get(job.model);
  if (!session || session!==job.session || !sample) return;
  const flags=worker.capabilities.get(job.model);
  for (const name of ['vision','tools']) {
    if (sample[name]===true && flags[name]===undefined) {
      session.observed[name]=true;
      flags[name]=true;
    }
  }
}
