import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {gatewayUrl} from '../../src/worker/connector.mjs';

async function until(check,label) {
  for(let i=0;i<250;i++) {
    if(check()) return;
    await sleep(60);
  }
  throw Error('Timeout waiting for '+label);
}

test('Восстановление окна после обрыва канала рабочего процесса', {skip:process.platform!=='win32'}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'shoggoth-watch-'));
  const bin=join(root,'app');
  const exe=join(bin,'DesktopTests.exe');
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200}));
  execFileSync('dotnet',['build','tests/DesktopTests/DesktopTests.csproj','-c','Release','-o',bin,'-v','quiet'],{stdio:'inherit'});
  execFileSync(exe,['--test-watch-policy'],{windowsHide:true});
  mkdirSync(join(root,'worker','runtime'),{recursive:true});
  mkdirSync(join(root,'shared'));
  copyFileSync(process.execPath,join(root,'worker','runtime','node.exe'));
  for(const name of ['worker/profiles','worker/basalt-slots','worker/providers','worker/gauges','worker/engine-stats','worker/model-loading','shared/chat','shared/metadata'])
    copyFileSync('src/'+name+'.mjs',join(root,name+'.mjs'));

  for(const mode of ['crash','stop-second','quit','update','revoked']) await t.test(mode,async t=>{
    const dir=join(root,mode);
    mkdirSync(dir);
    const restored=join(dir,'restored.jsonl');
    const active=new Set(),leaves=[];
    let generated=0,uploaded=0,sent=false,release;
    const pending=new Promise(done=>{release=done;});
    const crash=mode==='crash'||mode==='stop-second';
    const server=createServer(async(req,res)=>{
      let bytes='';
      for await(const part of req) bytes+=part;
      const key=req.headers.authorization?.slice(-1);
      const send=value=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
      if(req.url==='/v1/models') return send({data:[{id:'fixture',context_length:8192,owned_by:'basalt'}]});
      if(req.url==='/v1/chat/completions') {
        generated++;
        await pending;
        return send({choices:[{message:{content:'drained'},finish_reason:'stop'}]});
      }
      if(req.url==='/worker/poll') {
        active.add(key);
        if(mode==='revoked') {
          await pending;
          return res.writeHead(401).end();
        }
        if(crash && key==='x' && !sent) {
          sent=true;
          return send({id:'job',request:{model:'fixture',messages:[{role:'user',content:'hi'}]}});
        }
        await sleep(50);
        return send({});
      }
      if(req.url==='/worker/result') {
        assert.equal(JSON.parse(bytes).choices[0].message.content,'drained');
        uploaded++;
      }
      if(req.url==='/worker/leave') leaves.push([key,JSON.parse(bytes).reason]);
      if(req.url==='/worker/control'||req.url==='/worker/leave'||req.url==='/worker/result') return send({});
      res.writeHead(404).end();
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port;
    const local=readFileSync('src/worker/connector.mjs','utf8').replace(gatewayUrl,base);
    assert.ok(!local.includes(gatewayUrl));
    writeFileSync(join(root,'worker','connector.mjs'),local);
    const owner=spawn(exe,['--test-owner',base],{windowsHide:true,
      env:{...process.env,LOCALAPPDATA:dir,SHOGGOTH_TEST_DESKTOP:dir},stdio:['pipe','pipe','inherit']});
    const exited=once(owner,'exit');
    let lines='';
    owner.stdout.on('data',chunk=>{lines+=chunk;});
    t.after(async()=>{
      release();
      if(owner.exitCode===null && !owner.signalCode) owner.kill();
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    });
    await until(()=>active.size===2 && lines.includes('ready') && (!crash || generated===1),'workers');
    if(mode==='stop-second') {
      owner.stdin.write('stop-second\n');
      await until(()=>lines.includes('stopped'),'manual stop');
    }
    if(mode==='revoked') {
      owner.kill();
      await exited;
      await sleep(200);
      release();
      await until(()=>!existsSync(join(dir,'ShoggothGateway','private','running.pid')) &&
          !existsSync(join(dir,'ShoggothGateway','private','servers','a'.repeat(32),'running.pid')),'revoked workers');
      await sleep(500);
      assert.equal(existsSync(restored),false);
      return;
    }
    if(!crash) {
      owner.stdin.write(mode+'\n');
      assert.equal((await exited)[0],0);
      await sleep(400);
      assert.equal(existsSync(restored),false);
      assert.equal(leaves.length,2);
      assert.ok(leaves.every(([,reason])=>reason===(mode==='update'?'update':'stop')));
      return;
    }
    owner.kill();
    await exited;
    // The second worker finishes first. The job still belongs to the first worker.
    await until(()=>leaves.some(([key])=>key==='y'),'idle worker');
    await sleep(300);
    assert.equal(existsSync(restored),false);
    release();
    await until(()=>existsSync(restored) && readFileSync(restored,'utf8').endsWith('\n'),'tray restart');
    const history=readFileSync(join(dir,'ShoggothGateway','private','recovery.jsonl'),'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
    const failure=history.find(e=>e.Reason==='desktop_error');
    assert.ok(failure && failure.Code!==0 && Number.isInteger(failure.Code));
    assert.equal(generated,1);
    assert.equal(uploaded,1);
    assert.ok(leaves.some(([key,reason])=>key==='x' && reason==='desktop_lost'));
    const args=JSON.parse(readFileSync(restored,'utf8').trim());
    assert.ok(args.includes('--tray') && args.includes('--restart') && args.includes('--recovered=1'));
    const profiles=args.filter(arg=>arg.startsWith('--resume=')).sort();
    assert.deepEqual(profiles,mode==='crash'?['--resume=','--resume='+'a'.repeat(32)]:['--resume=']);
  });
});
