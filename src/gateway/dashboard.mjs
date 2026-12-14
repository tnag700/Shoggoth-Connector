import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { issueInvite } from './accounts.mjs';
import { accepts, available, queueLimit } from './pool.mjs';

const assets = new Map([
  ['/account/', ['account.html','text/html']],
  ['/account/account.css', ['account.css','text/css']],
  ['/account/account.mjs', ['account.mjs','text/javascript']],
  ['/admin/', ['admin.html','text/html']],
  ['/admin/panel.css', ['panel.css','text/css']],
  ['/admin/panel.mjs', ['panel.mjs','text/javascript']]
]);

export function staticPage(route, res) {
  if (route === '/admin' || route === '/account') {
    res.writeHead(302,{Location:route.slice(1)+'/'});
    res.end();
    return true;
  }
  if (!assets.has(route)) return false;
  const [file,type] = assets.get(route);
  const bytes = readFileSync(new URL('./web/'+file,import.meta.url));
  res.writeHead(200, {
    'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'"
  });
  res.end(bytes);
  return true;
}

export function dashboard({performance,dir,keys,workers,pool,send,fail,retire,members,forget}) {
  const policies = new Map();
  const path = id => join(dir,'policy-'+id+'.json');
  function settings(id) {
    if (!policies.has(id)) {
      const current = existsSync(path(id)) ? JSON.parse(readFileSync(path(id),'utf8')) : {};
      // Cards previously restricted to a subset of users need explicit approval.
      const trust = current.trust === 'trusted' ? 'trusted' : 'blocked';
      policies.set(id,{ alias:'', paused:false, localPaused:false, noQueue:false, limit:2, ...current, trust });
    }
    return policies.get(id);
  }
  function save(id, patch) {
    const current = settings(id);
    const next = {...current,...patch};
    writeFileSync(path(id)+'.tmp',JSON.stringify(next),{mode:0o600});
    renameSync(path(id)+'.tmp',path(id));
    Object.assign(current,patch);
  }
  function remember(w) {
    const previous = w.settings.lastInfo;
    if (!previous || JSON.stringify(previous) !== JSON.stringify(w.info) || w.seen-w.settings.lastSeen > 60000)
      save(w.id,{lastInfo:w.info,lastSeen:w.seen});
  }
  function describe(id) {
    const s = settings(id);
    const w = workers.get(id);
    return { id, alias:s.alias,trust:s.trust, paused:s.paused, localPaused:s.localPaused, noQueue:s.noQueue,
      limit:s.limit, online:!!w, accepting:!!w && accepts(w), busy:!!w && !available(w),
      capabilitiesByModel:w ? Object.fromEntries(w.capabilities) : undefined,
      performance:performance?.(w),connectorVersion:w?.connectorVersion, inFlight:!!w?.job, lastSeen:w?.seen || s.lastSeen || null, info:w?.info || s.lastInfo || null,
      phantom:w ? queueLimit(w) : 0 };
  }
  function apply(id, patch) {
    save(id,patch);
    const w = workers.get(id);
    if (w && !accepts(w)) {
      // Pausing lets a running job finish. Withdrawing trust cancels it.
      const blocked = w.settings.trust === 'blocked';
      if (w.job && (!w.job.sent || blocked)) {
        send(w.job.client,503,{error:{message:blocked ? 'policy_changed' : 'worker_paused'}});
        if (w.job.sent) w.running=true;
        w.job = null;
      }
      if (w.waiting) {
        send(w.waiting,200,{paused:true});
        w.waiting = null;
      }
    }
    pool.advance();
    return describe(id);
  }
  // The participant can always suspend this device. The owner has a separate veto.
  function control(id,body) {
    if (Object.keys(body).length === 0) return describe(id);
    const patch = {};
    for (const [k,v] of Object.entries(body)) {
      if (!['localPaused','noQueue'].includes(k) || typeof v !== 'boolean') fail(400,'invalid_control');
      patch[k]=v;
    }
    return apply(id,patch);
  }
  function state() {
    const rows = keys.records();
    const devices = rows.filter(r=>r.id.startsWith('device-')).map(r=>describe(r.id.slice(7)));
    const invites = rows.filter(r=>r.id.startsWith('invite-') && r.until>Date.now());
    return {devices, invites, accounts:members.list(),models:pool.snapshot().models,
      onlineMembers:members.onlineMembers(workers),time:Date.now()};
  }
  function revokeDevice(id) {
    update({action:'revoke',id:'device-'+id});
  }
  function update(body) {
    if (body.action === 'invite') return issueInvite(keys);
    if (body.action === 'suspend') return members.suspend(body.name,body.suspended,revokeDevice,body.accountId);
    if (body.action === 'delete_member') return members.remove(body,revokeDevice);
    if (body.action !== 'settings' && body.action !== 'revoke') fail(400,'invalid_action');
    const id = body.id;
    if (typeof id !== 'string' || !/^(device|invite)-[a-f0-9]{12}$/.test(id) || !keys.list().includes(id))
      fail(404,'unknown_id');
    const short = id.split('-')[1];
    if (body.action === 'revoke') {
      keys.revoke(id);
      if (id.startsWith('device-')) {
        const w = workers.get(short);
        if (w) retire(w,'access_revoked');
        forget(short);
        policies.delete(short);
        if (existsSync(path(short))) unlinkSync(path(short));
        pool.advance();
      }
      return {ok:true};
    }
    if (!id.startsWith('device-')) fail(400,'invalid_action');
    const patch = {};
    if ('trust' in body) {
      if (!['blocked','trusted'].includes(body.trust)) fail(400,'invalid_trust');
      patch.trust=body.trust;
    }
    if ('alias' in body) {
      if (typeof body.alias !== 'string' || body.alias.length>48 || /[\u0000-\u001f]/.test(body.alias))
        fail(400,'invalid_alias');
      patch.alias=body.alias.trim();
    }
    if ('paused' in body) {
      if (typeof body.paused !== 'boolean') fail(400,'invalid_pause');
      patch.paused=body.paused;
    }
    if ('limit' in body) {
      if (!Number.isInteger(body.limit) || body.limit<0 || body.limit>8) fail(400,'invalid_limit');
      patch.limit=body.limit;
    }
    return apply(short,patch);
  }
  return {settings,remember,control,state,update};
}
