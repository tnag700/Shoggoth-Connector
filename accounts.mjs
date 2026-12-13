import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, isToken, secret } from './access.mjs';

const derive = promisify(scrypt);
const username = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validName = name => /^[a-z0-9][a-z0-9_-]{2,31}$/.test(name) && !['admin','administrator','system','con','aux','nul'].includes(name);
const inviteKey = (link,code) => Buffer.from(digest('join:' + link + ':' + code),'hex').toString('base64url');

export function issueInvite(keys) {
  const link=secret(), code=randomBytes(10).toString('hex'), until=Date.now()+86400000;
  keys.grant('invite',inviteKey(link,code),until);
  return {link,code,until};
}

export function accounts({dir,keys,fail}) {
  const day=86400000;
  const sessions=new Map(), codes=new Map(), profiles=new Map();
  const path = name => join(dir,'member-'+name+'.json');
  for(const entry of readdirSync(dir)) {
    if (!/^member-[a-z0-9_-]+\.json$/.test(entry)) continue;
    const user = JSON.parse(readFileSync(join(dir,entry),'utf8'));
    profiles.set(user.name,user);
    if (!user.suspended) for (const entry of user.desktopSessions ?? []) {
      if (entry.until>Date.now()) sessions.set(entry.hash,{name:user.name,until:entry.until});
    }
  }

  function save(user) {
    const file=path(user.name);
    writeFileSync(file+'.new',JSON.stringify(user),{mode:0o600});
    renameSync(file+'.new',file);
    profiles.set(user.name,user);
  }
  function clean() {
    for(const table of [sessions,codes])
      for(const [id,entry] of table) if(entry.until<=Date.now()) table.delete(id);
  }
  function verify(link,code) {
    if (!isToken(link) || typeof code!=='string' || !/^[0-9a-f]{20}$/.test(code))
      fail(403,'invalid_invitation');
    const key=inviteKey(link,code);
    if (!keys.allowed('invite',key)) fail(403,'invalid_invitation');
    return key;
  }
  // Scrypt is memory intensive. Bound parallel calculations on the small VPS.
  let deriving=0;
  let budget=24, refill=Date.now();
  async function passwordHash(password,salt,p=3) {
    const now=Date.now();
    budget=Math.min(24,budget+(now-refill)/2000);
    refill=now;
    if (budget<1 || deriving>=3) fail(429,'retry_later');
    budget--; deriving++;
    try { return await derive(password,salt,32,{N:32768,r:8,p,maxmem:48*1024*1024}); }
    finally { deriving--; }
  }
  async function signIn(body,register) {
    const name=username(body.name);
    if (!validName(name) || typeof body.password!=='string' || body.password.length<12 || body.password.length>256)
      fail(400,'invalid_credentials');
    if (register) verify(body.link,body.code);
    const previous=profiles.get(name);
    const salt=(!register && previous?.salt) || secret();
    const upgrade=!register && previous && !previous.kdf;
    const hash=await passwordHash(body.password,salt,upgrade?1:3);
    if (register) {
      // Recheck after the asynchronous derivation. Only one registration consumes this pair.
      const credential=verify(body.link,body.code);
      if (profiles.has(name) || existsSync(path(name))) fail(409,'name_taken');
      keys.consumeInvite(credential);
      save({name,salt,kdf:2,hash:hash.toString('hex'),created:Date.now(),devices:[],suspended:false});
    } else if (!previous || profiles.get(name)?.suspended ||
               !timingSafeEqual(hash,Buffer.from(previous.hash,'hex'))) fail(401,'login_failed');
    if(upgrade) {
      const stronger=await passwordHash(body.password,salt);
      const latest=profiles.get(name);
      if(latest.suspended) fail(401,'login_failed');
      save({...latest,kdf:2,hash:stronger.toString('hex')});
    }
    clean();
    const remember=body.remember===true;
    const token=secret(), hashId=digest(token);
    const created=Date.now(), until=created+(remember ? 30*day : 8*3600000);
    if (remember) {
      const account=profiles.get(name);
      const desktopSessions=(account.desktopSessions ?? []).filter(s=>s.until>created);
      if (desktopSessions.length>=16) fail(409,'session_limit');
      desktopSessions.push({hash:hashId,created,until});
      save({...account,desktopSessions});
    }
    sessions.set(hashId,{name,until});
    return {name,token,until};
  }
  function current(token) {
    clean();
    const hash=isToken(token) && digest(token);
    const session=sessions.get(hash);
    const user=session && profiles.get(session.name);
    if (!user || user.suspended) fail(401,'login_required');
    // Renew an active desktop session at most once per 23 days. Browser logins remain in memory.
    if (session.until-Date.now()<7*day && user.desktopSessions?.some(s=>s.hash===hash)) {
      const until=Date.now()+30*day;
      const updated={...user,desktopSessions:user.desktopSessions.map(s=>s.hash===hash ? {...s,until} : s)};
      save(updated);
      session.until=until;
      return updated;
    }
    return user;
  }
  function desktopSessionsFor(user,token) {
    const currentHash=digest(token);
    return (user.desktopSessions ?? []).filter(s=>s.until>Date.now()).map(({hash,created,until})=>
      ({id:hash.slice(0,24),created,until,current:hash===currentHash}));
  }
  function endSession(user,id) {
    const entry=user.desktopSessions?.find(s=>s.hash.slice(0,24)===id);
    if (!entry) fail(404,'unknown_session');
    save({...user,desktopSessions:user.desktopSessions.filter(s=>s!==entry)});
    sessions.delete(entry.hash);
  }
  function logout(token) {
    const user=current(token), hash=digest(token);
    if (user.desktopSessions?.some(s=>s.hash===hash)) endSession(user,hash.slice(0,24));
    else sessions.delete(hash);
  }
  function pair(user) {
    for(const [k,v] of codes) if(v.name===user.name) codes.delete(k);
    const code=secret(), until=Date.now()+600000;
    codes.set(digest(code),{name:user.name,until});
    return {code,until};
  }
  function enroll(token,device) {
    clean();
    if (!isToken(token)||!isToken(device)||device===token) fail(401,'invalid_pair_code');
    const entry=codes.get(digest(token));
    const user=entry && profiles.get(entry.name);
    if (!user || user.suspended) fail(401,'invalid_pair_code');
    const result=attach(user,device);
    codes.delete(digest(token));
    return result;
  }
  function attach(user,device,retry=false) {
    if (!isToken(device)) fail(400,'invalid_device');
    const id=digest(device).slice(0,12);
    if (keys.allowed('device',device)) {
      if (retry && user.devices.includes(id)) return {id};
      fail(409,'already_enrolled');
    }
    const live=user.devices.filter(d=>keys.list().includes('device-'+d));
    if (live.length>=16) fail(409,'device_limit');
    // A revoked key may be submitted again. The former owner must not retain
    // visibility or control when it is paired to another account.
    for (const owner of profiles.values()) {
      if (owner.name!==user.name && owner.devices.includes(id))
        save({...owner,devices:owner.devices.filter(d=>d!==id)});
    }
    save({...user,devices:[...live,id]});
    keys.grant('device',device);
    return {id};
  }
  function list() {
    const ids=new Set(keys.list());
    return [...profiles.values()].map(({name,suspended,created,devices})=>({
      name, suspended, created, devices:devices.filter(d=>ids.has('device-'+d))
    }));
  }
  function suspend(name,suspended,revoke) {
    const user=profiles.get(name);
    if (!user || typeof suspended!=='boolean') fail(400,'invalid_account');
    if (suspended) {
      for(const table of [sessions,codes])
        for(const [id,entry] of table) if(entry.name===name) table.delete(id);
      for(const id of user.devices) if(keys.list().includes('device-'+id)) revoke(id);
    }
    save({...user,suspended,desktopSessions:suspended ? [] : user.desktopSessions});
    return {ok:true};
  }
  return {signIn,current,pair,enroll,attach,list,suspend,logout,endSession,desktopSessionsFor};
}
