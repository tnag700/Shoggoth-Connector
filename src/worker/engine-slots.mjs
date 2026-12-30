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

export async function readCapacity(local,signal) {
  const total=local.slotTotal;
  if (local.displayEngine==='Seppia') {
    if (local.models.length!==1 || local.modelUnavailable) return closed(total);
    const stats=await probe(local,'/v1/stats',signal);
    return seppiaCapacity(stats,local.model,total);
  }
  if (!validTotal(total)) return closed(total);
  if (local.engine==='Basalt') {
    const [rows,status]=await Promise.all([
      probe(local,'/slots',signal),probe(local,'/v1/status',signal)
    ]);
    return basaltCapacity(total,rows,status,local.model);
  }
  const [rows,text]=await Promise.all([
    probe(local,'/slots',signal),
    local.metricsPath && probe(local,local.metricsPath,signal,'text')
  ]);
  return rowCapacity(total,rows,processingGauges(text),!!local.metricsPath);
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
