import { engineLabel, publicDetails } from '../shared/metadata.mjs';
import { probe } from './gauges.mjs';
import { isStrata, processingGauges, rowCapacity, seppiaCapacity, strataCapacity, validTotal } from './engine-slots.mjs';
export { engineLabel };
import { modelPattern } from '../shared/chat.mjs';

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
  if (processingGauges(metrics)) return { limit: 2, reason: 'explicit' };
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

// Display names can be more specific than the gateway's engine enum.
export async function inspect(address, forcedModel, apiKey, mode='auto', previous) {
  const origin = serverAddress(address);
  return inspectCatalog(origin,await discover(address,apiKey,mode,false),forcedModel,previous);
}

export async function inspectCatalog(origin,catalogue,forcedModel,previous) {
  const {headers,request,list,protocol} = catalogue;
  const ids = Array.isArray(forcedModel) ? forcedModel : forcedModel ? [forcedModel] : [];
  if (!ids.length && list.length > 1) throw Error('Выберите модели сервера в настройках.');
  let selected = ids.length ? ids.map(id=>list.find(m=>m.id===id)).filter(Boolean)
    : list.slice(0,1);
  if (!selected.length) return null;
  if (ids.length > 16 || new Set(ids).size !== ids.length) throw Error('Выберите от 1 до 16 разных моделей.');
  const openai = protocol==='openai', ollama = protocol==='ollama';
  const props = openai ? await request('/props').catch(() => null) : null;
  if (props?.is_sleeping && props.models_autoload === false) return null;
  const displayEngine=engineLabel(protocol,selected[0],props);
  const seppia=displayEngine==='Seppia';
  const strata=isStrata(displayEngine);
  const byRow=displayEngine==='llama.cpp' || strata;
  const sampledAt=performance.now();
  const slots = openai && !seppia ? await request('/slots').catch(()=>undefined) : undefined;
  let queue=detectQueue(props,slots);
  const basalt=openai && (props?.basalt || selected[0]?.owned_by==='basalt');
  const total=props?.total_slots ?? (byRow ? slots?.length : undefined);
  let slotTotal=validTotal(total) ? total : undefined;
  let busy=Array.isArray(slots) && slots.length>0 && slots.every(s=>s?.is_processing===true);
  let capacity,metricsPath,stats;
  const modelUnavailable=seppia && selected[0].state!=null && selected[0].state!=='ready';
  if (seppia) {
    stats=await probe({origin,headers},'/v1/stats',AbortSignal.timeout(1200));
    const id=selected.length===1 && !modelUnavailable ? selected[0].id : undefined;
    capacity=seppiaCapacity(stats,id,previous?.slotTotal);
    slotTotal=capacity.total;
    const max=stats?.queue?.max_queue;
    if (capacity.occupied!==undefined && Number.isSafeInteger(max) && max>=0)
      queue={limit:Math.min(2,max),reason:'explicit'};
  } else if (basalt) {
    busy=!slotTotal || !Array.isArray(slots) || slots.length!==slotTotal ||
      !slots.every(s=>typeof s?.is_processing==='boolean') || busy;
  } else if (byRow || queue.reason==='unknown') {
    const path=displayEngine==='llama.cpp' ? '/metrics' : '/metrics/prometheus';
    const text=await probe({origin,headers},path,AbortSignal.timeout(1500),'text');
    const gauges=processingGauges(text);
    if (queue.reason==='unknown') queue=detectQueue(props,slots,text);
    if (byRow) {
      // If counters disappear mid-session, don't silently ignore a deferred queue.
      if (gauges || (previous?.displayEngine===displayEngine && previous.metricsPath===path))
        metricsPath=path;
      if (strata) {
        const strataMonitored=previous?.origin===origin && previous.model===selected[0].id &&
          previous.displayEngine===displayEngine && previous.strataMonitored;
        capacity=await strataCapacity({origin,headers,model:selected[0].id,slotTotal,metricsPath,strataMonitored},
          slots,gauges,AbortSignal.timeout(1500));
      } else {
        capacity=rowCapacity(slotTotal,slots,gauges,!!metricsPath);
      }
    }
  }
  const slotSample=capacity ? {capacity,at:sampledAt} : undefined;
  if (capacity) busy=capacity.free===0;
  const active = ollama ? await request('/api/ps').catch(()=>null) : null;
  const running = new Map(Array.isArray(active?.models) ? active.models.map(m=>[m.model || m.name,m]) : []);
  const cached = previous?.metadataUntil > Date.now() && previous.origin===origin &&
    previous.protocol===protocol && previous.displayEngine===displayEngine && previous.models.length===selected.length &&
    selected.every((m,i)=>previous.models[i].id===m.id && previous.details?.models?.[i]?.digest===m.digest);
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
  // Some servers advertise the loaded projector only in the native statistics endpoint.
  if (!cached && (seppia || strata)) {
    if (seppia || typeof props?.modalities?.vision!=='boolean') {
      if (!seppia) stats=await probe({origin,headers},'/metrics',AbortSignal.timeout(1200));
      const id=seppia ? stats?.model : stats?.engine?.model;
      const vision=seppia ? stats?.has_vision : stats?.engine?.images;
      const row=selected.find(m=>m.id===id);
      if (row && typeof vision==='boolean') extras.set(id,{has_vision:row.has_vision===false ? false : vision});
    }
  }
  const reported = {...server,model_count:list.length};
  // Keep the catalogue and other users' slot contents out of the selected-model report.
  delete reported.models;
  if (Array.isArray(slots)) reported.slots = slots.filter(Boolean).map(({id,n_ctx,is_processing})=>
    ({id,n_ctx,is_processing}));
  const details = publicDetails({server:reported,models:selected.map(m=>({...m,...extras.get(m.id),
    loaded:active ? running.has(m.id) : undefined, running:running.get(m.id)}))});
  const metadataUntil = cached ? previous.metadataUntil : Date.now()+60000;
  const models = selected.map(m => {
    const metadata = extras.get(m.id)?.model_info ?? {};
    const trained = Object.entries(metadata).find(([key])=>key.endsWith('.context_length'))?.[1];
    const sizes = [running.get(m.id)?.context_length, m.meta?.n_ctx, m.max_model_len, m.context_length,
      m.max_input_tokens,m.context_window,m.max_context_length,props?.n_ctx,
      props?.default_generation_settings?.n_ctx, trained];
    const context = sizes.map(Number).find(n => Number.isInteger(n) && n >= 512 && n <= 4194304) ?? 8192;
    return { id:m.id, context };
  });
  return { origin, headers, protocol, details, extras, metadataUntil, model:model.id, context:models[0].context, models, busy, queue, slotTotal, slotSample, metricsPath, modelUnavailable,
    displayEngine, strataMonitored:strata && !capacity.fallback,
    engine: ollama ? 'Ollama' : protocol==='anthropic' ? 'Anthropic' :
      model.owned_by === 'basalt' || props?.basalt ? 'Basalt' : 'OpenAI' };
}
