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

// Two complete calls in one assistant turn can confirm parallel calls. Keep bounded
// fragments for just the first two indices and discard them with this response.
function toolEvidence(names) {
  const calls=[];
  let invalid=false,finished=false;
  function read(choice) {
    if (!names?.size || invalid || !choice) return;
    const items=(choice.delta ?? choice.message)?.tool_calls ?? [];
    if (!Array.isArray(items)) { invalid=true; return; }
    for (const [position,item] of items.entries()) {
      const index=item?.index ?? position;
      if (!Number.isSafeInteger(index) || index<0) { invalid=true; return; }
      if (index>1) continue;
      const fn=item?.function;
      if (finished || (item?.type!=null && item.type!=='function') || !fn ||
          (fn.name!=null && typeof fn.name!=='string') ||
          (fn.arguments!=null && typeof fn.arguments!=='string')) { invalid=true; return; }
      const call=calls[index] ??= {name:'',args:''};
      if (item.id!=null) {
        if (typeof item.id!=='string' || item.id.length>256 || (call.id && call.id!==item.id)) {
          invalid=true;
          return;
        }
        call.id=item.id;
      }
      call.name+=fn.name ?? '';
      call.args+=fn.arguments ?? '';
      if (call.name.length>128 || call.args.length>65536) { invalid=true; calls.length=0; return; }
    }
    if (choice.finish_reason==='tool_calls') finished=true;
    else if (choice.finish_reason) invalid=true;
  }
  function valid(call) {
    if (!call || !names.has(call.name)) return false;
    try {
      const value=JSON.parse(call.args);
      return value!==null && typeof value==='object' && !Array.isArray(value);
    } catch { return false; }
  }
  function evidence() {
    if (!finished || invalid || !valid(calls[0])) return {};
    if (valid(calls[1]) && calls[0].id && calls[1].id && calls[0].id!==calls[1].id)
      return {tools:true,parallelToolCalls:true};
    return {tools:true};
  }
  return {read,evidence};
}

export function observeGeneration(job, clock=Date.now) {
  const decoder = new TextDecoder();
  let pending='', invalid=false, completed=false, hasChoice=false, firstMs;
  let output, prompt, cached, draft, accepted, decoded, decodeMs, processed, prefillMs;

  const calls=toolEvidence(job.features?.names);
  let imageTokens=false, reasoning=false, successfulEnd=false, baseline, speed;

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
    const message=delta ?? choice?.message;
    const thought=message?.reasoning_content ?? message?.reasoning;
    if (typeof thought==='string' && thought.trim()) reasoning=true;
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
      ...(reasoning && successfulEnd ? {reasoning:true} : {}),
      ...calls.evidence()
    };
  }
  return {push,finish};
}
