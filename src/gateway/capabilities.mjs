// Only explicit declarations. Absence means unknown, even for a familiar model name.
const flags = ['vision','tools','parallelToolCalls','reasoning','structuredOutputs'];
const efforts = ['none','minimal','low','medium','high','xhigh','max'];
const inputs = ['text','image','audio','video','pdf'];

function flag(...values) {
  const states = values.map(v => typeof v==='boolean' ? v : v?.supported);
  if (states.includes(false)) return false;
  if (states.includes(true)) return true;
}

function read(source) {
  const caps=source?.capabilities;
  const named=name=>Array.isArray(caps) && caps.includes(name) ? true : undefined;
  const template=source?.chat_template_caps;
  const list=source?.architecture?.input_modalities ?? source?.input_modalities;
  const modalities=Array.isArray(list) ? inputs.filter(value=>list.includes(value)) : [];
  const levels=source?.reasoning?.supported_efforts;
  const reasoningEfforts=Array.isArray(levels) ? efforts.filter(value=>levels.includes(value)) : [];
  const maximum=source?.max_output_tokens;
  return {
    vision:flag(source?.supports_vision,source?.vision,source?.modalities?.vision,caps?.vision,caps?.image_input,
      source?.image_input,named('vision'),modalities.length ? modalities.includes('image') : undefined),
    tools:flag(source?.supports_tools,source?.supports_tool_calls,source?.tools,template?.supports_tool_calls,
      caps?.tools,caps?.tool_use,named('tools')),
    parallelToolCalls:flag(source?.parallel_tool_calls,source?.supports_parallel_tool_calls,template?.supports_parallel_tool_calls,
      caps?.parallel_tool_calls),
    reasoning:flag(source?.reasoning,source?.supports_thinking,source?.supports_reasoning,source?.thinking,
      caps?.reasoning,caps?.thinking,named('thinking'),named('reasoning'),reasoningEfforts.length ? true : undefined,
      template?.supports_reasoning_effort===true ? true : undefined),
    structuredOutputs:flag(source?.structured_outputs,source?.supports_structured_outputs,caps?.structured_outputs,
      named('structured_outputs')),
    reasoningEfforts, modalities,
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
    const match=server?.model_alias===id || (!server?.model_alias && single && (!entries.length || rows.length===1));
    const defaults=read(match ? server : undefined);
    const result={};
    for (const key of flags) {
      const value=flag(model[key],defaults[key]);
      if (value!==undefined) result[key]=value;
    }
    // The deployed adapters can send text and inline images only. Keep other declarations diagnostic.
    if (!chatParts) result.vision=false;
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
