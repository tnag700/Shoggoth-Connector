import {disconnects, leaveReport, validInstance} from './disconnects.mjs';
import { observeGeneration, requestedFeatures } from './generation.mjs';
import { telemetry, updateGauges } from './telemetry.mjs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { scheduler, accepts, modelContext } from './pool.mjs';
import { dashboard, staticPage } from './dashboard.mjs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { credentials, digest, retireScopedKeys } from './access.mjs';
import { accounts,connectorVersion } from './accounts.mjs';
import { release } from './downloads.mjs';
import { security } from './security.mjs';
import { refreshCapabilities, rememberCapabilities } from './capabilities.mjs';
import { engineLabel, publicDetails } from '../shared/metadata.mjs';
import { chatError, engineField, modelPattern } from '../shared/chat.mjs';

const MiB = 1024 * 1024;
const fail = (status, message, param) => { throw Object.assign(Error(message), { status, param }); };

async function readJson(req, limit = 12 * MiB) {
  const buffers = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) fail(413, 'request_too_large');
    buffers.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(buffers).toString()); }
  catch { fail(400, 'invalid_json', '$'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'expected_object', '$');
  return body;
}

function send(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function validateInfo(info) {
  const validModel = (id,context) => typeof id === 'string' && modelPattern.test(id) &&
    Number.isInteger(context) && context >= 512 && context <= 4194304;
  const { model, context, gpu, vramMiB, engine, description, models } = info;
  if (!validModel(model,context) || !['Basalt','Seppia','Strata','PolyStrata','OpenAI','Anthropic','Ollama'].includes(engine))
    fail(400, 'invalid_worker');
  const result = { model, context, engine };
  if (info.protocol !== undefined) {
    if (!['openai','ollama','anthropic'].includes(info.protocol)) fail(400,'invalid_protocol');
    result.protocol = info.protocol;
  }
  if (gpu !== undefined || vramMiB !== undefined) {
    if (typeof gpu !== 'string' || !/^[\w .()-]{1,100}$/.test(gpu) || !Number.isInteger(vramMiB) || vramMiB <= 0)
      fail(400, 'invalid_worker');
    Object.assign(result,{gpu,vramMiB});
  }
  function publicDescription(value) {
    if (typeof value !== 'string' || value.length > 200 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value))
      fail(400,'invalid_description');
    return value.trim();
  }
  if (description !== undefined) result.description = publicDescription(description);
  if (models !== undefined) {
    if (!Array.isArray(models) || !models.length || models.length > 16 ||
        models.some(m => !validModel(m?.id,m?.context)) || new Set(models.map(m=>m.id)).size !== models.length ||
        models[0].id !== model || models[0].context !== context) fail(400,'invalid_models');
    result.models = models.map(({id,context,description}) => {
      const note=description===undefined ? '' : publicDescription(description);
      return note ? {id,context,description:note} : {id,context};
    });
  }
  const queue = info.queue ?? {limit:0,reason:'legacy'};
  if (!Number.isInteger(queue.limit) || queue.limit<0 || queue.limit>8 ||
      (queue.limit>0 && !['basalt','explicit'].includes(queue.reason)) ||
      !['basalt','explicit','no_slots','unknown','disabled','legacy'].includes(queue.reason)) fail(400,'invalid_queue');
  return { ...result, queue:{limit:queue.limit,reason:queue.reason} };
}

