import test from 'node:test';
import assert from 'node:assert/strict';
import { chatError, engineField } from '../../src/shared/chat.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image=(url='data:image/png;base64,'+png)=>({type:'image_url',image_url:{url}});
const text={type:'text',text:'private prompt'};
const chat={model:'qwen',messages:[{role:'user',content:'ping'}]};
function check(body,error,field) {
  const trace={};
  assert.equal(chatError(body,trace),error);
  assert.equal(trace.field,field);
  return trace;
}

test('Старые текстовые запросы, результаты инструментов и пустое содержимое совместимы',()=>{
  const messages=[{role:'system',content:[text]},...chat.messages,{role:'assistant',content:null},
    {role:'tool',tool_call_id:'1',content:'private prompt'}];
  assert.ok(!check({...chat,messages},null).extended);
});

test('Диагностика указывает первое поле, имена вне схемы получают номер без текста ключа',()=>{
  check(null,'invalid_chat','$');
  for(const [part,code,field] of [
    [{model:42},'invalid_chat','model'],[{stream:0},'invalid_chat','stream'],
    [{messages:[]},'invalid_chat','messages'],[{messages:[null]},'invalid_message','messages[0]'],
    [{messages:[{role:'private prompt'}]},'invalid_role','messages[0].role'],
    [{messages:[{role:'user',content:7}]},'invalid_content','messages[0].content'],
    [{messages:[{role:'user',audio:'private prompt'}]},'unsupported_parameter','messages[0].audio'],
    [{messages:[{role:'user','private prompt':123}]},'unsupported_parameter','messages[0][key#2]'],
    [{max_tokens:1,max_completion_tokens:2},'ambiguous_tokens','max_completion_tokens'],
    [{max_completion_tokens:0},'invalid_tokens','max_completion_tokens'],
    [{max_tokens:1.5},'invalid_tokens','max_tokens'],[{logprobs:true},'unsupported_parameter','logprobs']
  ]) check({...chat,...part},code,field);
});

test('Смешанные части, detail, подсказки кэша и дополнительные поля ответа',()=>{
  const messages=[{role:'user',content:[text,{...image(),image_url:{...image().image_url,detail:'high'}},
    {...text,cache_control:{type:'ephemeral',ttl:'5m'}}]},
    {role:'assistant',content:null,annotations:[],refusal:null,reasoning_details:[{type:'reasoning.text',text:'private'}]}];
  assert.equal(check({...chat,messages},null).extended,true);
  check({...chat,messages:[{role:'user',cache_control:{type:'ephemeral',ttl:'day'}}]},'invalid_cache_control','messages[0].cache_control.ttl');
  check({...chat,messages:[{role:'user',refusal:'no'}]},'invalid_message','messages[0].refusal');
  check({...chat,messages:[{role:'assistant',reasoning_details:'no'}]},'invalid_message','messages[0].reasoning_details');
});

test('Без загрузки файлов или URL, строгий MIME, кодировка, роль, тип части и позиция ошибки',()=>{
  function reject(part,code,suffix,role='user') {
    check({...chat,messages:[...chat.messages,{role,content:[text,part]}]},code,'messages[1].content[1]'+suffix);
  }
  for(const url of ['http://example.org/a.png','https://invalid/','file:///etc/hosts','C:\\private.png',
    'data:image/svg+xml;base64,'+png,'data:image/jpeg;base64,'+png,'data:image/png;base64,',
    'data:image/png;base64,%%%=', 'data:image/png;base64,'+png+'\n', 'data:image/png;base64,'+png.slice(0,-1),
    'data:image/png;base64,'+png.slice(0,-2)+'J=',null,{}])
    reject(image(url),'invalid_image','.image_url.url');
  reject(image(),'invalid_image_role','.image_url','assistant');
  reject({type:'image_url'},'invalid_image','.image_url');
  reject({...image(),image_url:{...image().image_url,detail:4}},'invalid_image','.image_url.detail');
  reject(null,'invalid_content_part','');
  reject({type:'input_audio'},'unsupported_content_part','.type');
  reject({...text,text:2},'invalid_content_part','.text');
  reject({...text,file:'private'},'unsupported_parameter','.file');
});

test('Длинная история с изображениями сохраняет проверку каждого вложения',()=>{
  const many=Array(140).fill(image());
  const full={role:'user',content:many};
  check({...chat,messages:[full,{role:'user',content:[image()]}]},null);
  check({...chat,messages:[full,{role:'user',content:[image('file:///bad.png')]}]},
    'invalid_image','messages[1].content[0].image_url.url');
});

test('Суммарный размер изображений может превышать 8 МиБ',()=>{
  const bytes=Buffer.alloc(4*1024*1024);
  Buffer.from(png,'base64').copy(bytes);
  const large=image('data:image/png;base64,'+bytes.toString('base64'));
  check({...chat,messages:[{role:'user',content:[large,large,image()]}]},null);
});

test('Поле движка ограничено известными путями, текст и произвольные ключи запрещены',()=>{
  for(const path of ['messages[1].content[2].image_url.url','tools[0].function.parameters','temperature','max_tokens'])
    assert.equal(engineField(path),path);
  for(const path of ['messages[0].secret','error: private prompt','messages[0].content\n','__proto__','content','model.secret',
    'messages[122222222222].content','messages[0].content[0].text: prompt',{},undefined])
    assert.equal(engineField(path),undefined);
});
