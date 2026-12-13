import { execFileSync } from 'node:child_process';
import { totalmem, freemem } from 'node:os';

export function hardware() {
  const csv = execFileSync('nvidia-smi', [
    '--query-gpu=index,name,memory.total,memory.free,driver_version,compute_cap',
    '--format=csv,noheader,nounits'
  ], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const cards = csv.trim().split(/\r?\n/).map(line => {
    const [index, gpu, total, free, driver, sm] = line.split(/,\s*/);
    return { index: Number(index), gpu, vramMiB: Number(total), freeMiB: Number(free),
      driver: Number.parseInt(driver), sm: Number(sm), ram: Math.round(totalmem()/2**30),
      freeRam: Math.floor(freemem()/2**30) };
  });
  return cards.sort((a,b) => b.vramMiB - a.vramMiB || b.freeMiB - a.freeMiB)[0];
}

export function profile(card) {
  // WDDM reports 16,303 MiB on the 16 GiB 5070 Ti.
  const gb = Math.round(card.vramMiB / 1024);
  if (!(gb >= 8) || !(card.sm >= 7.5)) throw Error('Для автоустановки нужна NVIDIA RTX с памятью от 8 ГБ.');
  if (gb < 16) return { engine: 'PolyStrata', family: 'inkling', quant: gb < 12 ? 'UD-Q2_K_XL' : 'UD-Q3_K_XL',
    context: gb < 12 ? 16384 : 32768, disk: gb < 12 ? 15 : 20, ram: 16, driver: 580 };
  const qwen = { family: 'qwen4-35b-a3b', ram: 32, disk: 42, driver: 580 };
  if (card.sm === 12 && /\bRTX\s+50\d\d/i.test(card.gpu))
    return { ...qwen, engine: 'Basalt', quant: 'NVFP4', context: gb >= 24 ? 131072 : 65536 };
  if (gb >= 24 && [8.6,8.9,12].includes(card.sm))
    return { ...qwen, engine: 'Seppia', quant: 'UD-IQ4_XS', context: 131072, driver: 570 };
  return { ...qwen, engine: 'Strata', quant: 'UD-IQ4_XS', context: 65536 };
}

export function matchModel(model, plan) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const id = norm(model.id);
  if (!id.includes(norm(plan.family))) return false;
  if (plan.engine === 'Basalt') return id.includes('nvfp4') || model.owned_by === 'basalt';
  return id.includes(norm(plan.quant)) || (plan.family === 'inkling' && id.includes('inkling2mini'));
}

// A waiting place is useful only when the connector can distinguish a busy
// engine from an idle one. Never probe the queue with a second paid request.
export function detectQueue(props, slots, metrics = '') {
  const slotsKnown = Array.isArray(slots) && slots.length > 0 &&
    slots.every(s => typeof s?.is_processing === 'boolean');
  if (!slotsKnown) return { limit: 0, reason: 'no_slots' };
  if (props?.supports_queue === false) return { limit: 0, reason: 'disabled' };
  const max = props?.max_queue_size ?? props?.max_queue;
  if (Number.isInteger(max)) return { limit: Math.min(8, Math.max(0, max)), reason: 'explicit' };
  if (props?.supports_queue === true) return { limit: 2, reason: 'explicit' };
  if (typeof props?.basalt?.version === 'string' && props.total_slots > 0)
    return { limit: 2, reason: 'basalt' };
  // Strata and PolyStrata expose both gauges even with an empty queue.
  // Match samples only. A help line or a missing counter is not confirmation.
  const gauge = name => new RegExp('^llamacpp:' + name + '[ \\t]+\\d+(?:\\.0+)?\\r?$','m').test(metrics);
  if (gauge('requests_processing') && gauge('requests_deferred')) return { limit: 2, reason: 'explicit' };
  return { limit: 0, reason: 'unknown' };
}

export async function inspect(port, plan, forcedModel, apiKey) {
  const origin = 'http://127.0.0.1:' + port;
  const headers = apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
  const request = async path => {
    const r = await fetch(origin + path, { headers, redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    return r.json();
  };
  const models = await request('/v1/models');
  const model = models?.data?.find(m => typeof m.id === 'string' &&
    (forcedModel ? m.id === forcedModel : matchModel(m, plan)));
  if (!model) return null;
  const props = await request('/props').catch(() => null);
  if (props?.is_sleeping && props.models_autoload === false) return null;
  const slots = await request('/slots').catch(() => null);
  let queue = detectQueue(props, slots);
  if (queue.reason === 'unknown') {
    const r = await fetch(origin + '/metrics/prometheus', {
      headers, redirect:'error', signal:AbortSignal.timeout(1500)
    }).catch(() => null);
    if (r?.ok && r.headers.get('content-type')?.includes('text/plain'))
      queue = detectQueue(props, slots, await r.text().catch(() => ''));
    else await r?.body?.cancel();
  }
  const busy = Array.isArray(slots) && slots.length > 0 && slots.every(s => s.is_processing === true);
  const ctx = model.meta?.n_ctx || model.max_model_len || model.context_length ||
    props?.n_ctx || props?.default_generation_settings?.n_ctx;
  return { origin, headers, model: model.id, context: Number(ctx) || plan.context, busy, queue,
    engine: model.owned_by === 'basalt' ? 'Basalt' : forcedModel ? 'OpenAI' : plan.engine };
}
