import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const reasons=['stop','update','restart','desktop_lost','engine_unavailable','process_exit'];
const states=['enabled','disabled','checking','downloading','ready','installing'];
const localReasons=[...reasons,'start','retry','start_failed','desktop_error','online','offline','gateway_error','retry_limit',
  'gateway_timeout',
  'gateway_dns',
  'gateway_tls',
  'gateway_refused',
  'gateway_network',
  'gateway_http',
  'gateway_invalid',
  'load_start',
  'load_ok',
  'load_timeout',
  'load_cancelled',
  'load_failed',
  'load_mismatch',
  'unload_start',
  'unload_ok',
  'unload_timeout',
  'unload_cancelled',
  'unload_busy',
  'unload_failed',
  'model_missing',
  'model_invalid',
  'model_status',
  'model_unconfirmed',
  'job_start',
  'job_engine',
  'job_upload',
  'job_ok',
  'job_engine_failed',
  'job_download_failed',
  'job_upload_failed',
  'job_cancelled',
  'job_timeout',
  'job_invalid'];
const lifetime=72*3600000;
export const validInstance=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);

export function leaveReport(body,fail) {
  if (body.instance!==undefined && !validInstance(body.instance) ||
      body.reason!==undefined && !reasons.includes(body.reason) ||
      body.update!==undefined && !states.includes(body.update) ||
      body.exitCode!==undefined && (!Number.isInteger(body.exitCode) || body.exitCode< -2147483648 || body.exitCode>2147483647))
    fail(400,'invalid_disconnect');
  return {reason:body.reason ?? 'worker_disconnected',update:body.update,exitCode:body.exitCode};
}

function validEntry(entry,now) {
  return entry && typeof entry==='object' &&
    Object.keys(entry).every(key=>['time','reason','code','update','durationMs','requestId'].includes(key)) &&
    (entry.durationMs===undefined || Number.isInteger(entry.durationMs) && entry.durationMs>=0 && entry.durationMs<=86400000) &&
    (entry.requestId===undefined || typeof entry.requestId==='string' && /^[a-f0-9]{12}$/.test(entry.requestId)) &&
    Number.isSafeInteger(entry.time) && entry.time>now-lifetime+1000 && entry.time<=now+60000 &&
    localReasons.includes(entry.reason) && Number.isInteger(entry.code) &&
    entry.code>=-2147483648 && entry.code<=2147483647 && [...states,'unknown'].includes(entry.update);
}

// A bounded snapshot per device. Admin-only diagnostics never enter pool or account responses.
export function disconnects(dir) {
  const path=join(dir,'disconnects.json');
  const latest=new Map(), reports=new Map();
  let next=Infinity;
  function save() {
    try {
      writeFileSync(path+'.tmp',JSON.stringify({latest:[...latest],reports:[...reports]}),{mode:0o600});
      renameSync(path+'.tmp',path);
      return true;
    } catch {
      console.warn('Cannot persist disconnect summaries');
      return false;
    }
  }
  function sweep(now) {
    if (now<next) return;
    next=Infinity;
    function fresh(time) {
      // The gateway sweeps once a second. Round down at the retention boundary.
      const expiry=Math.min(time,now)+lifetime-1000;
      if (expiry<=now || time>now+60000) return false;
      next=Math.min(next,expiry);
      return true;
    }
    for (const [id,event] of latest) if (!fresh(event.time)) latest.delete(id);
    for (const [id,report] of reports) {
      report.entries=report.entries.filter(e=>fresh(e.time));
      if (!report.entries.length || !fresh(report.time)) reports.delete(id);
    }
    if (!save()) next=now+60000;
  }
  if (existsSync(path)) {
    try {
      const stored=JSON.parse(readFileSync(path,'utf8'));
      for (const [id,event] of stored.latest)
        if (Number.isSafeInteger(event?.time)) latest.set(id,event);
      for (const [id,report] of stored.reports)
        if (Array.isArray(report?.entries) && Number.isSafeInteger(report.time))
          reports.set(id,{...report,entries:report.entries.filter(e=>validEntry(e,Date.now()))});
      next=0;
      sweep(Date.now());
    } catch { console.warn('Cannot restore disconnect summaries'); }
  }
  function record(id,report) {
    const time=Date.now();
    latest.set(id,{...report,time});
    next=Math.min(next,time+lifetime-1000);
    save();
  }
  function upload(id,version,entries,fail) {
    const time=Date.now();
    if (!version || !Array.isArray(entries) || !entries.length || entries.length>60 ||
        !entries.every(e=>validEntry(e,time))) fail(400,'invalid_diagnostics');
    const previous=reports.get(id);
    reports.set(id,{time,version,entries});
    next=Math.min(next,time+lifetime-1000,...entries.map(e=>e.time+lifetime-1000));
    if (!save()) {
      if (previous) reports.set(id,previous);
      else reports.delete(id);
      fail(503,'diagnostics_unavailable');
    }
    return {time,count:entries.length};
  }
  function report(id) {
    sweep(Date.now());
    return reports.get(id);
  }
  function forget(id) {
    latest.delete(id);
    reports.delete(id);
    save();
  }
  function adminState(state) {
    sweep(Date.now());
    for (const device of state.devices) {
      device.lastDisconnect=latest.get(device.id);
      const item=reports.get(device.id);
      if (item) device.diagnostics={time:item.time,count:item.entries.length};
    }
    return state;
  }
  return {record,sweep,upload,report,forget,adminState};
}
