import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const secret = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const isToken = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);

// Older versions stored scoped and shared grants under the same consumer- prefix.
// Retire scoped grants before serving requests so they cannot inherit the shared pool.
export function retireScopedKeys(dir) {
  for (const name of readdirSync(dir)) {
    const grant = /^(consumer-[a-f0-9]{12})[a-f0-9]{52}$/.exec(name);
    if (!grant) continue;
    const policy = join(dir, 'project-' + grant[1] + '.json');
    if (!existsSync(policy)) continue;
    const {devices} = JSON.parse(readFileSync(policy, 'utf8'));
    if (devices !== null) renameSync(join(dir, name), join(dir, 'retired-' + name));
  }
}

export function credentials(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (kind, token) => join(dir, kind + '-' + digest(token));
  function allowed(kind, token) {
    if (!isToken(token)) return false;
    try {
      return Number(readFileSync(file(kind, token), 'utf8')) > Date.now();
    } catch { return false; }
  }
  function grant(kind, token, until = Number.MAX_SAFE_INTEGER) {
    writeFileSync(file(kind, token), String(until), { mode: 0o600, flag: 'wx' });
  }
  function consumeInvite(invite) {
    if (!allowed('invite',invite)) throw Error('Expired invitation');
    unlinkSync(file('invite', invite));
  }
  function records() {
    return readdirSync(dir).filter(name => /^(device|consumer|invite|admin)-[a-f0-9]{64}$/.test(name))
      .map(name => ({ id: name.slice(0, name.indexOf('-') + 13),
        until: Number(readFileSync(join(dir,name),'utf8')) }));
  }
  const list = () => records().map(r => r.id);
  function revoke(id) {
    if (!/^(device|consumer|invite|admin)-[a-f0-9]{12}$/.test(id)) throw Error('Invalid credential ID');
    const names = readdirSync(dir).filter(name => name.startsWith(id));
    if (names.length !== 1) throw Error('Unknown or ambiguous ID');
    unlinkSync(join(dir, names[0]));
  }
  const deviceActive = hash => existsSync(join(dir, 'device-' + hash));
  return { allowed, grant, consumeInvite, records, list, revoke, deviceActive };
}
