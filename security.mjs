import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {readFileSync,existsSync,writeFileSync,renameSync,appendFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {digest,secret} from './access.mjs';

const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newFactor=()=>Array.from(randomBytes(32),b=>alphabet[b&31]).join('');
export function otp(seed,counter=Math.floor(Date.now()/30000)) {
  if(!/^[A-Z2-7]{32}$/.test(seed)) throw Error('Invalid admin factor');
  const bits=[...seed].map(c=>alphabet.indexOf(c).toString(2).padStart(5,'0')).join('');
  const key=Buffer.from(bits.match(/.{8}/g).map(x=>parseInt(x,2)));
  const msg=Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hash=createHmac('sha1',key).update(msg).digest();
  return String((hash.readUInt32BE(hash.at(-1)&15)&0x7fffffff)%1000000).padStart(6,'0');
}

// Audit fields come from validated IDs and fixed action names. Never persist
// request bodies, passwords, IP addresses, invitation parts or session tokens.
export function security(dir,keys,fail) {
  const events=join(dir,'security.jsonl'),seedFile=join(dir,'admin.totp'),lastFile=join(dir,'otp-counter');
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
  function login(key,code) {
    if(!keys.allowed('admin',key) || !existsSync(seedFile)) fail(401,'login_failed');
    const now=Date.now(), step=Math.floor(now/30000);
    failures=failures.filter(t=>now-t<60000);
    if(failures.length>=5) fail(429,'retry_later');
    const seed=readFileSync(seedFile,'utf8').trim();
    const last=existsSync(lastFile)?Number(readFileSync(lastFile,'utf8')):0;
    const match=typeof code==='string' && /^\d{6}$/.test(code) &&
      [step,step-1,step+1].find(i=>i>last && timingSafeEqual(Buffer.from(otp(seed,i)),Buffer.from(code)));
    if(!match) {
      failures.push(now);
      audit('admin.denied');
      fail(401,'login_failed');
    }
    writeFileSync(lastFile,String(match),{mode:0o600});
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
