import {closeSync,openSync} from 'node:fs';
import {join} from 'node:path';

const minute=60_000, retention=72*60*minute;
const ratio=(a,b,factor=1)=>b ? Math.round(a*factor*10/b)/10 : undefined;

function selectNumbers(source,limits) {
  const result={};
  for (const [key,max] of Object.entries(limits)) {
    const n=source?.[key];
    if (Number.isFinite(n) && n>=0 && n<=max) result[key]=Math.round(n*10)/10;
  }
  return Object.keys(result).length ? result : undefined;
}

// Never persist gauges or accept job metrics for a different request.
export function updateGauges(w,info,now=Date.now()) {
  const hardware=selectNumbers(info.hardware,{gpuPercent:100,temperatureC:150,powerW:10000,
    vramMiB:16_777_216,vramTotalMiB:16_777_216,ramMiB:16_777_216,ramTotalMiB:16_777_216});
  if (info.hardware===null || !info.connectorVersion) delete w.hardware;
  if (hardware) w.hardware={value:hardware,until:now+30_000};
  if (!w.job?.sent || info.running!==w.job.id) return;
  const live=selectNumbers(info.live,{decodeTps:1_000_000,generated:16_777_216,contextUsed:16_777_216,
    contextLimit:16_777_216,ttftMs:3_600_000,prefillTps:10_000_000,draftPercent:100,cachePercent:100});
  if (live) w.job.live={value:live,until:now+5000};
}

// Aggregate per published model and device. No identities of callers or individual request logs.
export function telemetry(dir) {
  let db,add,read,expire,nextSweep=0,warned=false;
  function warn() {
    if (!warned) console.warn('Generation statistics unavailable');
    warned=true;
  }
  const fields=['output','decoded','decodeMs','processed','prefillMs','draft','accepted','cached',
    'cacheBase','firstMs','waitMs','outputs','streams'];
  try {
    const file=join(dir,'generation.sqlite');
    closeSync(openSync(file,'a',0o600));
    const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
    db=new DatabaseSync(file);
    db.exec(`PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS generations(
        device TEXT, model TEXT, bucket INTEGER, requests INTEGER,
        ${fields.map(f=>f+' REAL').join(',')}, PRIMARY KEY(device,model,bucket));
      CREATE INDEX IF NOT EXISTS generation_expiry ON generations(bucket)`);
    add=db.prepare(`INSERT INTO generations VALUES(?,?,?,1,${fields.map(()=>'?').join(',')})
      ON CONFLICT(device,model,bucket) DO UPDATE SET requests=requests+1,
      ${fields.map(f=>f+'='+f+'+excluded.'+f).join(',')}`);
    read=db.prepare(`SELECT model,sum(requests) requests,${fields.map(f=>'sum('+f+') '+f).join(',')}
      FROM generations WHERE device=? AND bucket>? GROUP BY model`);
    expire=db.prepare('DELETE FROM generations WHERE bucket<=?');
  } catch { warn(); }

  function sweep(now) {
    if (now<nextSweep) return;
    nextSweep=(Math.floor(now/minute)+1)*minute;
    try { expire?.run(now-retention); } catch { warn(); }
  }
  sweep(Date.now());

  function record(w,model,sample,now=Date.now()) {
    if (!sample || !add) return;
    const counters={...sample,outputs:Number(sample.output!==undefined),streams:Number(sample.firstMs!==undefined)};
    try {
      add.run(w.id,model,now-now%minute,...fields.map(f=>counters[f] ?? 0));
      delete w.totals;
    } catch { warn(); }
  }

  function snapshot(w,now=Date.now()) {
    if (!w) return;
    const engine=w.job?.live?.until>now ? w.job.live.value : undefined;
    const stream=w.job?.streamLive?.until>now ? w.job.streamLive.value : undefined;
    const live=engine || stream ? {model:w.job.model,...stream,...engine} : undefined;
    const hardware=w.hardware?.until>now ? w.hardware.value : undefined;
    const bucket=now-now%minute;
    if (w.totals?.bucket!==bucket) {
      let rows=[];
      try { rows=read?.all(w.id,now-retention) ?? []; } catch { warn(); }
      w.totals={bucket,rows};
    }
    const ids=new Set(w.info.models?.map(m=>m.id) ?? [w.info.model]);
    const models=w.totals.rows.filter(r=>ids.has(r.model)).map(r=>({
      model:r.model,requests:r.requests,outputTokens:r.outputs ? r.output : undefined,
      countedOutputs:r.outputs,decodeTps:ratio(r.decoded,r.decodeMs,1000),
      prefillTps:ratio(r.processed,r.prefillMs,1000),ttftMs:ratio(r.firstMs,r.streams),
      queueMs:ratio(r.waitMs,r.requests),cachePercent:ratio(r.cached,r.cacheBase,100),
      draftPercent:ratio(r.accepted,r.draft,100)
    }));
    if (live || hardware || models.length) return {hours:72,live,hardware,models};
  }
  return {record,snapshot,sweep,close:()=>db?.close()};
}
