import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, statfsSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect } from './profiles.mjs';

const port = '19281';
const github = 'https://github.com/';
const artifacts = {
  uv: [github + 'astral-sh/uv/releases/download/0.9.22/uv-x86_64-pc-windows-msvc.zip',
    '93a0a244f26eec208d8ea8077e3de743d9687ad76c190342722f1f57fa629457'],
  Basalt: [github + 'jesdga95/basalt/releases/download/v0.7.3/basalt-v0.7.3-windows-x64.zip',
    '7da2e73c36262bec8d7d320eea5ac13eb8257989ff031332bd4975535ab11fbb'],
  Strata: [github + 'Niko1221/Strata/releases/download/v0.2.30/strata-control-0.1.79-windows-x86_64.zip',
    '4030f65db047f78a5eb07c308122b5744243692dd8a9a1df17ef3735d90ea4a5'],
  PolyStrata: ['https://codeload.github.com/simplexai-labs/PolyStrata/zip/b9eced7bb2ab101b622b661fc7180bc91f754da5',
    '1b9d6ed2d823e8081b6942f6fbd85f00d5dacd82fffffbd2fc227a19f8b67f0f'],
  Seppia: [github + 'sfumato-ai/seppia/releases/download/v0.6.4/seppia-windows-x86_64-cu128.zip',
    'a2ad8ee0c08e45c1d9542f53982732c7ea712758f8705ce9a3433d70fcbba4c9']
};
const gguf = 'https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad/UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-';
const weights = {
  Basalt: [['https://huggingface.co/jesdga/Qwen4-35B-A3B-Basalt/resolve/fde27ca96fb02865c677d689a453ae23e826ddfb/Qwen4-35B-A3B-NVFP4.basalt',
    '09bc931b1a7b8e2544fcc2b9d8c567f72e778fd4b4cbad0d7c21f7a74e3d07c0']],
  Seppia: [
    [gguf + '00001-of-00002.gguf','9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832'],
    [gguf + '00002-of-00002.gguf','419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4']
  ]
};

async function run(exe, args, cwd, signal, env = process.env) {
  const child = spawn(exe, args, { cwd, env, stdio: 'inherit', signal, windowsHide: true });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw Error(basename(exe) + ' завершился с кодом ' + code);
}

async function download(cache, [url, expected], signal) {
  mkdirSync(cache, { recursive: true });
  const file = join(cache, basename(url));
  const pending = file + '.part';
  if (!existsSync(file)) {
    await run('curl.exe', ['--proto','=https','--proto-redir','=https','--retry','3','--connect-timeout','20','-fL',
      '--continue-at','-','--output',pending,url], cache, signal);
  }
  const path = existsSync(file) ? file : pending;
  console.log('Проверяю SHA-256: ' + basename(file));
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  if (hash.digest('hex') !== expected) {
    if (path === pending) unlinkSync(pending);
    throw Error('Хэш не совпал. Файл не запущен: ' + path);
  }
  if (path === pending) renameSync(path, file);
  return file;
}

async function unpack(home, name, signal) {
  const artifact = artifacts[name];
  const dir = join(home, name + '-' + artifact[1].slice(0,8));
  const marker = join(dir, '.complete');
  if (!existsSync(marker)) {
    const zip = await download(join(home,'cache'), artifact, signal);
    mkdirSync(dir, { recursive: true });
    await run('tar.exe', ['-xf', zip], dir, signal);
    writeFileSync(marker, artifact[1]);
  }
  if (name === 'Basalt') return join(dir, 'basalt-v0.7.3-windows-x64');
  if (name === 'PolyStrata') return join(dir, 'PolyStrata-' + basename(artifact[0]), 'terminal');
  return dir;
}

async function python(home, dir, basalt, signal) {
  const uv = join(await unpack(home, 'uv', signal), 'uv.exe');
  const exe = join(dir,'.venv','Scripts','python.exe');
  const env = { ...process.env, UV_PYTHON_INSTALL_DIR: join(home, 'py'),
    UV_CACHE_DIR: join(home, 'uv-cache'), UV_NATIVE_TLS: 'true' };
  if (!existsSync(exe))
    await run(uv, ['venv','--managed-python','--python','3.12','--seed','.venv'], dir, signal, env);
  if (basalt && !existsSync(join(dir,'.dependencies'))) {
    await run(uv, ['pip','install','--python',exe,'-r','requirements.txt',
      'nvidia-cublas==13.0.2.14','nvidia-cuda-runtime==13.0.96'], dir, signal, env);
    writeFileSync(join(dir,'.dependencies'), 'ok');
  }
  return exe;
}

