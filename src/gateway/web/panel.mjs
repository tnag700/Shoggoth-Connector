const el = id => document.getElementById(id);
let key = '', state, filter = 'all', toastTimer, revision = 0, lastCards = '';
const time = n => new Date(n).toLocaleTimeString('ru-RU');
const date = n => new Date(n).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
const fmt = n => n.toLocaleString('ru-RU');
const reasons = { basalt:'Определено по Basalt и /slots', explicit:'Подтверждено через API движка',
  legacy:'Обновите коннектор', disabled:'Запрещено движком', unknown:'Нет подтверждения от движка',
  no_slots:'Движок не сообщает занятость' };

function node(tag,text,cls) {
  const x = document.createElement(tag);
  if (text !== undefined) x.textContent = text;
  if (cls) x.className = cls;
  return x;
}
function group(cls,...children) {
  const div=node('div',undefined,cls);
  div.append(...children);
  return div;
}
function button(label,icon,action,cls='',title='') {
  const b=node('button',label,cls);
  b.type='button';
  if (title) { b.title=title; b.setAttribute('aria-label',title); }
  if (icon) {
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const use=document.createElementNS(svg.namespaceURI,'use');
    use.setAttribute('href','#'+icon);
    svg.append(use);
    b.prepend(svg);
  }
  b.onclick=async()=>{
    b.disabled=true;
    try { await action(); }
    catch (e) { notice(e.message); }
    finally { b.disabled=false; }
  };
  return b;
}
function notice(text) {
  if (el('modal').open) {
    el('message').textContent=text;
    return;
  }
  clearTimeout(toastTimer);
  el('toast').textContent=text;
  el('toast').hidden=false;
  toastTimer=setTimeout(()=>el('toast').hidden=true,3800);
}
function modal(title,...items) {
  const msg=node('p','','error');
  msg.id='message';
  el('content').replaceChildren(node('h2',title),...items,msg);
  if (!el('modal').open) el('modal').showModal();
}
const close = () => el('modal').close();
el('modal').onclose=()=>el('content').replaceChildren();
function logout() {
  key=''; state=null; revision++; lastCards='';
  el('dashboard').hidden=el('session').hidden=true;
  el('login').hidden=false;
  el('key').value='';
  for (const id of ['devices','models','invites','accounts','events']) el(id).replaceChildren();
  close();
  el('key').focus();
}
el('logout').onclick=()=>{
  void fetch('logout',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key}}).catch(()=>{});
  logout();
};

