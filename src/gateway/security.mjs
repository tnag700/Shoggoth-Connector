import {readFileSync,existsSync,renameSync,appendFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {digest,secret} from './access.mjs';

// Audit fields come from validated IDs and fixed action names. Never persist
// request bodies, passwords, IP addresses, invitation parts or session tokens.
export function security(dir,keys,fail) {
  const events=join(dir,'security.jsonl');
  const sessions=new Map();
  const recent=existsSync(events) ? readFileSync(events,'utf8').trim().split('\n').slice(-100)
    .flatMap(row=>{try{return [JSON.parse(row)];}catch{return [];}}) : [];
  function audit(action,subject='',actor='system') {
    const row={time:Date.now(),action,subject,actor};
    if(existsSync(events) && statSync(events).size>2*1024*1024) renameSync(events,events+'.previous');
    appendFileSync(events,JSON.stringify(row)+'\n',{mode:0o600});
    recent.push(row);
    if(recent.length>100) recent.shift();
  }
  let failures=[];
  function login(key) {
    const now=Date.now();
    if(!keys.allowed('admin',key)) {
      // Limit failed audit entries without letting strangers lock out the owner.
      failures=failures.filter(t=>now-t<60000);
      if(failures.length>=5) fail(429,'retry_later');
      failures.push(now);
      audit('admin.denied');
      fail(401,'login_failed');
    }
    for(const [id,s] of sessions) if(s.until<=now) sessions.delete(id);
    const token=secret(),until=now+3600000;
    const owner=digest(key);
    sessions.set(digest(token),{owner,until});
    audit('admin.login',owner.slice(0,12));
    return {token,until};
  }
  function current(token) {
    const s=token && sessions.get(digest(token));
    if(!s || s.until<=Date.now() || !existsSync(join(dir,'admin-'+s.owner))) fail(401,'login_required');
    return s.owner.slice(0,12);
  }
  function logout(token) {sessions.delete(digest(token));}
  return {login,current,logout,audit,recent};
}
