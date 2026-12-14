import { gatewayUrl, home } from '../src/worker/connector.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const key = readFileSync(join(home, 'private', 'consumer.txt'), 'utf8').trim();
const response = await fetch(gatewayUrl + '/v1/capacity', { headers: { Authorization: 'Bearer ' + key },
  redirect: 'error', signal: AbortSignal.timeout(8000) });
if (!response.ok) throw Error('HTTP ' + response.status);
const { slots, models } = await response.json();
if (!slots.length) console.log('Нет подключённых серверов.');
for (const m of models) {
  console.log(m.id + ' · свободно ' + m.free_slots + '/' + m.total_slots + ' · контекст ' + m.n_ctx);
  if (m.admission_slots !== undefined)
    console.log('В очереди ' + m.queued + '/' + m.phantom_slots + ' · приём всего ' + m.admission_slots);
  console.log(gatewayUrl + '/' + m.path);
}
for (const s of slots)
  console.log([s.available ? 'Свободно' : 'Занято', s.engine, s.models?.map(m=>m.id).join(', ') || s.model, s.description, s.id].filter(Boolean).join(' · '));
