// Observe a copy of the response. Forwarding, backpressure and error handling stay in server.mjs.
const maxJson = 1024 * 1024;
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 16_777_216 ? n : undefined;
const duration = n => Number.isFinite(n) && n > 0 && n <= 3_600_000 ? n : undefined;

// The request body is released at dispatch. Only keep names for matching returned calls,
// never prompts, image data, tool definitions or a history of calls.
export function requestedFeatures(request) {
  const image=request.messages?.some(m=>Array.isArray(m.content) && m.content.some(p=>p?.type==='image_url'));
  const names=new Set();
  if (Array.isArray(request.tools)) {
    for (const tool of request.tools.slice(0,256)) {
      const name=tool?.function?.name;
      if (tool?.type==='function' && typeof name==='string' && name.length>0 && name.length<=128) names.add(name);
    }
  }
  return {image,names};
}

// Track only the first call, including fragmented SSE arguments. A rejected or truncated
// call is not a successful example. The buffer belongs to this response only.
function toolEvidence(names) {
  let name='', args='', invalid=false, finished=false;
  function read(choice) {
    if (!names?.size || invalid || !choice) return;
    const calls=(choice.delta ?? choice.message)?.tool_calls;
    if (calls!==undefined && calls!==null && !Array.isArray(calls)) { invalid=true; return; }
    for (const call of calls ?? []) {
      if (call?.index!=null && call.index!==0) {
        if (Number.isSafeInteger(call.index) && call.index>0) continue;
        invalid=true;
        return;
      }
      const fn=call?.function;
      if (finished || (call?.type!=null && call.type!=='function') || !fn ||
          (fn.name!=null && typeof fn.name!=='string') ||
          (fn.arguments!=null && typeof fn.arguments!=='string')) { invalid=true; return; }
      name+=fn.name ?? '';
      args+=fn.arguments ?? '';
      if (name.length>128 || args.length>65536) { invalid=true; args=''; return; }
      if (call.index==null) break;
    }
    if (choice.finish_reason==='tool_calls') finished=true;
    else if (choice.finish_reason) invalid=true;
  }
  function valid() {
    if (!finished || invalid || !names.has(name)) return false;
    try {
      const value=JSON.parse(args);
      return value!==null && typeof value==='object' && !Array.isArray(value);
    } catch { return false; }
  }
  return {read,valid};
}

export function observeGeneration(job, clock=Date.now) {
  const decoder = new TextDecoder();
  let pending='', invalid=false, completed=false, hasChoice=false, firstMs;
  let output, prompt, cached, draft, accepted, decoded, decodeMs, processed, prefillMs;

  const calls=toolEvidence(job.features?.names);
  let imageTokens=false, successfulEnd=false, baseline, speed;

  // A token counter is cumulative. SSE frames can contain partial or multiple tokens.
  function progress(tokens) {
    if (!job.stream || tokens===undefined) return;
    const now=clock();
    if (!baseline || tokens<baseline.tokens) {
      baseline={tokens,now};
      speed=undefined;
    } else if (now-baseline.now>=500) {
      speed=Math.round((tokens-baseline.tokens)*10000/(now-baseline.now))/10;
      if (speed>1_000_000) speed=undefined;
      baseline={tokens,now};
    }
    const value={generated:tokens};
    if (firstMs!==undefined) value.ttftMs=firstMs;
    if (speed!==undefined) value.decodeTps=speed;
    job.streamLive={value,until:now+5000};
  }

  function frame(text) {
    if (job.stream) {
      if (!text.startsWith('data:')) return;
      text=text.slice(5).trim();
      if (text==='[DONE]') { completed=true; return; }
      if (!text) return;
    }
    const value=JSON.parse(text);
    if (!value || value.error || value.type==='error') { invalid=true; return; }
    const choice=value.choices?.[0];
    if (choice) hasChoice=true;
    if (choice?.index!=null && choice.index!==0) { invalid=true; return; }
    if (choice?.finish_reason && successfulEnd) { invalid=true; return; }
    calls.read(choice);
    if (['stop','tool_calls'].includes(choice?.finish_reason)) successfulEnd=true;
    const delta=choice?.delta;
    if (job.stream && firstMs===undefined &&
        (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls?.length)) {
      firstMs=Math.max(0,clock()-job.sentAt);
    }
    if (choice?.finish_reason==='error') invalid=true;
    if (choice?.finish_reason || (!job.stream && choice?.message)) completed=true;

    // Basalt can send timing and usage in separate frames. Repeated counters are cumulative.
    const usage=value.usage, t=value.timings;
    const tokens=count(usage?.completion_tokens) ?? count(value.x_completion_tokens);
    progress(tokens);
    output=tokens ?? output;
    if (job.features?.image && (count(usage?.prompt_tokens_details?.image_tokens) ||
        count(usage?.input_tokens_details?.image_tokens))) imageTokens=true;
    prompt=count(usage?.prompt_tokens) ?? prompt;
    cached=count(usage?.prompt_tokens_details?.cached_tokens) ?? count(t?.cache_n) ?? cached;
    if (!t) return;
    if (count(t.predicted_n) && duration(t.predicted_ms)) {
      decoded=t.predicted_n;
      decodeMs=t.predicted_ms;
    }
    if (count(t.prompt_n) && duration(t.prompt_ms)) {
      processed=t.prompt_n;
      prefillMs=t.prompt_ms;
    }
    if (count(t.draft_n) && count(t.draft_n_accepted)<=t.draft_n) {
      draft=t.draft_n;
      accepted=t.draft_n_accepted;
    }
  }

  function push(chunk) {
    if (invalid) return;
    try {
      pending+=decoder.decode(chunk,{stream:true});
      if (job.stream) {
        const lines=pending.split('\n');
        pending=lines.pop();
        for (const line of lines) {
          if (invalid || line.length>maxJson) { invalid=true; break; }
          frame(line);
        }
      }
      if (pending.length>maxJson) invalid=true;
    } catch { invalid=true; }
    if (invalid) pending='';
  }

  function finish() {
    if (invalid) return;
    try {
      const tail=(pending+decoder.decode()).trim();
      if (tail) frame(tail);
    } catch { return; }
    if (!hasChoice || !completed || invalid) return;
    if (cached!==undefined && prompt===undefined && processed) prompt=processed+cached;
    if (!(prompt>0 && cached<=prompt)) cached=undefined;
    return {
      output:output ?? decoded, decoded, decodeMs, processed, prefillMs, draft, accepted,
      cached, cacheBase:cached===undefined ? undefined : prompt,
      firstMs, waitMs:job.waitMs,
      ...(imageTokens && successfulEnd ? {vision:true} : {}),
      ...(calls.valid() ? {tools:true} : {})
    };
  }
  return {push,finish};
}
