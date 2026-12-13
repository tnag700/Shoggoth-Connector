import { randomUUID } from 'node:crypto';

export function available(w) {
  return !w.job && !w.running;
}

export function accepts(w) {
  return w.settings.trust!=='blocked' && !w.settings.paused && !w.settings.localPaused;
}

export function queueLimit(w) {
  if (!accepts(w) || w.settings.noQueue) return 0;
  return Math.min(w.settings.limit ?? 2, w.info.queue.limit);
}

// Waiters belong to the model pool. Only the job on w.job may ever reach the GPU.
// A slot is reserved synchronously, before replying to a pending worker poll.
export function scheduler({ workers, send, timeout, waitMs, maxBytes, dispatch,projects }) {
  const waiters = [];
  let queuedBytes = 0;
  const active = (model,id) => [...workers.values()].filter(w => accepts(w) && w.info.model === model && projects.allows(id,w));
  const waiting = model => waiters.filter(job => job.model === model).length;
  const seats = pool => pool.reduce((sum,w) => sum + queueLimit(w), 0);
  const choose = (pool, context = 0) => pool.filter(w => available(w) && w.info.context >= context)
    .sort((a,b) => a.lastUsed - b.lastUsed)[0];

  function take(job) {
    const index = waiters.indexOf(job);
    if (index < 0) return;
    waiters.splice(index, 1);
    queuedBytes -= job.bytes;
  }
  function assign(w, job) {
    take(job);
    w.job = job;
    w.lastUsed = Date.now();
    job.deadline = w.lastUsed + Math.min(timeout,job.duration);
    job.client.once('close', () => {
      if (w.job !== job) return;
      w.job = null;
      // The connector may still be stopping generation after the client disconnects.
      if (job.sent && !job.uploading) w.running = true;
    });
    dispatch(w);
  }
  function reject(job, status, message) {
    take(job);
    send(job.client, status, { error: { message } });
  }
  function advance() {
    const now = Date.now();
    for(const w of workers.values()) {
      if(!w.job || projects.allows(w.job.consumer,w)) continue;
      const current=w.job;
      w.job=null;
      if(current.sent) w.running=true;
      send(current.client,503,{error:{message:'policy_changed'}});
    }
    for (const job of [...waiters]) {
      if (job.client.destroyed) { take(job); continue; }
      if (now >= job.expires) { reject(job, 504, 'queue_timeout'); continue; }
      const compatible = active(job.model,job.consumer).filter(w => w.info.context >= job.context);
      if (!compatible.length) { reject(job, 503, 'model_offline'); continue; }
      const w = choose(compatible);
      if (w) assign(w, job);
    }
  }
  function admit(body, client,consumer) {
    advance();
    const pool = active(body.model,consumer);
    if (!pool.length) return send(client,503,{ error:{message:'model_offline'} });
    const job = { id:randomUUID(), client, consumer,model:body.model, stream:body.stream === true, request:body };
    const w = choose(pool);
    if (w) {
      job.duration=projects.reserve(consumer,body);
      return assign(w,job);
    }
    // Keep a serialized buffer while waiting, so the memory limit measures bytes held.
    if (waiting(body.model) < seats(pool) && waiters.length < 32) {
      const buffer = Buffer.from(JSON.stringify(body));
      if (queuedBytes + buffer.length <= maxBytes) {
        job.duration=projects.reserve(consumer,body);
        job.request = buffer;
        job.bytes = buffer.length;
        job.context = Math.min(...pool.map(worker => worker.info.context));
        job.expires = Date.now() + waitMs;
        queuedBytes += job.bytes;
        waiters.push(job);
        client.once('close', () => take(job));
        return;
      }
    }
    client.setHeader('Retry-After','2');
    send(client,429,{ error:{message:'all_slots_busy'} });
  }
  function snapshot(selected,consumer) {
    const pool = [...workers.values()].filter(w => accepts(w) && projects.allows(consumer,w) && (!selected || w.info.model === selected));
    const slots = pool.map(w => ({ id:w.id, ...w.info, available:available(w), phantom_slots:queueLimit(w) }));
    const models = [...new Set(slots.map(s => s.model))].map(id => {
      const members = slots.filter(s => s.model === id);
      const physical = members.length;
      const phantom = members.reduce((sum,s) => sum + s.phantom_slots, 0);
      const queued = waiting(id);
      const room = waiters.length < 32 && queuedBytes < maxBytes;
      return { id, object:'model', owned_by:'shoggoth', created:0,
        total_slots:physical, free_slots:members.filter(s => s.available).length,
        phantom_slots:phantom, queued, free_phantom_slots:room ? Math.max(0,phantom-queued) : 0,
        admission_slots:physical + phantom, queue_timeout_ms:waitMs,
        n_ctx:Math.min(...members.map(s => s.context)),
        path:'p/' + Buffer.from(id).toString('base64url') + '/v1' };
    });
    return { models, slots };
  }
  return { admit, advance, snapshot };
}