async function api(body,readPath='state') {
  const session=key;
  let r;
  try {
    r=await fetch(body?'change':readPath,{method:body?'POST':'GET',cache:'no-store',redirect:'error',
      headers:{Authorization:'Bearer '+session,'Content-Type':'application/json'},
      body:body ? JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)});
  } catch { throw Error('Нет связи со шлюзом. Проверьте подключение.'); }
  if (session!==key) throw Error('Сеанс завершён.');
  if (r.status===401) {
    logout();
    el('authError').textContent='Сеанс завершён. Войдите заново.';
    throw Error('Проверьте ключ администратора.');
  }
  if (r.status===409 && body?.accountId)
    throw Error('Этот логин уже зарегистрирован заново. Закройте окно и проверьте список участников.');
  if (!r.ok) throw Error(r.status===404 ? 'Запись больше не существует.' : 'Ошибка шлюза · HTTP '+r.status);
  return r.json();
}
async function refresh() {
  const current=++revision;
  try {
    const next=await api();
    if (current!==revision) return;
    state=next;
    el('dashboard').hidden=el('session').hidden=false;
    el('login').hidden=true;
    el('sync').textContent='Обновлено в '+time(next.time);
    el('sync').className='';
    el('warning').textContent='';
    draw();
  } catch(e) {
    if (current!==revision) return;
    el('sync').textContent='Нет связи';
    el('sync').className='stale';
    el(state?'warning':'authError').textContent=e.message+(state?' Показаны последние данные.':'');
  }
}
el('signin').onsubmit=async e=>{
  e.preventDefault();
  const admin=el('key').value.trim();
  el('key').value='';
  el('authError').textContent='';
  try {
    const r=await fetch('login',{method:'POST',redirect:'error',
      headers:{Authorization:'Bearer '+admin,'Content-Type':'application/json'},body:'{}'});
    if(!r.ok) throw Error(r.status===429?'Слишком много попыток. Проверьте ключ администратора.':'Проверьте ключ администратора.');
    key=(await r.json()).token;
    await refresh();
  } catch(e) { el('authError').textContent=e.message; }
};
async function change(body,feedback) {
  await api(body);
  close();
  await refresh();
  notice(feedback);
}
function revoke(id,name) {
  const device=id.startsWith('device-');
  modal(device?'Отозвать доступ?':'Отозвать приглашение?',
    node('p',device?name+' отключится. Текущая генерация прервётся. Для повторного подключения нужен новый код.':
      'Код '+name+' перестанет действовать.'),
    group('actions',button('Отозвать',null,()=>change({action:'revoke',id},'Доступ отозван'),'danger'),
      button('Отмена',null,close)));
}
function edit(d) {
  const id='device-'+d.id;
  const name=node('input'); name.value=d.alias; name.maxLength=48; name.id='alias';
  name.placeholder=d.info?.engine ?? d.id;
  const nameLabel=node('label','Название сервера'); nameLabel.htmlFor='alias';
  const trust=node('select');trust.id='trust';
  for(const [id,title] of Object.entries(trustNames)) trust.add(new Option(title,id));
  trust.value=d.trust;
  const trustLabel=node('label','Доступ к генерации');trustLabel.htmlFor='trust';
  const limit=node('select'); limit.id='limit';
  for(let i=0;i<=8;i++) limit.add(new Option(i?String(i):'Без очереди',String(i)));
  limit.value=String(d.limit);
  const limitLabel=node('label','Лимит мест в очереди'); limitLabel.htmlFor='limit';
  const queue=d.info?.queue;
  const note=queue ? reasons[queue.reason]+'. Максимум мест для этого сервера: '+queue.limit+'.' : 'Нет данных от устройства.';
  for (const option of limit.options) {
    if (queue && Number(option.value) > queue.limit && Number(option.value)!==d.limit) option.disabled=true;
  }
  modal('Настройки подключения',node('small','ID '+d.id),nameLabel,name,trustLabel,trust,limitLabel,limit,node('p',note+
    (d.noQueue?' Участник отключил очередь.':'')),
    group('actions',button('Отозвать доступ',null,()=>revoke(id,d.alias||d.id),'danger'),
      button('Отмена',null,close),
      button('Сохранить',null,()=>change({action:'settings',id,alias:name.value,trust:trust.value,limit:Number(limit.value)},'Настройки сохранены'),'primary')));
}
const trustNames={blocked:'Ожидает допуска',trusted:'Доверенный'};
function performanceRows(stats) {
  if (!stats || stats.hours!==72) return [];
  const number=(n,unit)=>Number.isFinite(n) ? fmt(n)+unit : '—';
  const timing=n=>n>=1000 ? number(Math.round(n/10)/100,' с') : number(n,' мс');
  const speed=n=>number(n,' ток/с');
  const rows=[];
  const live=stats.live;
  if (live) {
    const context=live.contextLimit>0 && live.contextUsed>=0
      ? fmt(live.contextUsed)+' / '+fmt(live.contextLimit) : '—';
    rows.push(group('sample current',node('b','Сейчас  ·  '+live.model+'  ·  '+speed(live.decodeTps)),
      node('span','Первый токен '+timing(live.ttftMs)),node('span','Выдано '+number(live.generated,' ток.')),
      node('span','Контекст '+context),node('span','Ввод '+speed(live.prefillTps)),
      node('span','Кэш '+number(live.cachePercent,'%')),node('span','Черновик '+number(live.draftPercent,'%'))));
  }
  for (const m of stats.models) {
    const title='72 ч  ·  '+m.model;
    const volume=number(m.outputTokens,' ток.')+(m.countedOutputs<m.requests ? ' ('+m.countedOutputs+' из '+m.requests+')' : '');
    rows.push(group('sample',node('b',title+'  ·  '+fmt(m.requests)+' отв.'),
      node('span','Вывод '+speed(m.decodeTps)),node('span','Первый токен '+timing(m.ttftMs)),
      node('span','Очередь '+timing(m.queueMs)),node('span','Ввод '+speed(m.prefillTps)),
      node('span','Кэш '+number(m.cachePercent,'%')),node('span','Черновик '+number(m.draftPercent,'%')),
      node('span','Выдано '+volume)));
  }
  const h=stats.hardware;
  if (h) {
    const memory=(used,total)=>used>=0 && total>0 ? fmt(Math.round(used/102.4)/10)+' / '+fmt(Math.round(total/102.4)/10)+' ГиБ' : '—';
    rows.push(group('sample',node('b','Нагрузка'),node('span','GPU '+number(h.gpuPercent,'%')),
      node('span',number(h.temperatureC,' °C')),node('span',number(h.powerW,' Вт')),
      node('span','VRAM '+memory(h.vramMiB,h.vramTotalMiB)),node('span','RAM '+memory(h.ramMiB,h.ramTotalMiB))));
  }
  return rows.length ? [group('telemetry',...rows)] : [];
}

