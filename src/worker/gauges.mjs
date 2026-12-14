import {setTimeout as delay} from 'node:timers/promises';

// Engine probes run outside the job and heartbeat paths, with no redirects or response logging.
async function probe(local,path,signal) {
  const requestSignal=AbortSignal.any([signal,AbortSignal.timeout(1200)]);
  const response=await fetch(local.origin+path,{headers:local.headers,redirect:'error',signal:requestSignal});
  if (!response.ok) return response.body?.cancel();
  const parts=[];
  let size=0;
  for await (const chunk of response.body) {
    size+=chunk.length;
    if (size>2*1024*1024) return;
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

const numeric=n=>Number.isFinite(n) && n>=0 ? n : undefined;
const rate=(n,d,factor)=>numeric(n)!==undefined && numeric(d)>0 ? Math.round(n*factor*10/d)/10 : undefined;
const mib=n=>numeric(n)!==undefined ? Math.round(n/1048576) : undefined;

export function machineSample(metrics) {
  const h=metrics?.hardware;
  if (!h) return;
  const gpu=h.gpus?.[0];
  return {gpuPercent:numeric(gpu?.util),temperatureC:numeric(gpu?.temp),powerW:numeric(gpu?.power),
    vramMiB:mib(gpu?.mem_used),vramTotalMiB:mib(gpu?.mem_total),ramMiB:mib(h.ram_used),ramTotalMiB:mib(h.ram_total)};
}

export function slotSample(slots,model) {
  // A slot number is not a request ID. Don't report a parallel generation or a different model.
  if (!Array.isArray(slots) || slots.length!==1) return;
  const s=slots[0];
  if (s?.is_processing!==true || s.model!==model) return;
  return {decodeTps:s.tok_s>0 ? numeric(s.tok_s) : undefined,generated:numeric(s.generated),
    contextUsed:numeric(s.ctx_used),contextLimit:numeric(s.n_ctx),
    ttftMs:numeric(s.ttft_s)>0 ? Math.round(s.ttft_s*1000) : undefined,
    prefillTps:rate(s.prefill_done,s.prompt_ms,1000),cachePercent:rate(s.reused,s.prompt_tokens,100),
    draftPercent:rate(s.drafts_accepted,s.drafts_offered,100)};
}

export function gauges(local,signal) {
  let slotAt=0,hardwareAt=0,slot,machine;
  return function poll(job,shareHardware) {
    const now=Date.now();
    const enabled=shareHardware && local.engine==='Basalt';
    if (!enabled) { machine=undefined; hardwareAt=0; }
    const hardware=enabled ? machine?.value : null;
    if (machine) machine.value=undefined;
    if (enabled && now>=hardwareAt) {
      hardwareAt=now+15_000;
      const sample={};
      machine=sample;
      probe(local,'/metrics',signal).then(metrics=>{ sample.value=machineSample(metrics); }).catch(()=>{});
    }
    const live=job && slot?.id===job.id ? slot.value : undefined;
    if (slot) slot.value=undefined;
    if (job && local.protocol==='openai' && (slot?.id!==job.id || now>=slotAt)) {
      slotAt=now+2000;
      const sample={id:job.id};
      slot=sample;
      // A new heartbeat races the engine's POST. Let the server open its slot first.
      delay(250,undefined,{signal:job.signal})
        .then(()=>probe(local,'/slots',job.signal))
        .then(slots=>{ sample.value=slotSample(slots,job.model); })
        .catch(()=>{});
    }
    return {live,hardware};
  };
}
