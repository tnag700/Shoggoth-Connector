import { Readable } from 'node:stream';
import { json as readJson } from 'node:stream/consumers';
import { isBasaltModel, inspectLoadingSupport, modelLoading, readIdleMinutes, sharedIdleTimer } from './model-loading.mjs';
import { gauges } from './gauges.mjs';
import { readCapacity, unreserved } from './engine-slots.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { inspect, inspectCatalog, discover, serverAddress, engineLabel } from './profiles.mjs';
import { chatResponse } from './providers.mjs';
import { chatError, engineField } from '../shared/chat.mjs';

export const gatewayUrl = 'https://cyberkolkhoz.2-26-19-137.sslip.io/gpu';
export const home = join(process.env.LOCALAPPDATA || '.', 'ShoggothGateway');
// Desktop passes its running assembly version. Standalone packaged workers use the build stamp.
const stamp=new URL('./version.txt',import.meta.url);
const connectorVersion=process.env.SHOGGOTH_CONNECTOR_VERSION ||
  (existsSync(stamp) ? readFileSync(stamp,'utf8').trim() : undefined);
const profileId=process.env.SHOGGOTH_PROFILE || '';
if (profileId && !/^[0-9a-f]{32}$/.test(profileId)) throw Error('Неверный профиль сервера.');
const storage=profileId ? join(home,'private','servers',profileId) : join(home,'private');
const file = name => join(storage,name);
const read = name => existsSync(file(name)) ? readFileSync(file(name),'utf8').trim() : '';
// Use the Windows user context shared with the desktop application. Pass
// key material over private pipes, never in arguments or environment variables.
function protect(bytes,action) {
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const script="$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "+
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); "+
    "$result=[Security.Cryptography.ProtectedData]::"+action+"($bytes,$null,'CurrentUser'); "+
    "[Console]::Write([Convert]::ToBase64String($result))";
  try {
    return Buffer.from(execFileSync(shell,['-NoProfile','-NonInteractive','-Command',script],
      {windowsHide:true,input:bytes.toString('base64'),encoding:'utf8',stdio:['pipe','pipe','pipe']}),'base64');
  } catch {throw Error('Не удалось прочитать или сохранить ключ Windows. Проверьте профиль пользователя.');}
}
function saveSecret(name,value) {
  writeFileSync(file(name+'.dpapi'),protect(Buffer.from(value),'Protect'),{flag:'wx'});
}
function loadSecret(name) {
  const path=file(name+'.dpapi'),legacy=read(name+'.txt');
  if(legacy && !existsSync(path)) saveSecret(name,legacy);
  if(!existsSync(path)) return '';
  const value=protect(readFileSync(path),'Unprotect').toString();
  if(legacy && legacy!==value) throw Error('Ключ прежней установки изменился.');
  if(legacy) remove(name+'.txt');
  return value;
}
const remove = name => { if (existsSync(file(name))) unlinkSync(file(name)); };
const bearer = key => ({ Authorization: 'Bearer ' + key });
const json = { 'Content-Type': 'application/json' };

function privateDirectory() {
  const dir = storage;
  mkdirSync(dir, { recursive:true });
  const system = join(process.env.SystemRoot, 'System32');
  const user = execFileSync(join(system,'whoami.exe'), ['/user','/fo','csv','/nh'], {windowsHide:true});
  const sid = user.toString().match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (!sid) throw Error('Не удалось определить учётную запись Windows.');
  execFileSync(join(system, 'icacls.exe'), [dir, '/inheritance:r', '/grant:r',
    '*' + sid + ':(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], {windowsHide:true});
}

async function exchange(base, route, key, payload, signal) {
  const res = await fetch(base + route, {
    method: 'POST', headers: { ...bearer(key), ...json }, body: JSON.stringify(payload),
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(16000)])
  });
  if (!res.ok) throw Object.assign(Error('Шлюз вернул HTTP ' + res.status), { status: res.status });
  return res.json();
}