export function gateway({ dir, ttl = 25000, hold = 6000, timeout = 600000,
    waitMs = 75000, maxBytes = 24 * MiB, releaseKey }) {
  const keys = credentials(dir);
  retireScopedKeys(dir);
  const auth=security(dir,keys,fail);
  const {audit}=auth;
  const workers = new Map();
  const stats = telemetry(dir);
  const pool = scheduler({performance:stats.snapshot,workers,send,dispatch,timeout,waitMs,maxBytes,
    deviceActive:keys.deviceActive,ownerOf:id=>members.openCodeRoute(id)});
  const members = accounts({dir,keys,fail});
  const download=release(dir,send,fail,releaseKey);
  const history=disconnects(dir);
  const panel = dashboard({performance:stats.snapshot,dir,keys,workers,pool,send,fail,retire,members,forget:history.forget});
  function retire(w, message, report) {
    if (message!=='access_revoked') history.record(w.id,report ?? {reason:message});
    if (w.waiting) send(w.waiting, 200, { retry: true });
    if (w.job) send(w.job.client, 503, { error: { message } });
    workers.delete(w.id);
    audit(message,w.id);
  }
  function sweep() {
    const now = Date.now();
    stats.sweep(now);
    history.sweep(now);
    for (const w of workers.values()) {
      if (!keys.deviceActive(w.hash)) retire(w, 'worker_offline');
      else if (now - w.seen > ttl) {
        pool.waitForReconnect(w);
        retire(w, 'worker_offline');
      }
      else if (w.job && now > w.job.deadline) {
        send(w.job.client, 504, { error: { message: 'generation_timeout' } });
        if (w.job.sent) w.running = true;
        w.job = null;
      }
    }
    pool.advance();
  }
  const timer = setInterval(sweep, 1000).unref();

  // Each enrolled connector is a single physical generation slot. A job stays
  // reserved until its result, cancellation or expiry. Never replay a paid turn.
  function dispatch(w) {
    if (!accepts(w) || !w.waiting || w.waiting.destroyed || w.waiting.writableEnded || !w.job || w.job.sent) return;
    if (w.job.owner && members.openCodeRoute(w.id)!==w.job.owner) {
      send(w.job.client,503,{error:{message:'model_offline'}});
      w.job=null;
      return;
    }
    const reply=w.waiting;
    w.waiting=null;
    // Keep the reservation until the worker asks for its body. A lost offer
    // can be repeated safely because generation cannot start from an ID.
    // Another connector process can take over an unissued offer. Its
    // predecessor must no longer be able to claim the body with the old ID.
    if (w.job.offer && w.job.offer.instance!==w.instance) w.job.id=randomUUID();
    if (w.jobDownload) {
      w.job.offer={instance:w.instance};
      return send(reply,200,{id:w.job.id,model:w.job.model,download:true});
    }
    w.job.offer=undefined;
    deliver(w,reply);
  }

  function deliver(w, reply) {
    w.job.sent = true;
    w.job.sentAt = Date.now();
    const request=Buffer.isBuffer(w.job.request) ? JSON.parse(w.job.request) : w.job.request;
    w.job.features=requestedFeatures(request);
    w.job.session=w.sessions.get(w.job.model);
    send(reply,200,{id:w.job.id,request});
    w.job.request = null;
  }

  function overview() {
    return {...pool.overview(members.deviceOwners()),onlineMembers:members.onlineMembers(workers)};
  }

  function poll(hash, info, res) {
    const id = hash.slice(0,12);
    const desc = validateInfo(info);
    let w = workers.get(id);
    if (!w) {
      w = { id, hash, lastUsed: 0, settings:panel.settings(id) };
      workers.set(id, w);
      audit('device.online',id);
    }
    const instance=validInstance(info.instance) ? info.instance : undefined;
    const sequence=instance && Number.isSafeInteger(info.pollSequence) ? info.pollSequence : undefined;
    // A retried idle poll can arrive after the download or its heartbeat.
    // It must not be interpreted as the connector losing a sent job.
    if (instance===w.instance && sequence!==undefined && sequence<=w.pollSequence)
      return send(res,200,info.running ? {cancel:info.running!==w.job?.id} : {retry:true});
    if (w.job?.offer && instance!==w.instance && (w.job.sent || info.running))
      return send(res,200,info.running ? {cancel:true} : {retry:true});
    // A result can overtake a heartbeat on another connection. Discard that
    // heartbeat before it can mark the slot busy or replace a newer long poll.
    if (info.running && info.running === w.lastCompletedId && !info.busy)
      return send(res, 200, { cancel: true });
    if (w.waiting) send(w.waiting, 200, { retry: true });
    w.waiting = null;
    // A reconnect may downgrade the connector between reservation and dispatch.
    w.instance=instance;
    w.pollSequence=sequence;
    w.connectorVersion=connectorVersion(info.connectorVersion);
    w.chatParts=info.chatParts===1;
    w.jobDownload=info.jobDownload===1;
    if (w.job && !w.job.sent && w.job.extended && !w.chatParts) {
      send(w.job.client,503,{error:{message:'connector_update_required'}});
      w.job=null;
    }
    if (w.job && !w.job.sent &&
        !(modelContext(desc,w.job.model) >= modelContext(w.info,w.job.model))) {
      send(w.job.client,503,{error:{message:'model_changed'}});
      w.job = null;
    }
    // Keep diagnostics in memory only. They are fetched separately from the frequent capacity snapshot.
    if (info.details!==undefined) w.details = publicDetails(info.details);
    else if (w.info?.model !== desc.model || w.info?.protocol !== desc.protocol ||
      JSON.stringify(w.info?.models)!==JSON.stringify(desc.models)) w.details = undefined;
    if (desc.engine==='OpenAI') {
      const models=w.details?.models;
      const model=Array.isArray(models) ? models.find(m=>m?.id===desc.model) : undefined;
      const engine=engineLabel(desc.protocol,model,w.details?.server);
      const known=['Basalt','Seppia','Strata','PolyStrata','llama.cpp','vLLM','SGLang','LM Studio'];
      if (known.includes(info.engineName)) desc.engine=info.engineName;
      else if (known.includes(engine)) desc.engine=engine;
    }
    refreshCapabilities(w,desc);
    w.info = desc;
    w.seen = Date.now();
    panel.remember(w);
    updateGauges(w,info);
    w.running = Boolean(info.running || info.busy);
    if (info.running) return send(res, 200, { cancel: info.running !== w.job?.id });
    if (w.job?.sent) {
      send(w.job.client, 502, { error: { message: 'worker_lost_job' } });
      w.job = null;
    }
    if (!accepts(w)) return send(res,200,{paused:true});
    if (info.busy) {
      if (w.job) {
        send(w.job.client, 429, { error: { message: 'engine_busy' } });
        w.job = null;
      }
      return send(res, 200, { busy: true });
    }
    w.waiting = res;
    const wake = setTimeout(() => send(res, 200, {}), hold);
    res.on('close', () => {
      clearTimeout(wake);
      if (w.waiting === res) w.waiting = null;
    });
    pool.advance();
    dispatch(w);
  }

  async function result(req, res, w) {
    const job = w?.job;
    if (!job || !job.sent || job.uploading || job.id !== req.headers['x-job-id']) fail(409, 'expired_job');
    job.uploading = true;
    const status = Number(req.headers['x-engine-status']);
    try {
      if (status !== 200) {
        send(job.client, [400,413,422,429,503].includes(status) ? status : 502,
          { error: { message:'local_engine_failed',param:status===400 ? engineField(req.headers['x-engine-field']) : undefined } });
        return send(res, 200, {});
      }
      job.client.writeHead(200, {
        'Content-Type': job.stream ? 'text/event-stream' : 'application/json',
        'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'
      });
      const observer=observeGeneration(job);
      let bytes = 0;
      const limit = new Transform({ transform(chunk, enc, next) {
        bytes += chunk.length;
        observer.push(chunk);
        next(bytes > 32 * MiB ? Error('response_too_large') : null, chunk);
      }});
      await pipeline(req, limit, job.client);
      if (job.client.writableFinished) {
        // A cancelled or timed-out job may still be running on the engine.
        w.lastCompletedId = job.id;
        const sample=observer.finish();
        rememberCapabilities(w,job,sample);
        stats.record(w,job.model,sample);
      }
      send(res, 200, {});
    } finally {
      if (w.job === job) w.job = null;
      if (!w.job) w.running = false;
      pool.advance();
    }
  }

  async function handle(req, res) {
    sweep();
    const url = new URL(req.url, 'http://localhost');
    let route = url.pathname;
    const post = req.method === 'POST';
    if (route === '/health' && req.method === 'GET') return send(res, 200, { status: 'ok' });
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1];
    if (req.method === 'GET' && staticPage(route,res)) return;
    if (req.method==='GET' && ['/releases/windows-x64','/releases/windows-x64/zip'].includes(route)) {
      if (!keys.allowed('device',token)) members.current(token);
      return download(res,route.endsWith('/zip'),req.headers.range);
    }
    if (route.startsWith('/admin/')) {
      if(post && route==='/admin/login') {
        await readJson(req,512);
        return send(res,200,auth.login(token));
      }
      const actor=auth.current(token);
      if(post && route==='/admin/logout') {
        auth.logout(token);
        audit('admin.logout',actor);
        return send(res,200,{ok:true});
      }
      const diagnosticRoute=/^\/admin\/diagnostics\/([a-f0-9]{12})$/.exec(route);
      if (req.method==='GET' && diagnosticRoute) {
        const report=history.report(diagnosticRoute[1]);
        if (!report) fail(404,'report_not_found');
        return send(res,200,report);
      }
      if (req.method === 'GET' && route === '/admin/state')
        return send(res,200,{...history.adminState(panel.state()),events:auth.recent.slice().reverse()});
      if (post && route === '/admin/change') {
        const change = await readJson(req,2048);
        auth.current(token);
        const result=panel.update(change);
        const memberAction=change.action==='suspend' || change.action==='delete_member';
        const subject=memberAction ? change.name : change.action==='invite' ? '' : result.id||change.id;
        audit('admin.'+change.action,subject,actor);
        return send(res,200,result);
      }
      fail(404,'unknown_admin_route');
    }
    if (post && route.startsWith('/account/')) {
      const body=await readJson(req,2048);
      if (route==='/account/register' || route==='/account/login') {
        const registering=route==='/account/register';
        const session=await members.signIn(body,registering);
        audit(registering?'member.register':'member.login',session.name);
        return send(res,registering ? 201 : 200,session);
      }
      const user=members.current(token);
      if (route==='/account/presence') {
        members.presence(token,body.connectorVersion);
        return send(res,200,{ok:true});
      }
      if (route==='/account/overview') {
        const view=overview();
        if (body.openCodeOwners===true) {
          view.openCodeOwners=true;
          for (const server of view.servers) server.openCodeRoute=members.openCodeRoute(server.id);
        }
        return send(res,200,view);
      }
      if (route==='/account/logout') {
        members.logout(token);
        return send(res,200,{ok:true});
      }
      if (route==='/account/harness-key') {
        const key=members.harnessKey(user);
        audit(user.harnessNonce?'harness.copy':'harness.issue',user.name);
        return send(res,200,{key});
      }
      if (route==='/account/revoke-harness-key') {
        members.revokeHarnessKey(user);
        audit('harness.revoke',user.name);
        return send(res,200,{ok:true});
      }
      if (route==='/account/connect') {
        if (body.device===token) fail(400,'invalid_device');
        const result=members.attach(user,body.device,true);
        audit('device.enroll',result.id,user.name);
        return send(res,201,result);
      }
      if (route==='/account/end-session') {
        members.endSession(user,body.id);
        return send(res,200,{ok:true});
      }
      if (route==='/account/pair') return send(res,201,members.pair(user));
      if (route==='/account/devices') {
        const devices=panel.state().devices.filter(d=>user.devices.includes(d.id));
        return send(res,200,{name:user.name,devices,sessions:members.desktopSessionsFor(user,token),
          hasHarnessKey:!!user.harnessNonce});
      }
      if (route==='/account/revoke' && user.devices.includes(body.id)) {
        const result=panel.update({action:'revoke',id:'device-'+body.id});
        audit('member.revoke',body.id,user.name);
        return send(res,200,result);
      }
      fail(404,'unknown_account_route');
    }
    if (post && route === '/enroll') {
      const body = await readJson(req, 512);
      const enrolled=members.enroll(token,body.device);
      audit('device.enroll',enrolled.id);
      return send(res,201,enrolled);
    }
    if (route.startsWith('/worker/')) {
      if (!keys.allowed('device', token)) fail(401, 'unauthorized');
      const id = digest(token).slice(0,12);
      if (post && route==='/worker/overview') {
        await readJson(req,2048);
        if (!keys.allowed('device',token)) fail(401,'unauthorized');
        if (panel.settings(id).trust!=='trusted') fail(403,'not_trusted');
        return send(res,200,overview());
      }
      if (post && (route === '/worker/control' || route === '/worker/poll')) {
        const info = await readJson(req,route === '/worker/poll' ? 80 * 1024 : 2048);
        if (!keys.allowed('device',token)) fail(401,'unauthorized');
        if (route === '/worker/control') return send(res,200,panel.control(id,info));
        return poll(digest(token),info,res);
      }
      if (post && route === '/worker/job') {
        const w=workers.get(id);
        const job=w?.job;
        if (!job?.offer || job.sent || job.id!==req.headers['x-job-id'] ||
            job.client.destroyed || Date.now()>job.deadline || !accepts(w))
          fail(409,'expired_job');
        if (job.owner && members.openCodeRoute(id)!==job.owner) {
          send(job.client,503,{error:{message:'model_offline'}});
          w.job=null;
          fail(409,'expired_job');
        }
        return deliver(w,res);
      }
      if (post && route === '/worker/result') return result(req, res, workers.get(id));
      if (post && route === '/worker/diagnostics') {
        const body=await readJson(req,12*1024);
        if (!keys.allowed('device',token)) fail(401,'unauthorized');
        return send(res,200,history.upload(id,connectorVersion(body.version),body.entries,fail));
      }
      if (post && route === '/worker/leave') {
        const body=req.headers['content-length']==='0' ? {} : await readJson(req,1024);
        if (!keys.allowed('device',token)) fail(401,'unauthorized');
        const report=leaveReport(body,fail);
        const w=workers.get(id);
        if (report.reason!=='engine_unavailable') pool.cancelReconnect(id,body.instance);
        // A delayed crash report must never close the new instance's poll or generation.
        if (w && w.instance===body.instance) {
          if (report.reason==='engine_unavailable') pool.waitForReconnect(w);
          retire(w,'worker_disconnected',report);
        } else if (!w && report.reason==='process_exit') history.record(id,report);
        pool.advance();
        return send(res, 200, {});
      }
      fail(404, 'unknown_worker_route');
    }
    const canUseModels=()=>members.allowsHarness(token) || keys.allowed('consumer',token);
    if (!canUseModels()) fail(401,'unauthorized');
    const scope = /^\/p\/([a-zA-Z0-9_-]+)(\/.*)$/.exec(route);
    const selected = scope && Buffer.from(scope[1], 'base64url').toString();
    if (scope) route = scope[2];
    // An opaque, per-attempt ID is scoped to the same API key and route. The
    // scheduler never needs the key, request header or caller identity.
    function queueTicket() {
      const id=req.headers['x-shoggoth-queue-id'];
      if (typeof id!=='string' || !/^[0-9a-f]{32}$/.test(id)) fail(400,'invalid_queue_id');
      return digest(JSON.stringify([token,selected,id]));
    }
    if (req.method==='GET' && route==='/v1/queue')
      return send(res,200,pool.queueStatus(queueTicket()));
    if (req.method === 'GET') {
      const {models,slots} = pool.snapshot(selected);
      if (route==='/v1/capacity' || route==='/v1/servers') {
        // Only gateway membership can establish ownership. Never use a worker label or the caller's login.
        const owners=members.deviceOwners();
        for (const slot of slots) slot.owner=owners.get(slot.id) ?? null;
      }
      if (!scope && route === '/v1/servers') {
        const servers = slots.map(slot=>{
          const worker=workers.get(slot.id);
          return {...slot,performance:stats.snapshot(worker),details:worker.details ?? {},imageTransport:worker.chatParts,
            capabilitiesByModel:Object.fromEntries(worker.capabilities)};
        });
        return send(res,200,{servers});
      }
      if (route === '/v1/capacity') return send(res, 200, { models, slots });
      if (route === '/v1/models') return send(res, 200, { object: 'list',
        data: models.filter(m => url.searchParams.get('available') !== 'true' || m.free_slots) });
      if (route === '/props' || route === '/v1/props') {
        if (models.length !== 1) fail(409, 'select_one_model');
        const m = models[0];
        // Shoggoth uses total_slots as an admission limit, including requests it can wait on.
        return send(res,200,{model_alias:m.id, capabilities:m.capabilities, total_slots:m.admission_slots, n_ctx:m.n_ctx,
          ...(m.capabilities.vision!==undefined ? {modalities:{vision:m.capabilities.vision}} : {}),
          ...(m.capabilities.tools!==undefined ? {chat_template_caps:{supports_tool_calls:m.capabilities.tools}} : {}),
          physical_slots:m.total_slots, free_slots:m.free_slots, phantom_slots:m.phantom_slots,
          free_phantom_slots:m.free_phantom_slots, queued:m.queued});
      }
    }
    if (post && route === '/v1/chat/completions') {
      const body = await readJson(req);
      // A member can lose access while the request body is still arriving.
      if (!canUseModels()) fail(401,'unauthorized');
      // "~" is outside the engine model alphabet. Strip only a valid, unscoped owner suffix.
      // An unknown or expired route must never fall back to another participant.
      let owner;
      if (!scope && typeof body.model==='string' && body.model.includes('~')) {
        if (body.model.length>210) fail(400,'invalid_model_route','model');
        const parts=body.model.split('~');
        if (parts.length!==3 || !/^[a-z0-9][a-z0-9_-]{2,31}$/.test(parts[1]) || !/^[a-f0-9]{16}$/.test(parts[2]))
          fail(400,'invalid_model_route','model');
        owner=parts[1]+'~'+parts[2];
        body.model=parts[0];
      }
      const diagnostics={};
      const error=chatError(body,diagnostics);
      if (error) fail(400,error,diagnostics.field);
      sweep();
      if (scope && selected !== body.model) fail(503,'model_offline');
      const ticket=req.headers['x-shoggoth-queue-id']===undefined ? undefined : queueTicket();
      return pool.admit(body,res,owner,diagnostics.extended,ticket);
    }
    fail(404, 'not_found');
  }
  const server = createServer((req,res) => handle(req,res).catch(e =>
    send(res, e.status || 500, { error: { message: e.status ? e.message : 'gateway_error', param:e.status===400 ? e.param : undefined } })));
  server.requestTimeout = timeout + 30000;
  server.on('close', stats.close);
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  gateway({ dir: process.env.GATEWAY_DATA || '/data' }).listen(18081, '127.0.0.1');
