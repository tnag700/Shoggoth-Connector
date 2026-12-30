import {probe} from './gauges.mjs';

// A missing row or inconsistent snapshot is not evidence that a slot is free.
// Basalt can have a local request waiting for media processing or preempted.
export function basaltCapacity(total,rows,status,model) {
  const closed={total,free:0};
  if (!Array.isArray(rows) || rows.length!==total ||
      !rows.every(row=>Number.isSafeInteger(row?.id) && typeof row.is_processing==='boolean') ||
      new Set(rows.map(row=>row.id)).size!==total) return closed;
  const c=status?.concurrency;
  if (status?.service!=='basalt' || status.model!==model || status.loaded!==true ||
      status.loading!==false || c?.serving!==total || c.queued!==0 || c.preempted!==0 ||
      !Number.isSafeInteger(c.running) || c.running<0) return closed;
  const occupied=Math.max(c.running,rows.filter(row=>row.is_processing).length,status.activity?.in_flight??0);
  if (!Number.isSafeInteger(occupied)) return closed;
  const starts=rows.filter(row=>row.is_processing && Number.isFinite(row.started))
    .map(row=>row.id+'@'+row.started);
  return {total,free:Math.max(0,total-occupied),occupied,starts};
}

export async function readCapacity(local,signal) {
  const [rows,status]=await Promise.all([
    probe(local,'/slots',signal),probe(local,'/v1/status',signal)
  ]);
  return basaltCapacity(local.slotTotal??1,rows,status,local.model);
}

// A download has reserved space but is not yet visible in the engine.
// A started POST needs a separate reservation until Basalt reports it.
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