async function ask(text) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await input.question(text)).trim(); }
  finally { input.close(); }
}

async function pair(signal) {
  const previous=loadSecret('device');
  if (previous) return previous;
  console.log('Сервер будет обрабатывать текст, изображения и вызовы инструментов участников шлюза. Входящие порты не нужны.');
  const invite = await ask('Вставьте код устройства из кабинета участника и нажмите Enter: ');
  if (!/^[\w-]{43}$/.test(invite)) throw Error('Неверный формат приглашения.');
  const key = randomBytes(32).toString('base64url');
  await exchange(gatewayUrl, '/enroll', invite, { device: key }, signal);
  saveSecret('device',key);
  return key;
}

// Some APIs return the entire prompt in error.message. Keep only a structured field,
// and bound diagnostic reads so a broken error response cannot occupy a slot indefinitely.
async function rejectedField(response) {
  if (!response.body) return;
  const reader=response.body.getReader();
  const timer=setTimeout(()=>reader.cancel().catch(()=>{}),1000);
  try {
    let size=0;
    const chunks=[];
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.length;
      if (size>65536) return;
      chunks.push(value);
    }
    return engineField(JSON.parse(Buffer.concat(chunks).toString()).error?.param);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(()=>{});
  }
}

// The trace label is independent of the job lease. Never print request or response data.
function traceLabel(offer) {
  return typeof offer.requestId==='string' && /^[a-f0-9]{12}$/.test(offer.requestId) ? offer.requestId : '';
}

function desktopEvent(reason,code=0,duration,requestId='') {
  const ms=Number.isFinite(duration) ? Math.min(86400000,Math.max(0,Math.round(duration))) : '';
  const status=Number.isInteger(code) && code>=100 && code<=599 ? code : 0;
  console.log(['@event',process.env.SHOGGOTH_WORKER_INSTANCE,reason,status,ms,requestId].join(':'));
}

export function gatewayFailure(e) {
  if (Number.isInteger(e.status)) return 'gateway_http';
  if (e.name==='TimeoutError') return 'gateway_timeout';
  if (e instanceof SyntaxError) return 'gateway_invalid';
  const code=e.cause?.code ?? e.code;
  if (code==='ECONNREFUSED') return 'gateway_refused';
  if (code==='ENOTFOUND' || code==='EAI_AGAIN') return 'gateway_dns';
  if (code==='ETIMEDOUT' || code==='UND_ERR_CONNECT_TIMEOUT') return 'gateway_timeout';
  if (/CERT|TLS|SSL/.test(code)) return 'gateway_tls';
  return 'gateway_network';
}

