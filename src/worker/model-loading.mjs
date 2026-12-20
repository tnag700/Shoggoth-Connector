import {readFileSync,statSync,writeFileSync} from 'node:fs';
import {probe} from './gauges.mjs';

// Общие параметры Desktop живут в основном профиле даже у дополнительных серверов.
export function readModelTimers(path) {
  try {
    const {idleMinutes,loadTimeoutSeconds}=JSON.parse(readFileSync(path,'utf8'));
    return {idleMinutes,loadTimeoutSeconds};
  } catch (e) {
    // При первом запуске основной профиль может ещё не иметь файла настроек.
    if (e.code==='ENOENT') return {};
    return {idleMinutes:null};
  }
}

const unavailable='Нужен Basalt с одной моделью, /v1/status, /v1/load и /v1/unload.';

function matches(status,local) {
  return status?.service==='basalt' && status.auto_load===true && status.model===local.model &&
    status.models?.length===1 && status.models[0]?.id===local.model &&
    status.models[0]?.meta?.n_ctx===local.context && Number.isSafeInteger(status.started);
}

function idle(status) {
  const {activity,concurrency}=status;
  return status.loaded===true && status.loading===false && status.asleep===false &&
    activity?.in_flight===0 && Number.isSafeInteger(activity.requests) &&
    (activity.last_request_at===null || Number.isFinite(activity.last_request_at)) &&
    concurrency?.running===0 && concurrency.queued===0 && concurrency.preempted===0 &&
    Number.isInteger(concurrency.serving) && concurrency.serving>0;
}

// Desktop запускает отдельный процесс на профиль. Общая метка содержит только время
// изменения файла. Перевод системных часов не сокращает локальный монотонный отсчёт.
export function sharedIdleTimer(path) {
  let writable=false;
  return {
    touch() {
      try { writeFileSync(path,''); writable=true; }
      catch { writable=false; } // Недоступный таймер запрещает выгрузку, но не прерывает ответ.
    },
    elapsed() {
      if (!writable) return 0;
      try { return Date.now()-statSync(path).mtimeMs; }
      catch { return 0; }
    }
  };
}

export async function inspectLoadingSupport(local,signal) {
  if (!local) throw Error(unavailable);
  if (local.engine!=='Basalt' || local.protocol!=='openai' || local.models.length!==1)
    throw Error(unavailable);
  const api=await probe(local,'/openapi.json',signal);
  const status=await probe(local,'/v1/status',signal);
  if (!matches(status,local) || api?.paths?.['/v1/load']?.post?.operationId!=='loadModel' ||
      api.paths['/v1/unload']?.post?.operationId!=='unloadModel') throw Error(unavailable);
  return status;
}

