import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { hardware, inspect, profile } from './profiles.mjs';
import { chatError } from './chat.mjs';

export const gatewayUrl = 'https://cyberkolkhoz.2-26-19-137.sslip.io/gpu';
export const home = join(process.env.LOCALAPPDATA || '.', 'ShoggothGateway');
const file = name => join(home, 'private', name);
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
  const dir = join(home, 'private');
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
  console.log('Карта будет обрабатывать текст и вызовы инструментов участников шлюза. Входящие порты не нужны.');
  const invite = await ask('Вставьте код устройства из кабинета участника и нажмите Enter: ');
  if (!/^[\w-]{43}$/.test(invite)) throw Error('Неверный формат приглашения.');
  const key = randomBytes(32).toString('base64url');
  await exchange(gatewayUrl, '/enroll', invite, { device: key }, signal);
  saveSecret('device',key);
  return key;
}

async function generate(base, key, local, job, signal) {
  let response;
  try {
    if (chatError(job.request) || job.request.model !== local.model) throw Error('Запрос отклонён');
    response = await fetch(local.origin + '/v1/chat/completions', {
      method: 'POST', headers: { ...json, ...local.headers }, redirect: 'error', signal,
      body: JSON.stringify({ ...job.request, model: local.model })
    });
    const kind = job.request.stream ? 'text/event-stream' : 'application/json';
    if (response.ok && !response.headers.get('content-type')?.includes(kind)) {
      await response.body?.cancel();
      response = null;
    }
  } catch (e) { if (signal.aborted) throw e; }
  if (response && !response.ok) await response.body?.cancel();
  const status = response?.status || 502;
  const result = await fetch(base + '/worker/result', {
    method: 'POST', redirect: 'error', signal, duplex: 'half',
    headers: { ...bearer(key), 'X-Job-Id': job.id, 'X-Engine-Status': String(status) },
    body: status === 200 ? response.body : ''
  });
  await result.body?.cancel();
  if (status !== 200 || !result.ok) throw Error('Движок HTTP ' + status + ', шлюз HTTP ' + result.status);
}

export async function connect({ base, key, local, card, signal, log = console.log, health }) {
  const info = { model: local.model, context: local.context, engine: local.engine,
    gpu: card.gpu, vramMiB: card.vramMiB };
  let running, retry = 1000, online = false;
  try {
    while (!signal.aborted) {
      try {
        if (!running && health && !await health()) {
          if (online) await exchange(base, '/worker/leave', key, {}, signal);
          online = false;
          throw Error('Локальная модель недоступна');
        }
        const current = running;
        const job = await exchange(base, '/worker/poll', key,
          { ...info, context: local.context, busy: local.busy, running: current?.id, queue:local.queue }, signal);
        retry = 1000;
        if (!online) log('Подключено. Доступность и очередь — Control.cmd. Выход — Ctrl+C или Stop.cmd.');
        online = true;
        if (current) {
          if (job.cancel) current.abort.abort();
          await Promise.race([current.done, sleep(1200)]);
        } else if (job.busy || job.paused) {
          await sleep(1800, undefined, { signal });
        } else if (job.id) {
          const abort = new AbortController();
          const jobSignal = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(605000)]);
          log('Слот занят.');
          running = { id: job.id, abort };
          running.done = generate(base, key, local, job, jobSignal)
            .catch(e => { if (!jobSignal.aborted) log(e.message); })
            .finally(() => { running = undefined; log('Слот свободен.'); });
        } else if (job.retry) {
          throw Error('Это устройство уже подключено.');
        }
      } catch (e) {
        if (signal.aborted) break;
        if (e.status === 401) throw Error('Доступ отозван. Получите код устройства в кабинете и заново привяжите карту.');
        if (e.status === 400) throw Error('Шлюз не принял описание модели.');
        log(e.message + ' Повтор через ' + retry/1000 + ' с.');
        await sleep(retry, undefined, { signal }).catch(() => {});
        retry = Math.min(30000, retry * 2);
      }
    }
  } finally {
    running?.abort.abort();
    await exchange(base, '/worker/leave', key, {}, AbortSignal.timeout(3000)).catch(() => {});
  }
}

