import {probe} from './gauges.mjs';

export const validTotal=n=>Number.isSafeInteger(n) && n>=1 && n<=64;
const count=n=>Number.isSafeInteger(n) && n>=0;
const closed=total=>({total:validTotal(total) ? total : 1,free:0});

// Prometheus help and type lines do not establish that a gauge is available.
export function processingGauges(text) {
  if (typeof text!=='string') return;
  const gauge=name=>{
    const match=new RegExp('^llamacpp:requests_'+name+'[ \\t]+(\\d+)(?:\\.0+)?\\r?$','m').exec(text);
    return match ? Number(match[1]) : undefined;
  };
  const running=gauge('processing'), waiting=gauge('deferred');
  if (count(running) && count(waiting)) return {running,waiting};
}

// llama.cpp can disable /slots but still publish both counters via --metrics.
// A partial or contradictory slot list is not a disabled endpoint.
export function rowCapacity(total,rows,gauges,required=false) {
  if (!validTotal(total) || (required && !gauges)) return closed(total);
  if (gauges && (!count(gauges.running) || gauges.waiting!==0)) return closed(total);
  if (rows===undefined && gauges) rows=[];
  else if (!Array.isArray(rows) || rows.length!==total ||
      !rows.every(row=>count(row?.id) && typeof row.is_processing==='boolean') ||
      new Set(rows.map(row=>row.id)).size!==total) return closed(total);
  const busy=rows.filter(row=>row.is_processing);
  const occupied=Math.max(busy.length,gauges?.running??0);
  const starts=busy.map(row=>row.id+'@'+(row.started??row.id_task??''));
  return {total,free:Math.max(0,total-occupied),occupied,starts};
}

export function basaltCapacity(total,rows,status,model) {
  const c=status?.concurrency;
  if (status?.service!=='basalt' || status.model!==model || status.loaded!==true ||
      status.loading!==false || c?.serving!==total || c.queued!==0 || c.preempted!==0 ||
      !count(c.running) || !count(status.activity?.in_flight??0) || !Array.isArray(rows)) return closed(total);
  return rowCapacity(total,rows,{running:Math.max(c.running,status.activity?.in_flight??0),waiting:0});
}

// /v1/stats describes one model. Never lend its capacity to another model.
export function seppiaCapacity(stats,model,previousTotal) {
  if (!model || stats?.model!==model) return closed(previousTotal);
  const q=stats.queue;
  const legacy=typeof q?.running==='boolean';
  const total=legacy ? 1 : stats.batch?.max;
  const running=legacy ? Number(q.running) : q?.running;
  const batch=stats.batch?.current??0;
  if (!validTotal(total) || !count(running) || !count(batch) || q.waiting!==0)
    return closed(previousTotal??total);
  const occupied=Math.max(running,batch);
  return {total,free:Math.max(0,total-occupied),occupied,starts:[]};
}

export const isStrata=engine=>engine==='Strata' || engine==='PolyStrata';

// The modern and legacy Strata endpoints expose current work separately from
// completed requests. The requested batch size is not a serving capacity.
export function strataWork(data,model) {
  const work=data?.work ?? data?.live;
  const status=data?.service==='strata';
  const id=data?.model?.id ?? data?.engine?.model ?? (status ? data.model : undefined);
  const loaded=data?.model?.loaded ?? data?.loaded;
  if (data?.instance?.state==='draining' || loaded===false) return closed(1);
  if (!work && !status) return;
  const slots=Array.isArray(work?.slots) ? work.slots : [];
  const reported=work?.slots_effective ?? work?.parallel ?? data.concurrency?.serving;
  // Aliases and model routers can report another model's statistics. Use
  // busy signals conservatively, but never borrow its parallel capacity.
  const total=id===model && validTotal(reported) ? reported : 1;
  if ([work?.queued,work?.waiting,work?.admitting,work?.requests_omitted]
      .some(n=>n!=null && n!==0)) return closed(total);
  const active=work?.active ?? work?.running ?? data.activity?.in_flight;
  const occupied=work?.occupied_slots;
  const reserved=work?.admission_reserved;
  if ([active,occupied,reserved].some(n=>n!=null && !count(n))) return closed(total);
  const requests=Array.isArray(work?.requests) ? work.requests : [];
  if (requests.some(r=>r?.state==='queued' || r?.state==='waiting')) return closed(total);
  if (active==null && occupied==null && reserved==null && !slots.length && !requests.length && !work?.state) return;
  const inUse=slots.filter(row=>row?.state!=='idle');
  const running=Math.max(active??0,occupied??0,reserved??0,inUse.length,requests.length,
    work?.state && work.state!=='idle' ? 1 : 0);
  return {total,occupied:running,free:Math.max(0,total-running),
    starts:inUse.map(row=>row?.slot+'@'+(row?.request_id??''))};
}

// The same decision is used at discovery, before download and before POST.
// A server with only a model catalogue can accept one gateway job. Losing
// measurements from a working server must not turn a busy slot into a free one.
export async function strataCapacity(local,rows,gauges,signal) {
  const total=local.slotTotal;
  if (rows!=null && (!Array.isArray(rows) || rows.length))
    return rowCapacity(total,rows,gauges,!!local.metricsPath);
  if (gauges) return rowCapacity(total??1,undefined,gauges);
  const budget=AbortSignal.any([signal,AbortSignal.timeout(1500)]);
  for (const path of ['/v1/telemetry','/metrics','/v1/status']) {
    const data=await probe(local,path,budget);
    const sample=strataWork(data,local.model);
    if (sample) return sample;
  }
  if (local.strataMonitored || local.metricsPath || rows!=null) return closed(total);
  if (budget.aborted) return {...closed(1),fallback:true};
  return {total:1,free:1,occupied:0,starts:[],fallback:true};
}

export async function readCapacity(local,signal) {
  const total=local.slotTotal;
  if (local.displayEngine==='Seppia') {
    if (local.models.length!==1 || local.modelUnavailable) return closed(total);
    const stats=await probe(local,'/v1/stats',signal);
    return seppiaCapacity(stats,local.model,total);
  }
  const strata=isStrata(local.displayEngine);
  if (!strata && !validTotal(total)) return closed(total);
  if (local.engine==='Basalt') {
    const [rows,status]=await Promise.all([
      probe(local,'/slots',signal),probe(local,'/v1/status',signal)
    ]);
    return basaltCapacity(total,rows,status,local.model);
  }
  const [rows,text]=await Promise.all([
    probe(local,'/slots',signal),
    (local.metricsPath || strata) && probe(local,local.metricsPath??'/metrics/prometheus',signal,'text')
  ]);
  const gauges=processingGauges(text);
  if (strata) return strataCapacity(local,rows,gauges,signal);
  return rowCapacity(total,rows,gauges,!!local.metricsPath);
}

// A download has reserved space but is not yet visible in the engine.
// A started POST needs a separate reservation until the engine reports it.
export function unreserved(sample,jobs) {
  let pending=0;
  for (const job of jobs.values()) {
    if (job.beforeStart && sample.occupied!==undefined &&
        (sample.occupied>job.beforeStart.occupied ||
         sample.starts.some(key=>!job.beforeStart.starts.includes(key)))) {
      job.pending=false;
      job.beforeStart=undefined;
    }
    if (job.pending) pending++;
  }
  return Math.max(0,Math.min(sample.total-jobs.size,sample.free-pending));
}
