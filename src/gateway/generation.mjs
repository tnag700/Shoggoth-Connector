// Observe a copy of the response. Forwarding, backpressure and error handling stay in server.mjs.
const maxJson = 1024 * 1024;
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 16_777_216 ? n : undefined;
const duration = n => Number.isFinite(n) && n > 0 && n <= 3_600_000 ? n : undefined;

export function observeGeneration(job, clock=Date.now) {
  const decoder = new TextDecoder();
  let pending='', invalid=false, completed=false, hasChoice=false, firstMs;
  let output, prompt, cached, draft, accepted, decoded, decodeMs, processed, prefillMs;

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
    const delta=choice?.delta;
    if (job.stream && firstMs===undefined &&
        (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls?.length)) {
      firstMs=Math.max(0,clock()-job.sentAt);
    }
    if (choice?.finish_reason==='error') invalid=true;
    if (choice?.finish_reason || (!job.stream && choice?.message)) completed=true;

    // Basalt can send timing and usage in separate frames. Repeated counters are cumulative.
    const usage=value.usage, t=value.timings;
    output=count(usage?.completion_tokens) ?? output;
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
      firstMs, waitMs:job.waitMs
    };
  }
  return {push,finish};
}
