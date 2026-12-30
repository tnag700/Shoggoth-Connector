
import test from 'node:test';
import assert from 'node:assert/strict';
import {basaltCapacity} from '../../src/worker/basalt-slots.mjs';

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
