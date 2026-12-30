// Normalize only the numeric measurements. A slot number may be reused by the next request.
const numeric=n=>Number.isFinite(n) && n>=0 ? n : undefined;
const positive=n=>numeric(n)>0 ? n : undefined;
const mib=n=>numeric(n)!==undefined ? Math.round(n/1048576) : undefined;
const rate=(n,d,factor)=>numeric(n)!==undefined && positive(d) ? Math.round(n*factor*10/d)/10 : undefined;
const ms=n=>positive(n) ? Math.round(n*1000) : undefined;

export function machineSample(metrics) {
  const h=metrics?.hardware;
  const gpu=h?.gpus?.[0] ?? metrics?.devices?.[0] ?? metrics?.gpu;
  const sample={
    gpuPercent:numeric(gpu?.util ?? gpu?.util_pct ?? h?.gpu_util),
    temperatureC:numeric(gpu?.temp ?? gpu?.temp_c ?? h?.gpu_temp),
    powerW:numeric(gpu?.power ?? gpu?.power_w ?? h?.gpu_power),
    vramMiB:mib(gpu?.mem_used ?? gpu?.vram_used_bytes ?? h?.gpu_mem_used),
    vramTotalMiB:mib(gpu?.mem_total ?? gpu?.vram_total_bytes ?? h?.gpu_mem_total),
    ramMiB:mib(h?.ram_used ?? metrics?.ram?.used ?? metrics?.system?.ram_used_bytes),
    ramTotalMiB:mib(h?.ram_total ?? metrics?.ram?.total ?? metrics?.system?.ram_total_bytes)
  };
  if (Object.values(sample).some(Number.isFinite)) return sample;
}

export function slotSample(slots,model,singleModel=false) {
  if (!Array.isArray(slots)) return;
  const active=slots.filter(s=>s?.is_processing===true);
  if (active.length!==1 || slots.some(s=>typeof s?.is_processing!=='boolean')) return;
  const s=active[0];
  if (s.model!==model && (s.model!=null || !singleModel)) return;
  const next=Array.isArray(s.next_token) ? s.next_token[0] : s.next_token;
  const llama=next?.n_decoded!==undefined;
  const cached=numeric(s.n_prompt_tokens_cache);
  const processed=numeric(s.n_prompt_tokens_processed);
  return {
    decodeTps:positive(s.tok_s),generated:numeric(s.generated ?? next?.n_decoded),
    contextUsed:numeric(s.ctx_used ?? s.n_prompt_tokens),contextLimit:positive(s.n_ctx),
    ttftMs:ms(s.ttft_s),prefillTps:rate(s.prefill_done,s.prompt_ms,1000),
    cachePercent:llama ? rate(cached,cached+processed,100) : rate(s.reused,s.prompt_tokens,100),
    draftPercent:rate(s.drafts_accepted,s.drafts_offered,100)
  };
}

export function strataSample(data,model) {
  const modern=data?.work!=null;
  const work=modern ? data.work : data?.live;
  const id=modern ? data.model?.id : data?.engine?.model;
  if (!work || id!==model || data.model?.loaded===false) return;
  const running=modern ? work.active : work.running;
  if ((running!=null && running!==1) || work.queued>0 || work.waiting>0 || work.requests_omitted>0) return;
  if (Array.isArray(work.requests) && work.requests.length>1) return;
  if (Array.isArray(work.slots) && work.slots.filter(row=>row?.state!=='idle').length>1) return;
  const active=row=>['generating','reading','decoding','prefill','decode','running'].includes(row?.state);
  const slots=Array.isArray(work.slots) ? work.slots.filter(active) : [];
  const requests=Array.isArray(work.requests) ? work.requests.filter(active) : [];
  if (slots.length>1 || requests.length>1 || work.occupied_slots>1) return;
  const slot=slots[0], request=requests[0];
  if (slot?.request_id!=null && request?.id!=null && slot.request_id!==request.id) return;
  const row=slot ?? request ?? (active(work) ? work : null);
  if (!row) return;
  const generated=numeric(row.generated ?? request?.generated);
  const input=numeric(row.prompt_tokens ?? request?.prompt_tokens);
  const processing=['reading','prefill'].includes(row.state);
  const used=processing ? numeric(row.prompt_read) : numeric(input+generated);
  return {generated,contextUsed:used,contextLimit:positive(data.model?.context ?? data.engine?.max_context),
    decodeTps:processing ? undefined : positive(row.tok_s ?? data.rates?.answer_tok_s),
    ttftMs:ms(request?.first_engine_token_s),
    prefillTps:positive(data.rates?.prefill_tok_s ?? work.prefill_tok_s_mean),
    cachePercent:rate(work.reused,input,100)};
}

export function seppiaSample(stats,model) {
  // last_request belongs to a completed job. Only KV occupancy describes the current one.
  if (stats?.model!==model || ![true,1].includes(stats.queue?.running) || stats.queue.waiting>0) return;
  if (numeric(stats.kv?.used_tokens)===undefined) return;
  return {contextUsed:stats.kv.used_tokens,contextLimit:positive(stats.kv.max_tokens)};
}