export function strataArgs(engine, card, plan, data) {
  const common = ['--family', plan.family, '--model', plan.quant, '--context', String(plan.context),
    '--gpu', String(card.index), '--port', port, '--data-dir', data, '--yes'];
  if (engine === 'PolyStrata')
    return ['setup.py', '--setup', ...common, '--host','127.0.0.1','--no-browser'];
  return ['strata.py','launch', ...common, '--access','local','--no-api-key','--parallel','1',
    '--vision','off','--tune','skip','--no-tui'];
}

export async function prepare(home, card, plan, signal, checkOnly = false) {
  const engine = plan.engine;
  const dir = await unpack(home, engine, signal);
  const env = { ...process.env, PYTHONUTF8: '1' };
  const data = join(home, engine + '-data');
  if (engine === 'Strata' || engine === 'PolyStrata') {
    const exe = engine === 'Strata' ? join(dir,'python','python.exe') : await python(home, dir, false, signal);
    env.STRATA_INSTALL_DIR = join(dir, 'install');
    env.STRATA_HOME = join(dir, 'state');
    return { dir, exe, env, args: strataArgs(engine, card, plan, data) };
  }
  const modelPaths = [];
  if (!checkOnly) for (const artifact of weights[engine]) {
    const installed = 'C:/llm/Basalt/models';
    const src = engine === 'Basalt' && existsSync(join(installed, basename(artifact[0]))) ? installed : data;
    modelPaths.push(await download(src, artifact, signal));
  }
  if (engine === 'Seppia') {
    env.CUDA_VISIBLE_DEVICES = String(card.index);
    const exe = readdirSync(dir, { recursive: true }).find(f => basename(f) === 'seppia.exe');
    if (!exe) throw Error('В архиве отсутствует seppia.exe');
    return { dir, env, exe: join(dir,exe), args: ['serve',modelPaths[0],'--host','127.0.0.1','--port',port,
      '--drafter','none','--quant','kv=seal2','--embed-host','--ctx',String(plan.context)] };
  }
  const py = await python(home, dir, true, signal);
  const site = join(dir,'.venv','Lib','site-packages','nvidia');
  const bins = new Set(readdirSync(site, { recursive: true })
    .filter(f => f.endsWith('.dll')).map(f => dirname(join(site, f))));
  env.PATH = [...bins, process.env.PATH].join(';');
  const config = join(dir,'gateway.json');
  if (!checkOnly) writeFileSync(config, JSON.stringify({
    version: 2, server: { host: '127.0.0.1', port: Number(port) },
    models: [{ model: modelPaths[0], alias:'qwen4-35b-a3b-nvfp4', gpu:String(card.index),
      'max-running':1, 'max-context':plan.context, kv:'nvfp4', vision:'off',
      'expert-cache':'auto','ram-reserve-mib':2048, drafter:'dflash2', spec:8 }]
  }, null, 2));
  return { dir, env, exe: join(dir,'bin','basalt.exe'), args: ['serve','--config',config,'--python',py] };
}

export async function install(home, card, plan, signal) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Автоустановка рассчитана на Windows x64.');
  if (card.driver < plan.driver) throw Error('Обновите драйвер NVIDIA до версии ' + plan.driver + ' или новее.');
  if (card.ram + 1 < plan.ram) throw Error('Недостаточно системной памяти для этого профиля.');
  const disk = statfsSync(home);
  const data = join(home, plan.engine + '-data');
  const reuse = plan.engine === 'Basalt' && existsSync('C:/llm/Basalt/models/Qwen4-35B-A3B-NVFP4.basalt');
  if (!existsSync(data) && disk.bavail * disk.bsize < (reuse ? 5 : plan.disk) * 1e9)
    throw Error('Освободите место для модели.');
  const check = createServer();
  try {
    check.listen(Number(port),'127.0.0.1');
    await once(check, 'listening');
  } catch { throw Error('Порт 19281 занят. Проверьте уже запущенный сервер.'); }
  finally { check.close(); }
  const { dir, exe, args, env } = await prepare(home, card, plan, signal);
  const child = spawn(exe, args, { cwd: dir, env, signal, stdio: 'inherit', windowsHide: true });
  let error;
  child.on('error', e => { error = e; });
  console.log('Ожидаю API на 127.0.0.1:' + port + '. При первой установке это может занять много времени.');
  for (let attempt = 0; attempt < 7200; attempt++) {
    await sleep(2000, undefined, { signal });
    if (error) throw error;
    if (child.exitCode && child.exitCode !== 0) throw Error('Движок завершился: ' + child.exitCode);
    const r = await fetch('http://127.0.0.1:' + port + '/v1/models', {
      signal: AbortSignal.timeout(2500), redirect:'error'
    }).catch(() => null);
    if (!r?.ok) continue;
    const items = (await r.json()).data;
    if (!items?.length) continue;
    const local = await inspect(port, plan, items.length === 1 ? items[0].id : undefined);
    if (local) return { ...local, engine: plan.engine };
  }
  throw Error('Не удалось дождаться запуска модели.');
}
