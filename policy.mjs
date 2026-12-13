import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {secret,digest} from './access.mjs';

export const consumerId=key=>'consumer-'+digest(key).slice(0,12);

// The gateway derives the pool from the authenticated consumer. A request
// cannot select its own trust level or route by sending a different header.
export function projects(dir,keys,fail) {
  const policies=new Map();
  const file=id=>join(dir,'project-'+id+'.json');
  const today=()=>new Date().toISOString().slice(0,10);
  function get(id) {
    if(!policies.has(id)) policies.set(id,existsSync(file(id)) ? JSON.parse(readFileSync(file(id),'utf8')) :
      {id,name:'Общий ключ',devices:null,requests:0,tokens:0,seconds:600});
    const p=policies.get(id);
    if(p.day!==today()) Object.assign(p,{day:today(),usedRequests:0,usedTokens:0});
    return p;
  }
  function save(p) {
    writeFileSync(file(p.id)+'.tmp',JSON.stringify(p),{mode:0o600});
    renameSync(file(p.id)+'.tmp',file(p.id));
    policies.set(p.id,p);
  }
  const enabled=id=>keys.list().includes(id);
  function allows(id,w) {
    if(w.settings.trust==='blocked') return false;
    if(!id) return true; // Admin inventory
    const p=get(id);
    return !p.revoked && (p.devices===null ? w.settings.trust==='trusted' : p.devices.includes(w.id));
  }
  function list() {
    return keys.list().filter(id=>id.startsWith('consumer-')).map(get);
  }
  function change(body) {
    const creating=body.action==='project-create';
    const token=creating?secret():null;
    const id=creating?consumerId(token):body.id;
    if(typeof id!=='string'||!/^consumer-[a-f0-9]{12}$/.test(id)||(!creating&&!enabled(id))) fail(404,'unknown_project');
    if(body.action==='project-revoke') {
      keys.revoke(id);
      get(id).revoked=true;
      return {id};
    }
    const before=get(id);
    const {name,devices,requests,tokens,seconds}=body;
    if(typeof name!=='string'||!name.trim()||name.length>48||/[\x00-\x1f]/.test(name)) fail(400,'invalid_name');
    if(devices===null && (creating || before.devices!==null)) fail(400,'select_devices');
    if(devices!==null && (!Array.isArray(devices)||devices.length>64||
      devices.some(d=>typeof d!=='string'||!/^[a-f0-9]{12}$/.test(d)||!enabled('device-'+d))))
      fail(400,'invalid_devices');
    const valid=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
    if(!valid(requests,0,1000000)||!valid(tokens,0,1000000000)||!valid(seconds,1,600)) fail(400,'invalid_limits');
    save({...before,name:name.trim(),devices,requests,tokens,seconds});
    if(creating) keys.grant('consumer',token);
    return {id,token};
  }
  function forgetDevice(id) {
    for(const p of list()) if(p.devices?.includes(id)) save({...p,devices:p.devices.filter(d=>d!==id)});
  }
  // Reserve the requested output ceiling up front. SSE chunks may omit usage.
  // Concurrent admissions cannot both spend the remaining daily allowance.
  function reserve(id,body) {
    const p=get(id);
    if(p.revoked || !enabled(id)) fail(401,'unauthorized');
    if(p.requests && p.usedRequests>=p.requests) fail(429,'daily_requests');
    const cap=body.max_completion_tokens??body.max_tokens;
    if(body.max_completion_tokens!==undefined && body.max_tokens!==undefined) fail(400,'ambiguous_tokens');
    if(cap!=null && (!Number.isSafeInteger(cap)||cap<1||cap>4194304)) fail(400,'invalid_tokens');
    if(p.tokens && (!cap || cap>p.tokens-p.usedTokens)) fail(429,'daily_tokens');
    save({...p,usedRequests:p.usedRequests+1,usedTokens:p.usedTokens+(cap||0)});
    return p.seconds*1000;
  }
  return {list,allows,change,reserve,forgetDevice};
}