function capabilityLabel(caps) {
  if (!caps) return '';
  function support(name) {
    if (caps[name]!==true) return caps[name]===false ? 'нет' : 'неизвестно';
    switch (caps.confidence?.[name]) {
      case 'confirmed': return 'подтверждено';
      case 'declared': return 'заявлено';
      case 'inferred': return 'предполагается';
      default: return 'да';
    }
  }
  return 'Зрение · '+support('vision')+' / Инструменты · '+support('tools');
}

function describeEvent(event) {
  const reasons={stop:'Остановка',restart:'Перезапуск',update:'Установка обновления',
    desktop_lost:'Потеря связи с приложением',engine_unavailable:'Движок не прошёл три проверки',
    process_exit:'Рабочий процесс завершился с ошибкой',worker_offline:'Истёк срок ожидания связи',
    worker_disconnected:'Коннектор отключился',start:'Запуск',start_failed:'Не удалось запустить процесс',
    retry:'Повторный запуск',retry_limit:'Попытки исчерпаны',desktop_error:'Ошибка приложения',
    online:'Сервер в пуле',offline:'Сервер вне пула',gateway_error:'Нет связи со шлюзом',
    gateway_timeout:'Шлюз не ответил вовремя',
    gateway_dns:'Не удалось определить адрес шлюза',
    gateway_tls:'Ошибка TLS при подключении к шлюзу',
    gateway_refused:'Шлюз отклонил соединение',
    gateway_network:'Ошибка сети при подключении к шлюзу',
    gateway_http:'Ответ шлюза с ошибкой',
    gateway_invalid:'Некорректный ответ шлюза',
    load_start:'Началась загрузка модели',
    load_ok:'Модель загружена и проверена',
    load_timeout:'Время загрузки истекло',
    load_cancelled:'Ожидание загрузки отменено',
    load_failed:'Не удалось загрузить модель',
    load_mismatch:'После загрузки модель или контекст не совпали',
    unload_start:'Началась выгрузка модели',
    unload_ok:'Модель выгружена',
    unload_timeout:'Время выгрузки истекло',
    unload_cancelled:'Выгрузка отменена',
    unload_busy:'Выгрузка пропущена из-за занятости',
    unload_failed:'Выгрузка не подтверждена',
    model_missing:'Модель исчезла из памяти',
    model_invalid:'Изменилась модель или экземпляр движка',
    model_status:'Движок не подтвердил состояние модели',
    model_unconfirmed:'Штатная выгрузка не подтверждена',
    job_start:'Принято задание',
    job_engine:'Задание передано на обработку',
    job_upload:'Началась передача результата',
    job_ok:'Шлюз принял результат',
    job_engine_failed:'Ошибка движка',
    job_download_failed:'Ошибка получения задания',
    job_upload_failed:'Не удалось передать результат',
    job_cancelled:'Обработка отменена',
    job_timeout:'Истекло время обработки',
    job_invalid:'Задание отклонено коннектором'};
  const updates={enabled:'включено',disabled:'выключено',checking:'проверка',downloading:'загрузка',
    ready:'готово',installing:'установка',unknown:'нет данных'};
  const fields=[reasons[event.reason] ?? 'Причина неизвестна'];
  if (event.requestId) fields.push('ID '+event.requestId);
  if (Number.isInteger(event.durationMs)) fields.push(event.durationMs+' мс');
  if (Number.isInteger(event.exitCode) && event.exitCode!==0) {
    const http=/^(job_|gateway_http|load_|unload_)/.test(event.reason);
    fields.push((http?'HTTP ':'код ')+event.exitCode);
  }
  if (event.update) fields.push('обновление — '+updates[event.update]);
  return fields.join(' · ');
}

async function viewDiagnostics(id) {
  try {
    const report=await api(null,'diagnostics/'+id);
    modal('Журнал устройства',node('small','Коннектор v'+report.version+' · получено '+date(report.time)),
      ...report.entries.slice().reverse().map(e=>group('report-entry',
        node('small',new Date(e.time).toLocaleString('ru-RU')),
        node('span',describeEvent({...e,exitCode:e.code || undefined})))),
      group('actions',button('Закрыть',null,close)));
  } catch (error) { notice(error.message); }
}

function diagnosticsRow(d) {
  const event=d.lastDisconnect;
  if (!event && !d.diagnostics) return [];
  const row=group('sample diagnostics');
  if (event) row.append(node('b','Последнее отключение · '+date(event.time)),node('span',describeEvent(event)));
  if (d.diagnostics) row.append(button('Журнал устройства',null,()=>viewDiagnostics(d.id)),
    node('small',date(d.diagnostics.time)+' · событий '+d.diagnostics.count));
  return [row];
}