function printState(s) {
  const status = s.localPaused ? 'Пауза участника' : s.paused ? 'Пауза администратора' :
    !s.online ? 'Нет связи с коннектором' : s.busy ? 'Занята' : 'Свободна';
  console.log('\n  ' + (s.info?.gpu ?? 'Ваша карта') + '  ·  ' + status);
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
      console.log('\n  1  ' + (state.localPaused ? 'Разрешить приём задач' : 'Поставить карту на паузу'));
      console.log('  2  ' + (state.noQueue ? 'Включить автоопределение очереди' : 'Выключить очередь'));
      console.log('  3  Обновить     0  Закрыть меню');
      const option = (await menu.question('\n  Выберите действие: ')).trim();
      if (option === '0') return;
      state = await change(option==='1' ? {localPaused:!state.localPaused} :
        option==='2' ? {noQueue:!state.noQueue} : {});
    }
  } finally { menu.close(); }
}

async function main() {
  const action = process.argv[2] || 'start';
  if (action === 'toggle' || action === 'control') return controls(action);
  if (action === 'stop') {
    if (!read('running.pid')) return console.log('Коннектор не запущен.');
    writeFileSync(file('stop'), '');
    console.log('Передана команда на отключение коннектора.');
    return;
  }
  let card;
  try { card = hardware(); }
  catch { throw Error('Не удалось опросить видеокарту через nvidia-smi. Проверьте драйвер NVIDIA.'); }
  const plan = profile(card);
  const port = Number(process.env.GPU_PORT);
  if (port && (!Number.isInteger(port) || port < 1 || port > 65535)) throw Error('Некорректный GPU_PORT');
  const model = port ? process.env.GPU_MODEL : undefined;
  const apiKey = port ? loadSecret('engine-key') : undefined;
  let local;
  for (const candidate of port ? [port] : [19281,8081,8080,8003]) {
    local = await inspect(candidate, plan, model, apiKey).catch(() => null);
    if (local) break;
  }
  if (action === 'info') {
    privateDirectory();
    console.log(JSON.stringify({ gpu:card.gpu, memory:card.vramMiB, free:card.freeMiB,
      engine:local?.engine || plan.engine, model:local?.model || (plan.family+' '+plan.quant),
      context:local?.context || plan.context, origin:local?.origin || '', queue:local?.queue?.limit || 0,
      disk:plan.disk, ram:plan.ram, registered:existsSync(file('device.dpapi')) }));
    return;
  }
  console.log(card.gpu + ' · ' + card.vramMiB + ' МиБ, свободно ' + card.freeMiB + ' МиБ.');
  console.log('Профиль: ' + [plan.engine, plan.family, plan.quant, plan.context + ' токенов'].join(' · '));
  if (local) console.log('Найдено: ' + local.origin + ' · ' + local.model + ' · контекст ' + local.context);
  else console.log('Для установки нужно ' + plan.disk + ' ГБ свободного места и ' + plan.ram + ' ГБ ОЗУ.');
  if (local) console.log('Очередь: ' + (local.queue.limit ? 'поддерживается, до ' + local.queue.limit + ' мест' : 'не подтверждена'));
  if (action === 'plan') return;
  privateDirectory();
  if (port && !local) throw Error('Проверьте GPU_PORT, GPU_MODEL и локальный ключ.');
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
    if (!local) {
      if (action === 'desktop' && process.env.GPU_INSTALL !== plan.engine + '/' + plan.quant)
        throw Error('Локальный сервер недоступен. Повторите поиск.');
      if (action !== 'desktop' && !existsSync(file('approved-' + plan.engine + '-' + plan.quant))) {
        const answer = await ask('Установить движок и скачать модель с официальных источников? [да/нет] ');
        if (!/^(да|д|yes|y)$/i.test(answer)) return;
        writeFileSync(file('approved-' + plan.engine + '-' + plan.quant), '');
      }
      const { install } = await import('./install.mjs');
      local = await install(home, card, plan, stop.signal);
    }
    const check = async () => {
      const now = await inspect(new URL(local.origin).port, plan, local.model, apiKey).catch(() => null);
      if (!now) return false;
      local.context = now.context;
      local.busy = now.busy;
      local.queue = now.queue;
      return true;
    };
    const state = await exchange(gatewayUrl,'/worker/control',key,{},stop.signal).catch(() => null);
    if (state?.localPaused || state?.paused) console.log('Карта на паузе. Настройки — Control.cmd.');
    await connect({ base: gatewayUrl, key, local, card, signal: stop.signal, health: check });
  } finally {
    clearInterval(watch);
    stop.abort();
    remove('running.pid');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(e => { console.error(e.message); process.exitCode = 1; });
