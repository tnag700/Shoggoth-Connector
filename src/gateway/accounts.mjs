import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, isToken, secret } from './access.mjs';

const derive = promisify(scrypt);
// Version comes from the client. Never use it to authenticate or permit a feature.
export function connectorVersion(value) {
  return typeof value==='string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value) ? value : undefined;
}

const username = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validName = name => /^[a-z0-9][a-z0-9_-]{2,31}$/.test(name) && !['admin','administrator','system','con','aux','nul'].includes(name);
// Each registration gets a fresh salt, including a reused login. Expose only a
// separate fingerprint so existing profiles need no migration or password data in the UI.
const accountId = user => digest('member:'+user.salt).slice(0,24);
const inviteKey = (link,code) => Buffer.from(digest('join:' + link + ':' + code),'hex').toString('base64url');

export function issueInvite(keys) {
  const link=secret(), code=randomBytes(10).toString('hex'), until=Date.now()+86400000;
  keys.grant('invite',inviteKey(link,code),until);
  return {link,code,until};
}

export function accounts({dir,keys,fail}) {
  const day=86400000;
  const sessions=new Map(), codes=new Map(), profiles=new Map();
  // A member can copy the same key on another PC. The random per-issuance
  // nonce is in the profile, the derivation secret stays on the gateway.
  const harnessHashes=new Set();
  const seedPath=join(dir,'harness-seed');
  let seed;
  function deriveHarnessKey(user) {
    if (!seed) {
      if (!existsSync(seedPath)) writeFileSync(seedPath,randomBytes(32),{mode:0o600,flag:'wx'});
      const stored=readFileSync(seedPath);
      if (stored.length!==32) throw Error('Invalid harness seed');
      seed=stored;
    }
    return createHmac('sha256',seed).update('shoggoth:v1:'+user.salt+':'+user.harnessNonce).digest('base64url');
  }
  function allowsHarness(token) {
    return isToken(token) && harnessHashes.has(digest(token));
  }
  function harnessKey(user) {
    if (user.harnessNonce) return deriveHarnessKey(user);
    const updated={...user,harnessNonce:secret()};
    const key=deriveHarnessKey(updated);
    save(updated);
    return key;
  }
  function revokeHarnessKey(user) {
    if (user.harnessNonce) save({...user,harnessNonce:undefined});
  }

  const path = name => join(dir,'member-'+name+'.json');
  for(const entry of readdirSync(dir)) {
    if (!/^member-[a-z0-9_-]+\.json$/.test(entry)) continue;
    const user = JSON.parse(readFileSync(join(dir,entry),'utf8'));
    profiles.set(user.name,user);
    if (!user.suspended && user.harnessNonce) harnessHashes.add(digest(deriveHarnessKey(user)));
    if (!user.suspended) for (const entry of user.desktopSessions ?? []) {
      if (entry.until>Date.now()) sessions.set(entry.hash,{name:user.name,until:entry.until});
    }
  }

  function save(user) {
    const file=path(user.name);
    writeFileSync(file+'.new',JSON.stringify(user),{mode:0o600});
    renameSync(file+'.new',file);
    // Only change live permissions after the profile update has committed.
    const previous=profiles.get(user.name);
    if (previous?.harnessNonce!==user.harnessNonce) {
      if (previous?.harnessNonce) harnessHashes.delete(digest(deriveHarnessKey(previous)));
      if (user.harnessNonce && !user.suspended) harnessHashes.add(digest(deriveHarnessKey(user)));
    }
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
  function loginTarget(name,salt) {
    // Password derivation yields to admin requests, including deletion and re-registration.
    const user=profiles.get(name);
    if (!user || user.suspended || user.salt!==salt) fail(401,'login_failed');
    return user;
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
    } else {
      const user=loginTarget(name,salt);
      if (!timingSafeEqual(hash,Buffer.from(user.hash,'hex'))) fail(401,'login_failed');
      if (upgrade) {
        const stronger=await passwordHash(body.password,salt);
        const latest=loginTarget(name,salt);
        save({...latest,kdf:2,hash:stronger.toString('hex')});
      }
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
  // Only authenticated desktop heartbeats count. Browser sessions and a saved
  // login alone do not imply presence. Session revocation also removes the pulse.
  function presence(token,value,now=Date.now()) {
    const version=connectorVersion(value);
    if (!version) fail(400,'invalid_connector_version');
    const session=sessions.get(digest(token));
    if (!session || session.until<=now) fail(401,'login_required');
    session.presence={version,until:now+75000};
  }
  function onlineMembers(workers,now=Date.now()) {
    const versions=new Map();
    function add(name,version) {
      if (!name) return;
      if (!versions.has(name)) versions.set(name,new Set());
      if (version) versions.get(name).add(version);
    }
    for (const session of sessions.values()) {
      if (session.until>now && session.presence?.until>now)
        add(session.name,session.presence.version);
    }
    // A linked worker may run without an open desktop session. Old workers
    // still identify their owner but cannot tell us their connector version.
    const owners=deviceOwners();
    for (const w of workers.values()) {
      if (w.settings.trust==='trusted' && keys.deviceActive(w.hash)) add(owners.get(w.id),w.connectorVersion);
    }
    return [...versions].sort(([a],[b])=>a.localeCompare(b,'en')).map(([name,items])=>({
      name,versions:[...items].sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))
    }));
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
    if (!isToken(device) || allowsHarness(device) || keys.allowed('consumer',device)) fail(400,'invalid_device');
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
  // Only used to label live, shared servers. Avoid returning profiles or reading key files on every refresh.
  function deviceOwners() {
    const owners=new Map();
    for (const user of profiles.values()) {
      if (!user.suspended) for (const id of user.devices) owners.set(id,user.name);
    }
    return owners;
  }
  // A reused login must not inherit requests from an old OpenCode configuration.
  // This is a public routing label, not a credential. Never take it from a worker.
  function openCodeRoute(id) {
    for (const user of profiles.values()) {
      if (!user.suspended && user.devices.includes(id))
        return user.name+'~'+digest('opencode:'+accountId(user)).slice(0,16);
    }
    return null;
  }

  function list() {
    const ids=new Set(keys.list());
    return [...profiles.values()].map(user=>({
      name:user.name, accountId:accountId(user), hasHarnessKey:!!user.harnessNonce, suspended:user.suspended, created:user.created,
      devices:user.devices.filter(d=>ids.has('device-'+d))
    }));
  }
  function suspend(name,suspended,revoke,expectedId) {
    const user=profiles.get(name);
    if (!user || typeof suspended!=='boolean') fail(400,'invalid_account');
    if (expectedId!==undefined && expectedId!==accountId(user)) fail(409,'account_changed');
    if (suspended) {
      for(const table of [sessions,codes])
        for(const [id,entry] of table) if(entry.name===name) table.delete(id);
      for(const id of user.devices) if(keys.list().includes('device-'+id)) revoke(id);
    }
    save({...user,suspended,harnessNonce:suspended ? undefined : user.harnessNonce,
      desktopSessions:suspended ? [] : user.desktopSessions});
    return {ok:true};
  }
  function remove({name,accountId:expectedId,confirm},revoke) {
    if (typeof name!=='string' || confirm!==name || typeof expectedId!=='string' || !expectedId)
      fail(400,'confirmation_required');
    if (!profiles.has(name)) fail(404,'unknown_account');
    // Persist the suspension first. A failed unlink must not restore sessions on restart.
    suspend(name,true,revoke,expectedId);
    unlinkSync(path(name));
    profiles.delete(name);
    return {ok:true};
  }
  return {signIn,current,presence,onlineMembers,pair,enroll,attach,openCodeRoute,list,suspend,remove,logout,endSession,desktopSessionsFor,
    allowsHarness,harnessKey,revokeHarnessKey,deviceOwners};
}
