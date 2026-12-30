import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from '../../src/worker/connector.mjs';
import { inspect } from '../../src/worker/profiles.mjs';
import { pathToFileURL } from 'node:url';
import { secret, credentials, digest } from '../../src/gateway/access.mjs';
import assert from 'node:assert/strict';
// Pass the path to tests/parity.mjs from a built Rust gateway checkout.
const { gateway } = await import(pathToFileURL(process.argv[2]));
const engine = process.argv[3] ?? 'Basalt';
const owner = engine.toLowerCase();
const space = mkdtempDisposableSync(join(tmpdir(), 'glimmer-check-'));
const servers = [],
  ctrl = new AbortController();
async function listen(s) {
  servers.push(s);
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return 'http://127.0.0.1:' + s.address().port;
}
let running;
try {
  const model = 'glimmer';
  let proxy = engine === 'Strata' || engine === 'PolyStrata';
  let telemetry = false;
  let direct = 1,
    total = 3,
    queued = 0,
    failProbe = false,
    calls = 0;
  const waiting = new Map();
  const fake = await listen(
    createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      const reply = (v) => res.end(JSON.stringify(v));
      const running = direct + waiting.size;
      if (req.url === '/v1/models') return reply({ data: [{ id: model, owned_by: owner }] });
      if (proxy && req.url !== '/v1/chat/completions') {
        if (telemetry && req.url === '/v1/telemetry')
          return reply({ model: { id: model }, work: { active: direct + waiting.size, queued, slots_effective: 1 } });
        res.writeHead(404);
        return res.end('{}');
      }
      if (engine === 'Seppia' && req.url === '/v1/stats')
        return reply(
          failProbe
            ? {}
            : {
                model,
                queue: { running, waiting: queued, max_queue: 2 },
                batch: { max: total, current: running },
              },
        );
      if (engine !== 'Seppia' && req.url === '/props')
        return reply({
          total_slots: total,
          n_ctx: 262144,
          build_info: engine,
          basalt: engine === 'Basalt' ? { version: '0.12.0' } : undefined,
        });
      if (
        engine !== 'Basalt' &&
        engine !== 'Seppia' &&
        req.url === (engine === 'llama.cpp' ? '/metrics' : '/metrics/prometheus')
      ) {
        res.setHeader('content-type', 'text/plain');
        return res.end(
          failProbe
            ? ''
            : 'llamacpp:requests_processing ' + running + '\nllamacpp:requests_deferred ' + queued + '\n',
        );
      }
      if (engine === 'Basalt' && req.url === '/v1/status')
        return reply({
          service: 'basalt',
          model,
          loaded: true,
          loading: false,
          concurrency: { serving: total, running, queued, preempted: 0 },
        });
      if (req.url === '/slots' && !failProbe)
        return reply(Array.from({ length: total }, (_, i) => ({ id: i, is_processing: i < running })));
      if (req.url === '/v1/chat/completions') {
        calls++;
        let b = '';
        for await (const c of req) b += c;
        const tag = JSON.parse(b).messages[0].content;
        console.log('accepted', tag, 'local', direct, 'gateway before', waiting.size);
        assert.ok(direct + waiting.size < total);
        waiting.set(tag, () => {
          waiting.delete(tag);
          reply({
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: tag }, finish_reason: 'stop' }],
          });
        });
        res.on('close', () => waiting.delete(tag));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    }),
  );
  const gpu = secret(),
    api = secret(),
    keys = credentials(space.path);
  keys.grant('consumer', api);
  keys.grant('device', gpu);
  writeFileSync(
    join(space.path, 'policy-' + digest(gpu).slice(0, 12) + '.json'),
    JSON.stringify({ trust: 'trusted' }),
  );
  const base = await listen(gateway({ dir: space.path }));
  async function call(path, token = api, body, extra = {}, signal) {
    return fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...extra },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ?? AbortSignal.timeout(10000),
    });
  }
  const ctl = await (await call('/worker/control', gpu, {})).json();
  assert.equal(ctl.slotSync, 1);
  const cap = async () => await (await call('/v1/capacity')).json();
  const until = async (test) => {
    const end = performance.now() + 4900;
    let c;
    do {
      c = await cap();
      if (test(c.models[0] ?? {}, c)) return c;
      await sleep(35);
    } while (performance.now() < end);
    console.log('miss', c.models[0], Array.from(waiting.keys()));
    throw Error('timeout ' + test);
  };
  if (proxy) direct = 0;
  const check = () => inspect(fake, [model], undefined, 'openai');
  const local = await check();
  running = connect({
    base,
    key: gpu,
    local,
    slotSync: ctl.slotSync === 1,
    slotEngines: ctl.slotEngines,
    signal: ctrl.signal,
    log: console.log,
    health: async () => {
      Object.assign(local, await inspect(fake, [model], undefined, 'openai', local));
      return true;
    },
  });
  if (proxy) {
    await until((m) => m.total_slots === 1 && m.free_slots === 1 && m.phantom_slots === 0);
    const request = () => call('/v1/chat/completions', api, { model, messages: [{ role: 'user', content: 'single' }] });
    const first = request();
    await until((m) => m.free_slots === 0 && waiting.has('single'));
    assert.equal((await request()).status, 429);
    assert.equal(calls, 1);
    waiting.get('single')();
    assert.equal((await first).status, 200);
    await until((m) => m.free_slots === 1);
    telemetry = true;
    direct = 1;
    await until((m) => m.free_slots === 0);
    direct = 0;
    await until((m) => m.free_slots === 1);
    console.log('single fallback, exclusion and telemetry recovery OK');
    calls = 0;
    direct = 1;
    proxy = false;
  }
  const ready = await until((m) => m.free_slots === 2);
  assert.equal(ready.slots.length, 3);
  assert.equal(ready.models[0].phantom_slots, 2);
  assert.equal(new Set(ready.slots.map((s) => s.id)).size, 3);
  const submit = async (tag, slot, signal) => {
    const path = slot
      ? '/' + ready.models[0].path + '/slots/' + slot.id + '/chat/completions'
      : '/v1/chat/completions';
    const r = await call(
      path,
      api,
      { model, messages: [{ role: 'user', content: tag }] },
      slot ? { 'X-Shoggoth-Slot-Generation': slot.generation } : {},
      signal,
    );
    const body = await r.json();
    return [r.status, body.choices?.[0]?.message?.content ?? body.error?.message, body.accepted];
  };
  // Exact slots share one device queue. Completing one must not release its neighbour.
  const [a, b] = ready.slots.filter((s) => s.available);
  const first = submit('one', a),
    second = submit('two', b);
  await until((m) => m.free_slots === 0 && waiting.size === 2);
  assert.deepEqual(await submit('dup', a), [409, 'slot_busy', false]);
  const third = submit('three');
  await until((m) => m.queued === 1);
  waiting.get('two')();
  assert.deepEqual(await second, [200, 'two', undefined]);
  await until((m) => m.queued === 0 && waiting.has('three'));
  waiting.get('three')();
  assert.deepEqual(await third, [200, 'three', undefined]);
  assert.ok(waiting.has('one'));
  waiting.get('one')();
  assert.deepEqual(await first, [200, 'one', undefined]);
  await until((m) => m.free_slots === 2);
  direct = 3;
  let start = performance.now();
  await until((m) => m.free_slots === 0);
  console.log('detect busy', Math.round(performance.now() - start));
  direct = 0;
  start = performance.now();
  await until((m) => m.free_slots === 3);
  console.log('detect free', Math.round(performance.now() - start));
  queued = 1;
  await until((m) => m.free_slots === 0);
  queued = 0;
  await until((m) => m.free_slots === 3);
  failProbe = true;
  await until((m) => m.free_slots === 0);
  failProbe = false;
  await until((m) => m.free_slots === 3);
  const abort = new AbortController();
  const fourth = submit('cancel', null, abort.signal).catch((e) => e.name);
  const fifth = submit('keep');
  await until(() => waiting.size === 2);
  abort.abort();
  await fourth;
  await until(() => !waiting.has('cancel') && waiting.has('keep'));
  waiting.get('keep')();
  assert.deepEqual(await fifth, [200, 'keep', undefined]);
  await until((m) => m.free_slots === 3);
  // Local work can win the race after the client reads capacity.
  const stale = await cap();
  direct = 3;
  const rejection = await submit('race', stale.slots[0]);
  console.log('race', rejection);
  assert.ok([429, 409].includes(rejection[0]));
  assert.equal(calls, 5);
  direct = 0;
  total = 1;
  await until((m) => m.total_slots === 1 && m.free_slots === 1);
  assert.deepEqual(await submit('old', stale.slots[0]), [409, 'slot_changed', false]);
  console.log('ok, exactly', calls, 'calls');
} finally {
  ctrl.abort();
  await running?.catch(() => {});
  for (const srv of servers) {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
  space.remove();
}