function deviceRow(d) {
  const info=d.info;
  const name=d.alias||info?.engine||'Новый сервер';
  const member=state.accounts.find(a=>a.devices.includes(d.id));
  const hardware=info?.gpu ? info.gpu+' · '+Math.round(info.vramMiB/1024)+' ГБ' : '';
  const version=d.online && (d.connectorVersion ? 'Коннектор v'+d.connectorVersion : 'Версия неизвестна');
  const caption=[member?.name,hardware,d.id,version].filter(Boolean).join(' · ');
  const status=!d.online?'Офлайн':d.localPaused?'Пауза участника':d.paused?'На паузе':d.busy?'Занят':'Свободен';
  const models=info?.models ?? (info ? [{id:info.model,context:info.context}] : []);
  const sub=!d.online && d.lastSeen?date(d.lastSeen):d.inFlight?'Генерация':d.paused&&d.localPaused?'И пауза шлюза':'';
  return group('grid',
    group('',node('b',name),node('small',caption),node('small',trustNames[d.trust]),node('small',info?.description||'')),
    group('',...models.map(m=>group('',node('b',m.id),node('small',fmt(m.context)+' ток.'),
      node('small',capabilityLabel(d.capabilitiesByModel?.[m.id])))),
      node('small',d.alias?info?.engine||'':'')),
    group('',node('span',status,'badge '+(!d.online?'':!d.accepting?'paused':d.busy?'busy':'on')),node('small',sub)),
    group('',node('b',String(d.phantom)),node('small',d.noQueue?'Выкл. участником':d.limit?'Авто · до '+d.limit:'Отключена')),
    group('actions',button(d.paused?'Снять':'Пауза',d.paused?'play':'pause',
      ()=>change({action:'settings',id:'device-'+d.id,paused:!d.paused},d.paused?'Пауза шлюза снята':'Новые задачи приостановлены'),
      '',d.paused?'Снять паузу шлюза':'Поставить на паузу'),
      button('','edit',()=>edit(d),'icon','Настройки '+name)),
    ...diagnosticsRow(d),...performanceRows(d.performance));
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); }
  catch { throw Error('Браузер запретил копирование. Выделите текст вручную.'); }
  if (el('modal').open) el('message').textContent='Скопировано';
  else notice('Адрес скопирован');
}
function modelRow(m) {
  const url=new URL('../'+m.path,location.href).href;
  return group('item',group('',node('b',m.id),node('small','Слотов свободно '+m.free_slots+'/'+m.total_slots+
    ' · в очереди '+m.queued+'/'+m.phantom_slots+' · лимит приёма '+m.admission_slots)),
    button('Адрес','copy',()=>copy(url),'',url));
}
function invitationRow(invite) {
  const id=invite.id.slice(7);
  return group('item',group('',node('b','ID · '+id),node('small','До '+date(invite.until))),
    button('Отозвать',null,()=>revoke(invite.id,id),'danger'));
}
function deleteMember(a) {
  const confirm=node('input');
  confirm.id='confirm-login';
  confirm.autocomplete='off';
  confirm.autocapitalize='none';
  confirm.spellcheck=false;
  const label=node('label','Для подтверждения введите логин «'+a.name+'»');
  label.htmlFor=confirm.id;
  const remove=button('Удалить участника',null,()=>change(
    {action:'delete_member',name:a.name,accountId:a.accountId,confirm:confirm.value},
    'Участник '+a.name+' удалён. Логин свободен.'),'danger');
  remove.disabled=true;
  confirm.oninput=()=>{remove.disabled=confirm.value!==a.name;};
  modal('Удалить участника?',
    node('p','Все сеансы завершатся. Личный ключ Shoggoth и ключи серверов будут отозваны. Генерации на этих серверах прервутся.'),
    node('p','Логин освободится для новой регистрации. Записи в журнале сохранятся. Отменить удаление нельзя.'),
    label,confirm,group('actions',button('Отмена',null,close),remove));
  confirm.focus();
}
function accountRow(a) {
  const label=a.suspended?'Разблокировать':'Заблокировать';
  const toggle=button(label,null,()=>modal(label+' участника?',node('p',a.suspended?
    'Участник сможет войти, получить новый ключ Shoggoth и подключить свои устройства заново.':'Завершатся все сеансы. Личный ключ Shoggoth и ключи устройств будут отозваны. Генерации на этих устройствах прервутся.'),
    group('actions',button('Отмена',null,close),button(label,null,()=>change(
      {action:'suspend',name:a.name,accountId:a.accountId,suspended:!a.suspended},'Настройки участника изменены'),'primary'))));
  return group('item',group('',node('b',a.name),node('small','Устройств: '+a.devices.length+' · '+date(a.created)+(a.hasHarnessKey?' · Ключ Shoggoth выдан':''))),
    group('actions',toggle,button('Удалить',null,()=>deleteMember(a),'danger')));
}
function fill(id,items,render,empty) {
  el(id).replaceChildren(...(items.length?items.map(render):[node('div',empty,'empty')]));
}
function draw() {
  fill('events',state.events,e=>group('item',node('small',date(e.time)),node('b',e.action),node('span',e.subject),node('small',e.actor)),'Событий пока нет');
  const {devices,models,invites}=state;
  const pool=devices.filter(d=>d.accepting);
  el('online').textContent=devices.filter(d=>d.online).length;
  const online=state.onlineMembers ?? [];
  el('presence').hidden=!online.length;
  el('presence-title').textContent='Сейчас онлайн · '+online.length;
  el('online-members').replaceChildren(...online.map(({name,versions})=>{
    const text=versions.length ? 'v'+versions.join(' · v') : 'версия неизвестна';
    return node('span','@'+name+'  ·  '+text,'tag');
  }));
  el('total').textContent='Всего: '+devices.length;
  el('free').textContent=pool.filter(d=>!d.busy).length;
  el('physical').textContent='В пуле: '+pool.length;
  el('queued').textContent=models.reduce((n,m)=>n+m.queued,0);
  el('waiting').textContent='Мест: '+pool.reduce((n,d)=>n+d.phantom,0);
  const visible=devices.filter(d=>filter==='all'||(filter==='offline'?!d.online:filter==='active'?d.accepting:d.online&&!d.accepting));
  const signature=JSON.stringify([state.accounts,visible.map(d=>({...d,lastSeen:d.online?null:d.lastSeen}))]);
  if (lastCards!==signature) {
    fill('devices',visible,deviceRow,devices.length?'Нет устройств с таким статусом.':'Пригласите участника, чтобы подключить первый сервер.');
    lastCards=signature;
  }
  fill('models',models,modelRow,'Сейчас нет доступных моделей.');
  fill('invites',invites,invitationRow,'Нет активных приглашений.');
  fill('accounts',state.accounts,accountRow,'Здесь появятся зарегистрированные участники.');
}
el('filters').onclick=e=>{
  if (!e.target.dataset.filter) return;
  filter=e.target.dataset.filter;
  for(const b of el('filters').children) b.setAttribute('aria-pressed',String(b===e.target));
  draw();
};
el('invite').onclick=async()=>{
  el('invite').disabled=true;
  try {
    const result=await api({action:'invite'});
    const code=node('div',result.code); code.id='code';
    const url=new URL('../account/#join='+result.link,location.href).href;
    const link=node('div',url); link.id='link';
    const file=button('Скачать invite.shoggoth',null,()=>{
      const invitation=JSON.stringify({version:1,url,code:result.code,until:result.until});
      const href=URL.createObjectURL(new Blob([invitation],{type:'application/json'}));
      const download=document.createElement('a');
      download.href=href;
      download.download='invite.shoggoth';
      download.click();
      setTimeout(()=>URL.revokeObjectURL(href),30000);
      file.textContent='Скачать ещё раз';
    },'primary');
    file.id='downloadInvite';
    const separate=node('details');
    separate.append(node('summary','Передать ссылку и код отдельно'),
      node('p','Для веб-кабинета и старых версий коннектора. Отправьте эти две части разными каналами.'),
      link,button('Копировать ссылку','copy',()=>copy(url)),code,button('Копировать код','copy',()=>copy(result.code)));
    modal('Приглашение готово',node('p','Одна регистрация до '+date(result.until)+'.'),
      file,node('p','В файле уже есть ссылка и код. Отправьте его лично получателю. Зарегистрироваться сможет любой, у кого есть файл.'),
      node('p','Получателю достаточно открыть файл в Shoggoth Connector 1.6.1 или новее и придумать логин и пароль.'),
      separate,node('p','После закрытия окна скачать этот файл повторно нельзя.'),
      group('actions',button('Закрыть',null,close)));
    await refresh();
  } catch (e) {notice(e.message);}
  finally {el('invite').disabled=false;}
};
setInterval(()=>{if(key && state && !document.hidden) refresh();},4000);
document.addEventListener('visibilitychange',()=>{if(key && !document.hidden) refresh();});