async function generate(base, key, local, job, signal, progress, admit) {
  // The poll only carries an offer on new gateways. While downloading, the
  // normal running loop owns the lease, including cancellation and shutdown.
  const timings={};
  if (job.download===true) {
    const started=performance.now();
    const transfer=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
    const response=await fetch(base+'/worker/job',{
      method:'POST',redirect:'error',signal:transfer,
      headers:{...bearer(key),'X-Job-Id':job.id}
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(Error('Загрузка задания, HTTP '+response.status),{status:response.status});
    }
    // Bind cancellation to the body reader as well. After fetch resolves,
    // a stalled body can outlive the request's internal abort listener.
    let body;
    try {
      body=await readJson(Readable.fromWeb(response.body,{signal:transfer}));
    } catch (error) {
      // The parser's SyntaxError can quote part of the private request.
      if (error instanceof SyntaxError) throw Error('Шлюз вернул повреждённое задание');
      throw error;
    }
    transfer.throwIfAborted();
    if (body?.id!==job.id || body.request?.model!==job.model)
      throw Error('Задание не соответствует предложению шлюза');
    job=body;
    timings['X-Job-Download-Ms']=String(Math.round(performance.now()-started));
  }
  let response;
  let invalid=false;
  progress('job_engine');
  try {
    const enabled = local.models?.some(m => m.id === job.request?.model) ?? job.request?.model === local.model;
    invalid=!!chatError(job.request) || !enabled;
    if (invalid) throw Error('Запрос отклонён');
    const started=performance.now();
    if (admit && !await admit()) {
      // The body has already been delivered. Do not retry on another worker.
      response=new Response(null,{status:429});
    } else {
      response = await chatResponse(local,job.request,signal);
    }
    timings['X-Engine-Headers-Ms']=String(Math.round(performance.now()-started));
    const kind = job.request.stream ? 'text/event-stream' : 'application/json';
    if (response.ok && !response.headers.get('content-type')?.includes(kind)) {
      await response.body?.cancel();
      response = null;
    }
  } catch (e) { if (signal.aborted) throw e; }
  const field=response?.status===400 ? await rejectedField(response) : undefined;
  if (response && !response.ok && response.status!==400) await response.body?.cancel();
  const status = response?.status || 502;
  progress('job_upload');
  const result = await fetch(base + '/worker/result', {
    method: 'POST', redirect: 'error', signal, duplex: 'half',
    headers: { ...bearer(key), ...timings, 'X-Job-Id': job.id, 'X-Engine-Status': String(status),
      ...(field ? {'X-Engine-Field':field} : {}) },
    body: status === 200 ? response.body : ''
  });
  await result.body?.cancel();
  if (invalid) throw Object.assign(Error('Запрос отклонён'),{reason:'job_invalid'});
  if (status!==200) throw Object.assign(Error('Ошибка движка'),{reason:'job_engine_failed',status:response?.status});
  if (!result.ok) throw Object.assign(Error('Ошибка передачи результата'),{status:result.status});
}

// The desktop can disappear while a response is still in flight. A write to its
// closed pipe must not tear down the model stream or leave a stale PID file.
export function watchDesktopPipe(stream,detach) {
  stream.on('error',error=>{
    if (error.code!=='EPIPE' && error.code!=='ERR_STREAM_DESTROYED') throw error;
    detach();
  });
}

async function loadForJob(lifecycle,offer,poll,signal,draining) {
  const heartbeat={loadId:offer.loadId,loadState:'loading',busy:true};
  const ack=await poll({...heartbeat,confirmLoad:true});
  if (!ack.startLoad || signal.aborted || draining()) return;
  const abort=new AbortController();
  const timeout=ack.loadTimeoutMs ?? 180000;
  if (!Number.isSafeInteger(timeout) || timeout<=0) return;
  const token=AbortSignal.any([signal,abort.signal,AbortSignal.timeout(Math.min(timeout,2147483647))]);
  const done=lifecycle.load(token,draining,traceLabel(offer));
  try {
    while (await Promise.race([done.then(()=>false),sleep(1200,true)])) {
      if (token.aborted || draining()) break;
      const status=await poll(heartbeat);
      if (status.cancel || status.paused) break;
    }
  } finally {
    abort.abort();
    await done;
  }
}

// Недоступность необязательного API не должна мешать просмотру каталога.
async function loadingModel(local) {
  if (!isBasaltModel(local)) return undefined;
  const status=await inspectLoadingSupport(local,AbortSignal.timeout(5000)).catch(()=>null);
  return status ? local.model : undefined;
}

export async function connect({ base, key, local, signal, lifecycle, slotSync=false, slotEngines=[], log = console.log, health, shareHardware = () => false,
    draining = () => false, reason = () => 'stop', instance=randomBytes(16).toString('hex'), update = () => undefined,
    diagnostic = () => {}, connected = () => {} }) {
  let pollSequence=0;
  const leave=(cause,token)=>exchange(base,'/worker/leave',key,{instance,reason:cause,update:update()},token);
  let misses=0, reportLoadFailure=false;
  let lastDetails, refreshDetailsAt = 0;
  const samples=gauges(local,signal);
  const jobs=new Map();
  let declined;
  let retry = 1000, online = false;
  // Serialize only the final check. Downloads and generation remain parallel.
  let checking=Promise.resolve();
  function admit(task) {
    const next=checking.then(async()=>{
      const snapshot=await readCapacity(local,task.signal);
      task.signal.throwIfAborted();
      const others=new Map(jobs);
      others.delete(task.id);
      if (!unreserved(snapshot,others)) return false;
      task.beforeStart=snapshot;
      return true;
    });
    checking=next.catch(()=>{});
    return next;
  }
  let hasPolled=false;
  let previousFailure;
  let lastPoll=0, engineLostAt=0;
  try {
    // Finish a job even if it arrived from an outstanding long poll during restart.
    // Heartbeats and cancellation remain active until its result reaches the gateway.
    while (!signal.aborted && (jobs.size || !draining())) {
      try {
        const running=jobs.size>0;
        if (running) lifecycle?.activity();
        const idleUnload=!running && lifecycle && !reportLoadFailure ? await lifecycle.prepare() : false;
        if (!running && (!lifecycle || lifecycle.state==='ready') && health && !await health()) {
          // Withhold new polls during confirmation. A single slow /models need not evict the worker.
          if (online && ++misses<3) {
            await sleep(1000,undefined,{signal});
            continue;
          }
          if (online) {
            engineLostAt=Date.now();
            await leave('engine_unavailable',signal);
          }
          online = false;
          throw Object.assign(Error('Локальная модель недоступна'),{engineOffline:true});
        }
        misses=0;
        if (signal.aborted || (!running && draining())) break;
        const current=jobs.values().next().value;
        const supported=local.engine==='Basalt' ||
          (local.engine==='OpenAI' && Array.isArray(slotEngines) && slotEngines.includes(local.displayEngine));
        const sync=slotSync && supported && local.protocol==='openai' &&
          (!lifecycle || lifecycle.state==='ready');
        let slotReport;
        if (sync) {
          // Reuse only the immediately preceding health probe. Admission always probes again.
          const sample=local.slotSample;
          local.slotSample=undefined;
          const snapshot=!running && sample && performance.now()-sample.at<500
            ? sample.capacity : await readCapacity(local,signal);
          const free=draining() ? 0 : unreserved(snapshot,jobs);
          slotReport={total:snapshot.total,free,active:[...jobs.keys()],declined};
        }
        const details = JSON.stringify(local.details);
        const publish = !online || details!==lastDetails || Date.now() >= refreshDetailsAt;
        const poll = fields => exchange(base, '/worker/poll', key,
          { instance, pollSequence:++pollSequence, model:local.model, context:local.context, engine:local.engine,
            protocol:local.protocol, engineName:local.displayEngine, connectorVersion, chatParts:1, jobDownload:1, diagnostics:2, details:publish ? local.details : undefined,
            models:local.models?.length > 1 || local.models?.[0]?.description ? local.models : undefined,
            description:local.description,
            ...samples(jobs.size===1 ? current : undefined,shareHardware()),
            busy:local.busy, running:sync ? undefined : current?.id, queue:local.queue, ...fields,
            ...(sync ? {slotReport,busy:slotReport.free===0} : {}) }, signal);
        const job=await poll(lifecycle ? {loadState:lifecycle.state,idleUnload,
          busy:lifecycle.state!=='ready' || local.busy} : {});
        if (job.failed || job.paused) reportLoadFailure=false;
        if (sync && !job.retry) declined=undefined;
        for (const id of job.cancelIds??[]) jobs.get(id)?.abort.abort();
        if (publish) { lastDetails=details; refreshDetailsAt=Date.now()+30000; }
        retry = 1000;
        // Ignore duplicate poll responses. Only confirm recovery after a real gateway reply.
        if (!job.retry) {
          previousFailure=undefined;
          const now=Date.now();
          if (!lastPoll) connected('online',now);
          else if (engineLostAt) connected('engine_unavailable',engineLostAt);
          // A long gap is evidence of missed polls, not proof of a crash.
          else if (now-lastPoll>25000) connected('offline',lastPoll+25000);
          engineLostAt=0;
          lastPoll=now;
        }
        if (!online) log('Подключено. Доступность и очередь — Control.cmd. Выход — Ctrl+C или Stop.cmd.');
        online = true;
        hasPolled=true;
        if (!sync && current) {
          if (job.cancel) current.abort.abort();
          await Promise.race([current.done, sleep(1200)]);
        } else if (job.unload && !jobs.size && idleUnload && !draining()) {
          await lifecycle.unload();
        } else if (job.loadId && job.model===local.model && lifecycle?.state==='loadable' && !draining()) {
          try { await loadForJob(lifecycle,job,poll,signal,draining); }
          finally {
            // Basalt может закончить загрузку уже после истечения срока ожидания.
            // Сначала освобождаем резерв на шлюзе, затем снова проверяем готовность.
            reportLoadFailure=lifecycle.state==='failed';
          }
        } else if (job.busy || job.paused || job.failed) {
          await sleep(1800, undefined, { signal });
        } else if (job.id && (!lifecycle || lifecycle.state==='ready')) {
          if (jobs.has(job.id)) continue;
          if (sync && job.download===true) {
            // The previous long poll can predate an independent local request.
            const fresh=await readCapacity(local,signal);
            if (draining() || !unreserved(fresh,jobs)) {
              declined=job.id;
              continue;
            }
          }
          const abort = new AbortController();
          const jobSignal = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(605000)]);
          const started=performance.now();
          const label=traceLabel(job);
          let failure='job_download_failed';
          function progress(stage) {
            failure=stage+'_failed';
            diagnostic(stage,0,performance.now()-started,label);
          }
          diagnostic('job_start',0,undefined,label);
          log('Слот занят.');
          const task={id:job.id,model:job.download ? job.model : job.request.model,signal:jobSignal,abort,pending:true};
          jobs.set(task.id,task);
          task.done = generate(base,key,local,job,jobSignal,progress,sync ? ()=>admit(task) : undefined)
            .then(()=>diagnostic('job_ok',0,performance.now()-started,label))
            .catch(e => {
              const timeout=jobSignal.reason?.name==='TimeoutError' || e.name==='TimeoutError';
              const reason=timeout ? 'job_timeout' : jobSignal.aborted ? 'job_cancelled' : e.reason ?? failure;
              diagnostic(reason,e.status,performance.now()-started,label);
              if (!jobSignal.aborted) log('Не удалось выполнить задание · '+reason);
            })
            .finally(() => {
              abort.abort();
              jobs.delete(task.id);
              // If a concurrent generation ended between two samples the new
              // request can be visible without increasing the busy count.
              if (!task.pending) {
                for (const other of jobs.values()) {
                  if (other.beforeStart?.occupied>0) other.beforeStart.occupied--;
                }
              }
              lifecycle?.activity();
              log('Слот свободен.');
            });
        } else if (job.retry) {
          throw Error('Это устройство уже подключено.');
        }
      } catch (e) {
        if (signal.aborted) break;
        const failure=gatewayFailure(e);
        const signature=failure+':'+(e.status ?? 0);
        if (!e.engineOffline && signature!==previousFailure) {
          diagnostic(failure,e.status);
          previousFailure=signature;
        }
        if (e.status === 401) throw Object.assign(Error('Доступ отозван. Получите код устройства в кабинете и заново привяжите сервер.'),{exitCode:77});
        if (e.status === 400) throw Object.assign(Error('Шлюз не принял описание модели.'),{exitCode:78});
        log((e.engineOffline?'Локальная модель недоступна':gatewayFailure(e))+' · повтор через '+retry/1000+' с.');
        await sleep(retry, undefined, { signal }).catch(() => {});
        retry = Math.min(30000, retry * 2);
      }
    }
  } finally {
    for (const task of jobs.values()) task.abort.abort();
    // Even after engine_unavailable the gateway may be holding an unsent job.
    if (hasPolled) await leave(reason(),AbortSignal.timeout(3000)).catch(()=>{});
  }
}

