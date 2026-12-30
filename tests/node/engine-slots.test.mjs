
import test from 'node:test';
import assert from 'node:assert/strict';
import {basaltCapacity,rowCapacity,seppiaCapacity,processingGauges} from '../../src/worker/engine-slots.mjs';

const status={
  service:'basalt',model:'glimmer',loaded:true,loading:false,
  concurrency:{serving:3,running:1,queued:0,preempted:0}
};
const rows=[true,false,false].map((is_processing,id)=>({id,is_processing}));

test('Локальная генерация отнимает ровно один слот, независимо от числа мест ожидания',()=>{
  assert.equal(basaltCapacity(3,rows,status,'glimmer').free,2);
  assert.equal(basaltCapacity(3,rows,{...status,concurrency:{...status.concurrency,running:2}},'glimmer').free,1);
});

test('Неполные данные, смена модели и локальная очередь закрывают приём',()=>{
  for (const invalid of [null,[],rows.slice(1),[rows[0],rows[0],rows[1]],[{},...rows.slice(1)]])
    assert.equal(basaltCapacity(3,invalid,status,'glimmer').free,0);
  for(const s of [null,{...status,loaded:false},{...status,model:'other'},
    {...status,concurrency:{...status.concurrency,queued:1}},
    {...status,concurrency:{...status.concurrency,serving:2}}])
    assert.equal(basaltCapacity(3,rows,s,'glimmer').free,0);
});

test('llama.cpp и Strata: сверка слотов с метриками, очередь и потеря телеметрии',()=>{
  const counts=processingGauges('llamacpp:requests_processing 2.0\nllamacpp:requests_deferred 0\n');
  assert.deepEqual(counts,{running:2,waiting:0});
  assert.equal(processingGauges('# HELP llamacpp:requests_processing 1\nllamacpp:requests_deferred 0'),undefined);
  assert.equal(rowCapacity(3,rows).free,2);
  assert.equal(rowCapacity(3,rows,counts).free,1);
  assert.equal(rowCapacity(3,undefined,counts).free,1);
  assert.equal(rowCapacity(3,undefined).free,0);
  assert.equal(rowCapacity(3,rows.slice(1),counts).free,0);
  assert.equal(rowCapacity(3,rows,{...counts,waiting:1}).free,0);
  assert.equal(rowCapacity(3,rows,undefined,true).free,0);
  assert.equal(rowCapacity(3,rows,{running:0,waiting:0}).free,2);
});

test('Seppia: модель и очередь обязательны, batch.max не заменяет проверку занятости',()=>{
  const stats={model:'q',queue:{running:1,waiting:0},batch:{max:3,current:1}};
  assert.equal(seppiaCapacity(stats,'q').free,2);
  assert.equal(seppiaCapacity({...stats,queue:{running:0,waiting:0}},'q').free,2);
  assert.equal(seppiaCapacity(stats,'other').free,0);
  for(const queue of [{running:1,waiting:1},{running:0},{running:-1,waiting:0},{running:3,waiting:0}])
    assert.equal(seppiaCapacity({...stats,queue},'q').free,0);
  assert.equal(seppiaCapacity({model:'q',queue:{running:false,waiting:0}},'q').free,1);
  assert.equal(seppiaCapacity({model:'q',queue:{running:true,waiting:0}},'q').free,0);
  assert.equal(seppiaCapacity({...stats,batch:{max:65}},'q').free,0);
  assert.equal(seppiaCapacity(undefined,'q').free,0);
});
