import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {createServer} from 'node:http';
import * as worker from '../../src/worker/connector.mjs';

test('closed desktop pipes are handled without swallowing unrelated IO errors',()=>{
  const stream=new EventEmitter();
  let detached=false;
  worker.watchDesktopPipe(stream,()=>{detached=true;});
  stream.emit('error',Object.assign(Error(),{code:'EPIPE'}));
  assert.equal(detached,true);
  assert.throws(()=>stream.emit('error',Object.assign(Error(),{code:'EIO'})),{code:'EIO'});
});

test('Остановка после отказа движка сообщает шлюзу об окончании ожидания',async t=>{
  const events=[];
  const stop=new AbortController();
  const server=createServer(async(req,res)=>{
    let bytes='';
    for await(const part of req) bytes+=part;
    if(req.url==='/worker/leave') events.push(JSON.parse(bytes).reason);
    res.end('{}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  let checks=0;
  await worker.connect({base:'http://127.0.0.1:'+server.address().port,key:'test',local:{model:'q'},
    health:async()=>{
      if (events.length) stop.abort();
      return ++checks===1;
    },signal:AbortSignal.any([stop.signal,AbortSignal.timeout(8000)]),log:()=>{}});
  assert.deepEqual(events,['engine_unavailable','stop']);
});

test('one missed probe keeps the session, three withdraw the model, recovery resumes polling',async t=>{
  const events=[];
  let checks=0;
  const stop=new AbortController();
  const server=createServer(async(req,res)=>{
    let bytes='';
    for await(const part of req) bytes+=part;
    if(req.url==='/worker/leave') events.push([JSON.parse(bytes).reason,checks]);
    else if(req.url==='/worker/poll') events.push(['poll',checks]);
    res.end('{}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const health=async()=>{
    checks++;
    if(checks===8) stop.abort();
    return [1,3,7].includes(checks);
  };
  await worker.connect({base:'http://127.0.0.1:'+server.address().port,key:'test',local:{model:'q'},
    health,signal:AbortSignal.any([stop.signal,AbortSignal.timeout(14000)]),log:()=>{}});
  assert.deepEqual(events.slice(0,4),[['poll',1],['poll',3],['engine_unavailable',6],['poll',7]]);
});

test('network failures use closed categories without copying error text',()=>{
  for (const [failure,reason] of [
    [{name:'TimeoutError'},'gateway_timeout'],[{cause:{code:'ECONNREFUSED'}},'gateway_refused'],
    [{cause:{code:'ENOTFOUND'}},'gateway_dns'],[{cause:{code:'CERT_HAS_EXPIRED'}},'gateway_tls'],
    [{status:503},'gateway_http'],[new SyntaxError('private'),'gateway_invalid']
  ]) assert.equal(worker.gatewayFailure(failure),reason);
});