function printState(s) {
  const status = s.localPaused ? 'Пауза участника' : s.paused ? 'Пауза администратора' :
    !s.online ? 'Нет связи с коннектором' : s.busy ? 'Занят' : 'Свободен';
  console.log('\n  ' + (s.alias || s.info?.model || 'Ваш сервер') + '  ·  ' + status);
  console.log('  Приём новых задач: ' + (s.localPaused ? 'выключен' : 'разрешён участником'));
  if (s.paused) console.log('  Администратор приостановил выдачу задач.');
  if (!s.online) console.log('  Для подключения запустите Start.cmd.');
  console.log('  Очередь: ' + (s.noQueue ? 'выключена' : 'авто') + '  ·  мест сейчас: ' + s.phantom);
  if (s.info && !s.info.queue.limit) console.log('  Движок не подтвердил возможность ожидания.');
  if (s.inFlight && !s.accepting) console.log('  Текущая генерация завершится штатно.');
}

async function controls(action) {
  const key = loadSecret('device');
  if (!key) throw Error('Сначала зарегистрируйте коннектор через Start.cmd.');
  const change = patch => exchange(gatewayUrl,'/worker/control',key,patch,AbortSignal.timeout(12000));
  let state = await change({});
  if (action === 'toggle') {
    printState(await change({localPaused:!state.localPaused}));
    return;
  }
  const menu = createInterface({input:process.stdin,output:process.stdout});
  try {
    for (;;) {
      printState(state);
      console.log('\n  1  ' + (state.localPaused ? 'Разрешить приём задач' : 'Поставить сервер на паузу'));
      console.log('  2  ' + (state.noQueue ? 'Включить автоопределение очереди' : 'Выключить очередь'));
      console.log('  3  Обновить     0  Закрыть меню');
      const option = (await menu.question('\n  Выберите действие: ')).trim();
      if (option === '0') return;
      state = await change(option==='1' ? {localPaused:!state.localPaused} :
        option==='2' ? {noQueue:!state.noQueue} : {});
    }
  } finally { menu.close(); }
}

