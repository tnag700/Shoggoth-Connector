import {setTimeout as delay} from 'node:timers/promises';

// Engine probes run outside the job and heartbeat paths, with no redirects or response logging.
import {machineSample,seppiaSample,slotSample,strataSample} from './engine-stats.mjs';
export {machineSample,slotSample};

export async function probe(local,path,signal,format) {
  try { return await readProbe(local,path,signal,format); }
  catch { return undefined; } // Optional diagnostics must never cancel the generation.
}

async function readProbe(local,path,signal,format) {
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
  const text=Buffer.concat(parts).toString('utf8');
  if (format==='text') return response.headers.get('content-type')?.includes('text/plain') ? text : undefined;
  return JSON.parse(text);
}

async function engineSample(local,job,signal) {
  const engine=local.displayEngine ?? local.engine;
  const model=job?.model;
  if (engine==='Seppia') {
    const stats=await probe(local,'/v1/stats',signal);
    return {metrics:stats,live:job && seppiaSample(stats,model)};
  }
  if (engine==='Strata' || engine==='PolyStrata') {
    let stats=await probe(local,'/v1/telemetry',signal);
    if (!stats?.work) stats=await probe(local,'/metrics',signal);
    if (stats?.work || stats?.live) return {metrics:stats,live:job && strataSample(stats,model)};
  }
  if (!job) return {metrics:await probe(local,'/metrics',signal)};
  const slots=await probe(local,'/slots',signal);
  const single=local.details?.server?.model_count===1 && local.model===model;
  const live=slotSample(slots,model,single);
  // llama.cpp reports cumulative tokens. Never compute a rate across jobs or slot reuse.
  if (live && live.generated!==undefined && !live.decodeTps) {
    const current=slots.find(s=>s?.is_processing===true);
    const previous=job.counter, now=performance.now();
    if (previous && current.id_task!=null && previous.task===current.id_task && previous.slot===current.id &&
        live.generated>previous.tokens && now-previous.at>=250) {
      live.decodeTps=Math.round(10000*(live.generated-previous.tokens)/(now-previous.at))/10;
    }
    job.counter={tokens:live.generated,at:now,task:current.id_task,slot:current.id};
  } else job.counter=undefined;
  return {live};
}

export function gauges(local,signal) {
  let slotAt=0,hardwareAt=0,slot,machine;
  return function poll(job,shareHardware) {
    const now=Date.now();
    const engine=local.displayEngine ?? local.engine;
    const enabled=shareHardware && ['Basalt','Seppia','Strata','PolyStrata'].includes(engine);
    if (!enabled) { machine=undefined; hardwareAt=0; }
    const hardware=enabled ? machine?.value : null;
    if (machine) machine.value=undefined;
    const live=job && slot?.id===job.id ? slot.value : undefined;
    if (slot) slot.value=undefined;
    const readSlot=job && local.protocol==='openai' && (slot?.id!==job.id || (!slot.pending && now>=slotAt));
    const readMachine=enabled && now>=hardwareAt;
    if (readMachine) {
      hardwareAt=now+15_000;
      const sample={};
      machine=sample;
      if (!readSlot || engine==='Basalt') {
        engineSample(local,null,signal).then(({metrics})=>{sample.value=machineSample(metrics);}).catch(()=>{});
      }
    }
    if (readSlot) {
      slotAt=now+2000;
      const sample={id:job.id,pending:true}, sensors=readMachine && engine!=='Basalt' ? machine : null;
      slot=sample;
      // The first heartbeat can arrive before the engine has opened its slot.
      delay(250,undefined,{signal:job.signal})
        .then(()=>engineSample(local,job,job.signal))
        .then(result=>{
          sample.value=result.live;
          if (sensors) sensors.value=machineSample(result.metrics);
        }).catch(()=>{}).finally(()=>{sample.pending=false;});
    }
    return {live,hardware};
  };
}