// Только штатная выгрузка этого экземпляра даёт право на последующую загрузку.
// Маркер переживает перезапуск Desktop, не содержит ключей и параметров запроса.
export async function modelLoading(local,signal,{readMarker,saveMarker,notify,timer,settings=()=>({}),now=()=>performance.now()}) {
  const status=await inspectLoadingSupport(local,signal);
  const {started}=status;
  const {origin,model,context}=local;
  const marker=JSON.stringify({origin,model,context,started});
  let state, problem, lastActivity=now(), requests=status.activity?.requests, last=status.activity?.last_request_at;
  function set(next,message='') {
    if (state!==next || problem!==message) notify(next,message);
    state=next;
    problem=message;
  }
  function failed(message) {
    saveMarker('');
    set('failed',message);
  }
  if (status.loaded===false && status.loading===false && readMarker()===marker) set('loadable');
  else if (status.loaded===true && status.loading===false) {
    saveMarker('');
    set('ready');
  } else failed('Нет подтверждения штатной выгрузки. Проверьте модель в Basalt.');

  async function current(token) {
    const s=await probe(local,'/v1/status',token);
    if (!s) throw Error('Basalt не ответил на запрос состояния модели.');
    if (!matches(s,local) || s.started!==started || local.model!==model || local.context!==context)
      throw Error('Изменился экземпляр Basalt, модель или контекст. Проверьте подключение.');
    return s;
  }

  function activity() {
    lastActivity=now();
    timer?.touch();
  }

  activity();

  function idleExpired() {
    const {idleMinutes=15}=settings();
    if (!Number.isInteger(idleMinutes) || idleMinutes<1 || idleMinutes>1440) return false;
    const idleMs=idleMinutes*60000;
    return now()-lastActivity>=idleMs && (!timer || timer.elapsed()>=idleMs);
  }

  function loadTimeout(gatewayMs) {
    const {loadTimeoutSeconds}=settings();
    if (!Number.isInteger(loadTimeoutSeconds) || loadTimeoutSeconds<1 || loadTimeoutSeconds>3600)
      return gatewayMs;
    return Math.min(gatewayMs,loadTimeoutSeconds*1000);
  }

  async function canUnload(s) {
    if (!idle(s) || s.activity.requests!==requests || s.activity.last_request_at!==last) {
      activity();
      requests=s.activity?.requests;
      last=s.activity?.last_request_at;
      return false;
    }
    if (!idleExpired()) return false;
    const slots=await probe(local,'/slots',signal);
    if (!Array.isArray(slots) || slots.length!==s.concurrency.serving ||
        !slots.every(slot=>slot?.is_processing===false)) {
      activity();
      return false;
    }
    // Интервал или активность другого профиля могли измениться за время запроса /slots.
    return idleExpired();
  }

  async function command(action,token) {
    const response=await fetch(origin+'/v1/'+action,{method:'POST',redirect:'error',signal:token,
      headers:{...local.headers,'Content-Type':'application/json'},body:JSON.stringify({model})});
    if (!response.ok) {
      await response.body?.cancel();
      if (action==='unload' && response.status===409) return false;
      throw Error('Basalt /v1/'+action+' вернул HTTP '+response.status);
    }
    const result=await response.json();
    if (result.model!==model || result.status!==action+'ed') throw Error('Basalt не подтвердил /v1/'+action);
    return true;
  }

  async function prepare() {
    try {
      const s=await current(signal);
      if (s.loaded===true && s.loading===false && s.asleep===false) {
        if (state!=='ready') {
          saveMarker('');
          activity();
          set('ready');
        }
        return await canUnload(s);
      }
      if (state==='failed' && s.loaded===false && s.loading===false && readMarker()===marker)
        set('loadable');
      if (state==='ready') failed('Модель пропала из памяти без команды коннектора.');
    } catch (e) {
      activity();
      if (!signal.aborted) set('failed',e.message);
    }
    return false;
  }

  async function unload() {
    try {
      // Повторная проверка после разрешения шлюза. Basalt также атомарно отказывает при занятом движке.
      if (state!=='ready' || !await canUnload(await current(signal))) return;
      if (!await command('unload',AbortSignal.any([signal,AbortSignal.timeout(15000)]))) {
        activity();
        return;
      }
      const s=await current(signal);
      if (s.loaded!==false || s.loading!==false) throw Error('Модель осталась в памяти.');
      saveMarker(marker);
      set('loadable');
    } catch (e) {
      activity();
      if (!signal.aborted) failed(e.message);
    }
  }

  async function load(token,stopped=()=>false) {
    try {
      if (state!=='loadable' || readMarker()!==marker) throw Error('Нет разрешения на загрузку.');
      set('loading');
      const before=await current(token);
      if (stopped()) { set('loadable'); return; }
      if (before.loaded===false && before.loading===false) await command('load',token);
      const after=await current(token);
      if (after.loaded!==true || after.loading!==false || after.asleep!==false ||
          after.context?.max_positions!==context) throw Error('Basalt не подтвердил готовность модели.');
      saveMarker('');
      set('ready');
    } catch (e) {
      if (!signal.aborted) {
        const reason=token.reason?.name==='TimeoutError' ? 'Истекло время ожидания загрузки модели.' :
          'Ожидание загрузки прекращено.';
        failed(token.aborted ? reason : e.message);
      }
    } finally { activity(); }
  }
  return {get state(){return state;}, prepare, unload, load, loadTimeout, activity};
}