async function localServers() {
  const ports = [11434,1234,19281,8081,8080,8003];
  const found = await Promise.all(ports.map(async port=>{
    try {
      const {protocol,list} = await discover(port);
      return {address:serverAddress(port),protocol,engine:engineLabel(protocol,list[0]),models:list.map(m=>m.id)};
    } catch { return null; }
  }));
  return found.filter(Boolean);
}

async function main() {
  const action = process.argv[2] || 'start';
  let drain=false, cause='stop', updateState=process.env.SHOGGOTH_UPDATE_STATE;
  if (action==='desktop') {
    const detach=()=>{ if (!drain) { cause='desktop_lost'; drain=true; } };
    watchDesktopPipe(process.stdout,detach);
    watchDesktopPipe(process.stderr,detach);
    process.stdin.once('end',detach);
  }
  if (action === 'scan') return console.log(JSON.stringify(await localServers()));
  if (action === 'toggle' || action === 'control') return controls(action);
  if (action === 'stop') {
    if (!read('running.pid')) return console.log('Коннектор не запущен.');
    writeFileSync(file('stop'), '');
    console.log('Передана команда на отключение коннектора.');
    return;
  }
  // Settings can be saved before the first server is configured.
  if (action === 'info') privateDirectory();
  const address = process.env.GPU_SERVER || process.env.GPU_PORT;
  const mode = process.env.GPU_PROTOCOL || 'auto';
  const description = process.env.GPU_DESCRIPTION?.trim();
  if (description && (description.length > 200 || /[\x00-\x1f\x7f]/.test(description)))
    throw Error('Введите описание в одну строку до 200 символов.');
  if (action === 'catalog') {
    // Desktop sends the draft key via stdin. Never write it to arguments, logs or disk.
    let key = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) key += chunk;
    if (process.env.SHOGGOTH_CHECK_UNLOAD) {
      const local=await inspect(address, [process.env.SHOGGOTH_CHECK_UNLOAD],key.trim(),mode);
      await inspectLoadingSupport(local,AbortSignal.timeout(5000));
      console.log(JSON.stringify({protocol:local.protocol,models:[local.model]}));
      return;
    }
    const catalogue=await discover(address || '',key.trim(),mode);
    const {list,protocol}=catalogue;
    const local=protocol==='openai' && list.length===1
      ? await inspectCatalog(serverAddress(address),catalogue,[list[0].id]).catch(()=>null) : null;
    console.log(JSON.stringify({protocol,models:list.map(m=>m.id),loadingModel:await loadingModel(local)}));
    return;
  }
  if (!address) {
    // A detected server is a suggestion, never permission to publish it.
    if (action === 'info') {
      console.log(JSON.stringify({needsServer:true,suggestion:(await localServers())[0],
        engine:'',models:[],origin:'',context:0,queue:0}));
      return;
    }
    if (action === 'plan') {
      const found = await localServers();
      for (const server of found) console.log([server.engine,server.address,server.models.join(', ')].join(' · '));
      if (!found.length) console.log('Локальные серверы без ключа не найдены. Проверьте адрес и ключ API в настройках.');
      return;
    }
    throw Error('Укажите адрес работающего сервера в настройках или через GPU_SERVER.');
  }

  const origin = serverAddress(address);
  const selected = process.env.GPU_MODELS ? JSON.parse(process.env.GPU_MODELS) : process.env.GPU_MODEL;
  if (process.env.GPU_MODELS && !Array.isArray(selected)) throw Error('Ожидается список моделей.');
  // Never reuse a saved API key for another host, path or port.
  const saved = JSON.parse(read('ui.json') || '{}');
  const target = saved.server || saved.port;
  let apiKey;
  if (target && serverAddress(target)===origin) apiKey=loadSecret('engine-key');
  else if (!target && !process.env.GPU_SERVER && /^\d+$/.test(address)) apiKey=loadSecret('engine-key');
  const local = await inspect(address,selected,apiKey,mode);
  if (!local) throw Error('Выбранных моделей нет на сервере. Обновите список в настройках.');
  const models = local.models.map(m=>m.id);
  if (action === 'info') {
    console.log(JSON.stringify({ engine:local.displayEngine, models, origin, loadingModel:await loadingModel(local),
      context:Math.min(...local.models.map(m=>m.context)), queue:local.queue.limit }));
    return;
  }
  if (action!=='desktop') {
    console.log('Найдено: ' + origin + ' · ' + models.join(', '));
    console.log('Очередь: ' + (local.queue.limit ? 'поддерживается, до ' + local.queue.limit + ' мест' : 'не подтверждена'));
  }
  if (action === 'plan') return;
  privateDirectory();
  const last = Number(read('running.pid'));
  if (last > 0) {
    let alive = true;
    try { process.kill(last, 0); } catch { alive = false; }
    if (alive && action === 'desktop') throw Error('Коннектор уже запущен.');
    if (alive) return controls('control');
    remove('running.pid');
  }
  writeFileSync(file('running.pid'), String(process.pid), { flag: 'wx' });
  remove('stop');
  const stop = new AbortController();
  const watch = setInterval(() => { if (existsSync(file('stop'))) stop.abort(); }, 500);
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());
  try {
    if (action === 'reset') {remove('device.dpapi');remove('device.txt');}
    if (action === 'desktop' && !existsSync(file('device.dpapi'))) throw Error('Подключите устройство через личный кабинет.');
    const key = await pair(stop.signal);
    local.description = description;
    const allowed = selected?.length ? selected : [local.model];
    let lifecycle;
    const check = async () => {
      const now = await inspect(address, allowed, apiKey,local.protocol,local).catch(() => null);
      if (!now) return false;
      // Desktop atomically replaces this profile's settings. Refresh only public notes between
      // jobs, never the address, credentials or selection of models on a running connection.
      if (action==='desktop') {
        const settings=JSON.parse(read('ui.json') || '{}');
        const notes=settings.server===address ? settings.modelDescriptions : null;
        local.description=settings.server===address ? settings.description : undefined;
        for (const model of now.models) {
          if (notes && Object.hasOwn(notes,model.id)) model.description=notes[model.id];
        }
      }
      if (lifecycle && !isBasaltModel(now)) return false;
      Object.assign(local,now);
      return true;
    };
    const state = await exchange(gatewayUrl,'/worker/control',key,{},stop.signal).catch(() => null);
    if (state?.localPaused || state?.paused) console.log('Сервер на паузе. Настройки — Control.cmd.');
    if (action==='desktop' && !isBasaltModel(local)) {
      // Прежняя выгрузка не даёт разрешения загрузить модель на другом движке.
      remove('unloaded.json');
    } else if (action==='desktop' && saved.idleUnload===true) {
      if (!state) throw Error('Не удалось проверить поддержку загрузки на шлюзе.');
      if (state?.modelLoading!==1 || saved.server!==address || selected?.length!==1 ||
          saved.models?.length!==1 || saved.models[0]!==local.model)
        throw Object.assign(Error('Проверьте выбранную модель и поддержку загрузки на шлюзе.'),{exitCode:78});
      lifecycle=await modelLoading(local,stop.signal,{
        timer:sharedIdleTimer(join(home,'private','idle.activity')),
        getIdleMinutes:()=>readIdleMinutes(join(home,'private','ui.json')),
        readMarker:()=>read('unloaded.json'),
        saveMarker:value=>value ? writeFileSync(file('unloaded.json'),value) : remove('unloaded.json'),
        diagnostic:desktopEvent,
        notify:state=>console.log('@model:'+process.env.SHOGGOTH_WORKER_INSTANCE+':'+state+':')
      }).catch(e=>{ throw Object.assign(e,{exitCode:78}); });
    }
    function shareHardware() {
      if (action!=='desktop') return false;
      try {
        const profile=JSON.parse(read('ui.json') || '{}');
        return profile.server===address && profile.shareHardware===true;
      } catch { return false; }
    }
    const commands=action==='desktop' ? createInterface({input:process.stdin}) : null;
    commands?.on('line',line=>{
      if (line==='drain' || line==='restart') {
        drain=true;
        cause=line==='drain' ? 'update' : 'restart';
        if (cause==='update') updateState='installing';
      } else if (line.startsWith('update:')) updateState=line.slice(7);
    });
    try {
      await connect({ base:gatewayUrl,key,local,signal:stop.signal,health:check,shareHardware,lifecycle,slotSync:state?.slotSync===1,slotEngines:state?.slotEngines,
        ...(action==='desktop' ? {diagnostic:desktopEvent,log:()=>{}} : {}),
        connected:(reason,at)=>{
          if(action==='desktop') console.log('@connection:'+process.env.SHOGGOTH_WORKER_INSTANCE+':'+reason+':'+at);
        },
        instance:process.env.SHOGGOTH_WORKER_INSTANCE,draining:()=>drain || existsSync(file('stop')),reason:()=>cause,update:()=>updateState });
      // Only a lost desktop can authorize a tray restart. The watcher waits
      // for process exit, after the last result, leave and PID cleanup.
      if (action==='desktop' && cause==='desktop_lost' && !stop.signal.aborted) process.exitCode=76;
    } finally { commands?.close(); }
  } finally {
    clearInterval(watch);
    stop.abort();
    remove('running.pid');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(e => { console.error(e.message); process.exitCode = e.exitCode ?? 1; });
