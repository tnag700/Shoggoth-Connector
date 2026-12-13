import { execFileSync } from 'node:child_process';
import { publicDetails } from './metadata.mjs';
import { modelPattern } from './chat.mjs';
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

// Keep the configured prefix for servers mounted under a path (e.g. /llm/v1).
export function serverAddress(input) {
  let value = String(input).trim();
  const invalid = () => Error('Укажите адрес API без логина, пароля, параметров и фрагмента, например http://127.0.0.1:8080/v1.');
  if (!value || /[?#@\\\s]/.test(value)) throw invalid();
  if (/^\d+$/.test(value)) value = '127.0.0.1:' + value;
  if (!value.includes('://')) value = 'http://' + value;
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (!['http:','https:'].includes(url.protocol) || url.port === '0') throw invalid();
  const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(url.hostname);
  if (!local && url.protocol !== 'https:') throw Error('Для внешнего сервера укажите адрес с HTTPS.');
  return url.origin + url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
}

function api(origin, apiKey, protocol) {
  const headers = protocol==='anthropic'
    ? {'anthropic-version':'2023-06-01',...(apiKey ? {'x-api-key':apiKey} : {})}
    : apiKey ? {Authorization:'Bearer '+apiKey} : {};
  const request = async (path, body) => {
    const options = body ? {method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)} : {headers};
    const r = await fetch(origin+path,{...options,redirect:'error',signal:AbortSignal.timeout(3000)});
    if (!r.ok) {
      await r.body?.cancel();
      throw Error('HTTP '+r.status);
    }
    return r.json();
  };
  return {headers,request,protocol};
}

function supportsChat(model) {
  const capabilities = model?.capabilities;
  if (Array.isArray(capabilities) && capabilities.includes('embedding') &&
      !capabilities.includes('completion') && !capabilities.includes('chat')) return false;
  const output = model?.architecture?.output_modalities;
  return !['embedding','embeddings','rerank'].includes(model?.type) &&
    (!Array.isArray(output) || !output.length || output.includes('text'));
}

export async function discover(address,apiKey,mode='auto',checkCapabilities=true) {
  const origin = serverAddress(address);
  if (!['auto','openai','ollama','anthropic'].includes(mode)) throw Error('Неизвестный протокол сервера.');
  const protocols = mode==='auto' ? ['ollama','openai','anthropic'] : [mode];
  let authFailed = false;
  for (const protocol of protocols) {
    const client = api(origin,apiKey,protocol);
    const res = await client.request(protocol==='ollama' ? '/api/tags' : '/v1/models').catch(e=>{
      if (/HTTP 40[13]/.test(e.message)) authFailed=true;
    });
    const data = protocol==='ollama' ? res?.models : res?.data;
    if (!Array.isArray(data)) continue;
    const unique = new Map();
    for (const m of data) {
      const id = protocol==='ollama' ? m?.model || m?.name : m?.id;
      if (typeof id==='string' && modelPattern.test(id) && !unique.has(id)) unique.set(id,{...m,id});
    }
    if (!unique.size) continue;
    let list = [...unique.values()].filter(supportsChat);
    // Ollama also exposes embedding-only models on its OpenAI-compatible route.
    // Probe the catalogue in small groups on selection, not on every long poll.
    if (protocol==='ollama' && checkCapabilities) {
      const chat = [];
      for (let i=0; i<list.length; i+=4) {
        const batch = list.slice(i,i+4);
        const info = await Promise.all(batch.map(m=>client.request('/api/show',{model:m.id}).catch(()=>null)));
        chat.push(...batch.filter((m,j)=>supportsChat(info[j])));
      }
      list = chat;
    }
    if (!list.length) throw Error('На сервере нет моделей для генерации текста.');
    // Some Messages proxies also accept bearer auth on their model list.
    const native = mode==='auto' && protocol==='openai' && list[0].type==='model' && ('display_name' in list[0] || 'has_more' in res);
    return {...(native ? api(origin,apiKey,'anthropic') : client),list};
  }
  throw Error(authFailed ? 'Сервер отклонил ключ API. Проверьте ключ и протокол.' :
    'Не найдены модели. Проверьте адрес сервера и формат API.');
}

export async function catalog(address,apiKey,mode) {
  return (await discover(address,apiKey,mode)).list;
}

// UI labels are independent of the gateway's engine enum. A model name or a
// GPU installation profile does not identify a server that is already running.
export function engineLabel(protocol,model,props) {
  if (protocol==='ollama') return 'Ollama';
  if (props?.basalt) return 'Basalt';
  for (const value of [props?.build_info,props?.engine,props?.server_name,model?.owned_by]) {
    if (typeof value!=='string') continue;
    const name=value.trim().split(/\s+/,1)[0].toLowerCase();
    switch (name) {
      case 'basalt': return 'Basalt';
      case 'polystrata': return 'PolyStrata';
      case 'strata': return 'Strata';
      case 'seppia': return 'Seppia';
      case 'llamacpp': case 'llama.cpp': case 'llama-server': return 'llama.cpp';
      case 'ollama': return 'Ollama';
      case 'vllm': return 'vLLM';
      case 'sglang': return 'SGLang';
      case 'lmstudio': case 'lm-studio': return 'LM Studio';
    }
  }
  return protocol==='anthropic' ? 'Anthropic Messages' : 'OpenAI-совместимый сервер';
}

export async function inspect(address, plan, forcedModel, apiKey, mode=plan?'openai':'auto', previous) {
  const origin = serverAddress(address);
  const {headers,request,list,protocol} = await discover(address,apiKey,mode,false);
  const ids = Array.isArray(forcedModel) ? forcedModel : forcedModel ? [forcedModel] : [];
  if (!ids.length && !plan && list.length > 1) throw Error('Выберите модели сервера в настройках.');
  let selected = ids.length ? ids.map(id=>list.find(m=>m.id===id)).filter(Boolean)
    : [plan ? list.find(m=>matchModel(m, plan)) : list[0]].filter(Boolean);
  if (!selected.length) return null;
  if (ids.length > 16 || new Set(ids).size !== ids.length) throw Error('Выберите от 1 до 16 разных моделей.');
  const openai = protocol==='openai', ollama = protocol==='ollama';
  const props = openai ? await request('/props').catch(() => null) : null;
  if (props?.is_sleeping && props.models_autoload === false) return null;
  const slots = openai ? await request('/slots').catch(() => null) : null;
  let queue = detectQueue(props, slots);
  if (queue.reason === 'unknown') {
    const r = await fetch(origin + '/metrics/prometheus', {
      headers, redirect:'error', signal:AbortSignal.timeout(1500)
    }).catch(() => null);
    if (r?.ok && r.headers.get('content-type')?.includes('text/plain'))
      queue = detectQueue(props, slots, await r.text().catch(() => ''));
    else await r?.body?.cancel();
  }
  const busy = Array.isArray(slots) && slots.length > 0 && slots.every(s => s?.is_processing === true);
  const active = ollama ? await request('/api/ps').catch(()=>null) : null;
  const running = new Map(Array.isArray(active?.models) ? active.models.map(m=>[m.model || m.name,m]) : []);
  const cached = previous?.metadataUntil > Date.now() && previous.models.map(m=>m.id).join()===selected.map(m=>m.id).join();
  // /api/show may include a large template. Only keep public settings and refresh at most once per minute.
  const extras = cached ? previous.extras : new Map();
  if (ollama && !cached) {
    await Promise.all(selected.map(async m=>{
      const show = await request('/api/show',{model:m.id}).catch(()=>null);
      extras.set(m.id,publicDetails(show));
    }));
  }
  selected = selected.filter(m=>supportsChat(extras.get(m.id)));
  if (!selected.length) return null;
  const model = selected[0];
  const server = ollama ? (cached ? previous.details.server : await request('/api/version').catch(()=>null)) : props;
  const reported = {...server};
  // Keep the catalogue and other users' slot contents out of the selected-model report.
  delete reported.models;
  if (Array.isArray(slots)) reported.slots = slots.filter(Boolean).map(({id,n_ctx,is_processing,state,tok_s,generated,ctx_used})=>
    ({id,n_ctx,is_processing,state,tok_s,generated,ctx_used}));
  const details = publicDetails({server:reported,models:selected.map(m=>({...m,...extras.get(m.id),
    loaded:active ? running.has(m.id) : undefined, running:running.get(m.id)}))});
  const metadataUntil = cached ? previous.metadataUntil : Date.now()+60000;
  const models = selected.map(m => {
    const metadata = extras.get(m.id)?.model_info ?? {};
    const trained = Object.entries(metadata).find(([key])=>key.endsWith('.context_length'))?.[1];
    const sizes = [running.get(m.id)?.context_length, m.meta?.n_ctx, m.max_model_len, m.context_length,
      m.max_input_tokens,m.context_window,m.max_context_length,props?.n_ctx,
      props?.default_generation_settings?.n_ctx, trained,plan?.context];
    const context = sizes.map(Number).find(n => Number.isInteger(n) && n >= 512 && n <= 4194304) ?? 8192;
    return { id:m.id, context };
  });
  return { origin, headers, protocol, details, extras, metadataUntil, model:model.id, context:models[0].context, models, busy, queue,
    displayEngine:engineLabel(protocol,model,props),
    engine: ollama ? 'Ollama' : protocol==='anthropic' ? 'Anthropic' :
      model.owned_by === 'basalt' || props?.basalt ? 'Basalt' : plan?.engine ?? 'OpenAI' };
}
