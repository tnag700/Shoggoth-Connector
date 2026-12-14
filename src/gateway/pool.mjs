import { commonCapabilities } from './capabilities.mjs';
import { randomUUID } from 'node:crypto';

export function available(w) {
  return !w.job && !w.running;
}

export function accepts(w) {
  return w.settings.trust==='trusted' && !w.settings.paused && !w.settings.localPaused;
}

export function queueLimit(w) {
  if (!accepts(w) || w.settings.noQueue) return 0;
  return Math.min(w.settings.limit ?? 2, w.info.queue.limit);
}

export function modelContext(info, id) {
  return info.model === id ? info.context : info.models?.find(m => m.id === id)?.context;
}

// Waiters belong to the model pool. Only the job on w.job may ever reach the GPU.
// A slot is reserved synchronously, before replying to a pending worker poll.
export function scheduler({ performance, workers, send, timeout, waitMs, maxBytes, dispatch, ownerOf, deviceActive }) {
  const waiters = [];
  let queuedBytes = 0;
  const matches = (w,owner) => !owner || ownerOf(w.id)===owner;
  const active = (model,owner,extended) => [...workers.values()].filter(w =>
    accepts(w) && (!model || modelContext(w.info,model)) && matches(w,owner) && (!extended || w.chatParts));
  const waiting = model => waiters.filter(job => !job.resumeOn && job.model === model).length;
  const choose = pool => pool.filter(available).sort((a,b) => a.lastUsed - b.lastUsed)[0];

  // Reserve each waiting place once, even when one server advertises several models.
  // Reserve on single-model servers first. Dispatch can still use any compatible server.
  function remainingSeats() {
    const pool = active().sort((a,b) => (a.info.models?.length ?? 1) - (b.info.models?.length ?? 1));
    const remaining = new Map(pool.map(w => [w,queueLimit(w)]));
    // Reserve scarce seats first without changing FIFO dispatch order.
    const constraints=job=>job.resumeOn ? 3 : Number(!!job.owner)+Number(!!job.extended);
    for (const job of [...waiters].sort((a,b)=>constraints(b)-constraints(a))) {
      const host = pool.find(w => (!job.resumeOn || job.resumeOn.id===w.id) && remaining.get(w) > 0 &&
        matches(w,job.owner) && (!job.extended || w.chatParts) &&
        modelContext(w.info,job.model) >= job.context);
      if (host) remaining.set(host,remaining.get(host)-1);
    }
    return remaining;
  }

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
    job.waitMs=job.expires ? Math.max(0,w.lastUsed-(job.expires-waitMs)) : 0;
    // Reconnecting consumes part of the original job budget.
    job.deadline ??= w.lastUsed + timeout;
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
  function compatible(job) {
    return active(job.model,job.owner,job.extended)
      .filter(w=>(!job.resumeOn || w.id===job.resumeOn.id) && modelContext(w.info,job.model)>=job.context);
  }

  // A multi-model worker can serve several queues. Count an older request once if
  // it competes for any of the same workers. Assigned jobs are no longer waiting.
  function waitingEntries(now) {
    const entries=[];
    for (const job of waiters) {
      if (job.resumeOn || job.client.destroyed || job.expires<=now) continue;
      const eligible=new Set(compatible(job));
      if (eligible.size) entries.push({job,eligible});
    }
    return entries;
  }
  function positionAt(entries,index) {
    const target=entries[index].eligible;
    let ahead=0;
    for (let i=0;i<index;i++) {
      for (const worker of entries[i].eligible) {
        if (!target.has(worker)) continue;
        ahead++;
        break;
      }
    }
    return {position:ahead+1,ahead};
  }
  function queueStatus(ticket) {
    if (!ticket) return {state:'unknown'};
    for (const w of workers.values()) {
      if (w.job?.ticket===ticket) return {state:'assigned'};
    }
    const queued=waiters.find(job=>job.ticket===ticket);
    if (!queued) return {state:'unknown'};
    if (queued.resumeOn) return {state:'assigned'};
    const entries=waitingEntries(Date.now());
    const index=entries.findIndex(entry=>entry.job.ticket===ticket);
    if (index<0) return {state:'unknown'};
    return {state:'waiting',...positionAt(entries,index)};
  }
  function advance() {
    const now = Date.now();
    for (const job of [...waiters]) {
      if (job.client.destroyed) { take(job); continue; }
      if (now >= job.expires) { reject(job, 504, 'queue_timeout'); continue; }
      const device=job.resumeOn;
      if (device) {
        // A reservation outlives the online worker, but never its access.
        if (!deviceActive(device.hash)) { reject(job,503,'access_revoked'); continue; }
        if (!accepts(device)) {
          reject(job,503,device.settings.trust==='blocked' ? 'policy_changed' : 'worker_paused');
          continue;
        }
        if (!workers.has(device.id)) continue;
      }
      const eligible=compatible(job);
      if (!eligible.length) { reject(job, 503, 'model_offline'); continue; }
      const w = choose(eligible);
      if (w) assign(w, job);
    }
  }
  // A reserved slot may lose its poll before dispatch. Only an unissued job
  // can wait for that exact device. Do not extend an existing queue deadline.
  function waitForReconnect(w) {
    const job=w.job;
    if (!job || job.sent || job.resumeOn || job.client.destroyed || !queueLimit(w)) return;
    if (waiters.length>=32 || (remainingSeats().get(w)??0)<1) return;
    const buffer=Buffer.isBuffer(job.request) ? job.request : Buffer.from(JSON.stringify(job.request));
    if (queuedBytes+buffer.length>maxBytes) return;
    const now=Date.now();
    job.expires = Math.min(job.deadline,job.expires ?? now+waitMs);
    if (job.expires<=now) return;
    job.context=modelContext(w.info,job.model);
    // Keep the live policy reference so a pause also applies while offline.
    job.resumeOn={id:w.id,hash:w.hash,instance:w.instance,settings:w.settings};
    job.request=buffer;
    job.bytes=buffer.length;
    queuedBytes+=job.bytes;
    waiters.unshift(job);
    job.client.once('close',()=>take(job));
    w.job=null;
  }
  function cancelReconnect(id,instance) {
    const job=waiters.find(job=>job.resumeOn?.id===id);
    if (!job) return;
    const device=workers.get(id) ?? job.resumeOn;
    if (device.instance===instance) reject(job,503,'worker_disconnected');
  }
  function admit(body, client, owner, extended=false, ticket) {
    advance();
    if (ticket && queueStatus(ticket).state!=='unknown')
      return send(client,409,{error:{message:'queue_id_in_use'}});
    const pool = active(body.model,owner,extended);
    if (extended && !pool.length && active(body.model,owner).length)
      return send(client,503,{error:{message:'connector_update_required'}});
    if (!pool.length) return send(client,503,{ error:{message:'model_offline'} });
    const job = { id:randomUUID(), client, owner, extended, ticket, model:body.model, stream:body.stream === true, request:body };
    const w = choose(pool);
    if (w) return assign(w,job);
    // Keep a serialized buffer while waiting, so the memory limit measures bytes held.
    const room = remainingSeats();
    if (waiters.length < 32 && pool.some(w => room.get(w) > 0)) {
      const buffer = Buffer.from(JSON.stringify(body));
      if (queuedBytes + buffer.length <= maxBytes) {
        job.request = buffer;
        job.bytes = buffer.length;
        job.context = Math.min(...pool.map(worker => modelContext(worker.info,body.model)));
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
  function snapshot(selected) {
    const pool = active(selected);
    const remaining = remainingSeats();
    const slots = pool.map(w => {
      const slot = { id:w.id, ...w.info, available:available(w), phantom_slots:queueLimit(w) };
      if (selected) {
        slot.model = selected;
        slot.context = modelContext(w.info,selected);
        const entry=w.info.models?.find(m=>m.id===selected);
        if (entry?.description) slot.models=[entry];
        else delete slot.models;
      }
      return slot;
    });
    const ids = new Set(slots.flatMap(s => s.models?.map(m => m.id) ?? [s.model]));
    const models = [...ids].map(id => {
      const members = pool.filter(w => modelContext(w.info,id));
      const physical = members.length;
      const phantom = members.reduce((sum,w) => sum + queueLimit(w), 0);
      const free = members.reduce((sum,w) => sum + remaining.get(w), 0);
      const queued = waiting(id);
      const room = waiters.length < 32 && queuedBytes < maxBytes;
      return { id, object:'model', owned_by:'shoggoth', created:0,
        total_slots:physical, free_slots:members.filter(available).length,
        phantom_slots:phantom, queued, free_phantom_slots:room ? free : 0,
        admission_slots:physical + phantom, queue_timeout_ms:waitMs,
        capabilities:commonCapabilities(members.map(w=>w.capabilities.get(id))),
        n_ctx:Math.min(...members.map(w => modelContext(w.info,id))),
        path:'p/' + Buffer.from(id).toString('base64url') + '/v1' };
    });
    return { models, slots };
  }
  // One row per server, even when it offers several models. Waiters belong to the pool,
  // and have no assigned server yet. Never serialize jobs, clients or worker settings.
  function overview(owners) {
    const now=Date.now();
    const elapsed=since=>Math.max(0,Math.floor((now-since)/1000));
    const servers=active().map(w=>{
      const {model,context,models,engine,description}=w.info;
      return {
        id:w.id,owner:owners.get(w.id) ?? null,engine,description:description ?? '',
        connectorVersion:w.connectorVersion,performance:performance?.(w,now),
        models:(models ?? [{id:model,context}]).map(m=>({...m,capabilities:w.capabilities.get(m.id)})),
        available:available(w),queueLimit:queueLimit(w),
        active:w.job ? {model:w.job.model,elapsedSeconds:elapsed(w.lastUsed)} : null
      };
    });
    const entries=waitingEntries(now);
    const queue=entries.map(({job},index)=>({
      model:job.model,elapsedSeconds:elapsed(job.expires-waitMs),...positionAt(entries,index)
    }));
    return {servers,queue};
  }
  return { admit, advance, snapshot, overview, queueStatus, waitForReconnect, cancelReconnect };
}
