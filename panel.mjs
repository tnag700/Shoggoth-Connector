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
  for (const id of ['devices','models','invites','accounts','events','projects']) el(id).replaceChildren();
  close();
  el('key').focus();
}
el('logout').onclick=()=>{
  void fetch('logout',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key}}).catch(()=>{});
  logout();
};

async function api(body) {
  const session=key;
  let r;
  try {
    r=await fetch(body?'change':'state',{method:body?'POST':'GET',cache:'no-store',redirect:'error',
      headers:{Authorization:'Bearer '+session,'Content-Type':'application/json'},
      body:body ? JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)});
  } catch { throw Error('Нет связи со шлюзом. Проверьте подключение.'); }
  if (session!==key) throw Error('Сеанс завершён.');
  if (r.status===401) {
    logout();
    el('authError').textContent='Сеанс завершён. Войдите заново.';
    throw Error('Проверьте ключ администратора.');
  }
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
  const admin=el('key').value.trim(),code=el('otp').value;
  el('key').value=el('otp').value='';
  el('authError').textContent='';
  try {
    const r=await fetch('login',{method:'POST',redirect:'error',
      headers:{Authorization:'Bearer '+admin,'Content-Type':'application/json'},body:JSON.stringify({code})});
    if(!r.ok) throw Error(r.status===429?'Слишком много попыток. Подождите минуту.':'Проверьте ключ и введите новый код из приложения.');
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
  name.placeholder=d.info?.gpu ?? d.id;
  const nameLabel=node('label','Название устройства'); nameLabel.htmlFor='alias';
  const trust=node('select');trust.id='trust';
  for(const [id,title] of Object.entries(trustNames)) trust.add(new Option(title,id));
  trust.value=d.trust;
  const trustLabel=node('label','Доступ к генерации');trustLabel.htmlFor='trust';
  const limit=node('select'); limit.id='limit';
  for(let i=0;i<=8;i++) limit.add(new Option(i?String(i):'Без очереди',String(i)));
  limit.value=String(d.limit);
  const limitLabel=node('label','Лимит мест в очереди'); limitLabel.htmlFor='limit';
  const queue=d.info?.queue;
  const note=queue ? reasons[queue.reason]+'. Максимум мест для этой карты: '+queue.limit+'.' : 'Нет данных от устройства.';
  for (const option of limit.options) {
    if (queue && Number(option.value) > queue.limit && Number(option.value)!==d.limit) option.disabled=true;
  }
  modal('Настройки подключения',node('small','ID '+d.id),nameLabel,name,trustLabel,trust,limitLabel,limit,node('p',note+
    (d.noQueue?' Участник отключил очередь.':'')),
    group('actions',button('Отозвать доступ',null,()=>revoke(id,d.alias||d.info?.gpu||d.id),'danger'),
      button('Отмена',null,close),
      button('Сохранить',null,()=>change({action:'settings',id,alias:name.value,trust:trust.value,limit:Number(limit.value)},'Настройки сохранены'),'primary')));
}
const trustNames={blocked:'Ожидает допуска',project:'Только выбранные проекты',trusted:'Доверенная'};
function editProject(p) {
  const items=[];
  function field(id,title,value,max,min=0) {
    const label=node('label',title),input=node('input');
    input.id=id; label.htmlFor=id; input.value=value;
    if(max) { input.type='number'; input.min=min; input.max=max; input.required=true; }
    else {input.maxLength=48;input.required=true;}
    items.push(label,input);
    return input;
  }
  const name=field('projectName','Название проекта',p?.name||'');
  const requests=field('requests','Запросов в сутки · 0 без лимита',p?.requests??1000,1000000);
  const tokens=field('tokens','Бюджет выходных токенов в сутки · 0 без лимита',p?.tokens??0,1000000000);
  const seconds=field('seconds','Время генерации в секундах',p?.seconds??600,600,1);
  items.push(node('small','Списываем указанный в запросе максимум токенов при приёме. При бюджете нужен max_tokens или max_completion_tokens.'));
  const selected=[];
  if(p?.devices===null) items.push(node('p','Общий ключ использует все доверенные устройства.'));
  else {
    items.push(node('p','Отметьте разрешённые карты. Устройствам нужно дать допуск в настройках подключения.'));
    for (const d of state.devices){
      const box=node('input');box.type='checkbox';box.value=d.id;box.checked=!!p?.devices.includes(d.id);
      selected.push(box);
      const label=node('label',undefined,'choice');
      label.append(box,node('span',(d.alias||d.info?.gpu||d.id)+' · '+d.id+' · '+trustNames[d.trust]));
      items.push(label);
    }
  }
  const save=async()=>{
    for(const input of [name,requests,tokens,seconds]) if(!input.reportValidity()) return;
    const devices=p?.devices===null?null:selected.filter(x=>x.checked).map(x=>x.value);
    const result=await api({action:p?'project-edit':'project-create',id:p?.id,name:name.value.trim(),devices,
      requests:Number(requests.value),tokens:Number(tokens.value),seconds:Number(seconds.value)});
    if(result.token) {
      const code=node('code',result.token);code.id='projectKey';
      modal('Ключ проекта',node('p','Сохраните его сейчас. Вставьте в поле «Ключ харнеса» в настройках шлюза.'),code,
        group('actions',button('Копировать',null,()=>copy(result.token),'primary'),button('Закрыть',null,close)));
    } else close();
    await refresh();
  };
  modal(p?'Настройки проекта':'Новый ключ проекта',...items,
    group('actions',button('Отмена',null,close),button(p?'Сохранить':'Создать',null,save,'primary')));
}
el('newProject').onclick=()=>editProject();
function projectRow(p) {
  return group('item',group('',node('b',p.name),node('small',p.id+' · '+(p.devices===null?'Доверенные карты':'Карт выбрано '+p.devices.length)),
    node('small','Запросы '+p.usedRequests+' / '+(p.requests||'∞')+' · Токены '+p.usedTokens+' / '+(p.tokens||'∞')+' · '+p.seconds+' с')),
    group('actions',button('Настроить',null,()=>editProject(p)),button('Отозвать',null,()=>{
      if(confirm('Отозвать ключ «'+p.name+'»? Подключённые харнесы потеряют доступ.'))
        return change({action:'project-revoke',id:p.id},'Ключ отозван');
    },'danger')));
}
function deviceRow(d) {
  const info=d.info;
  const name=d.alias||info?.gpu?.replace(/^NVIDIA (GeForce )?/,'')||'Новая карта';
  const member=state.accounts.find(a=>a.devices.includes(d.id));
  const caption=(member ? member.name+' · ' : '')+(info ? (d.alias ? info.gpu+' · ' : '')+Math.round(info.vramMiB/1024)+' ГБ · '+d.id : d.id);
  const status=!d.online?'Офлайн':d.localPaused?'Пауза участника':d.paused?'На паузе':d.busy?'Занята':'Свободна';
  const sub=!d.online && d.lastSeen?date(d.lastSeen):d.inFlight?'Генерация':d.paused&&d.localPaused?'И пауза шлюза':'';
  return group('grid',
    group('',node('b',name),node('small',caption),node('small',trustNames[d.trust])),
    group('',node('b',info?.model||'—'),node('small',info?info.engine+' · '+fmt(info.context)+' ток.':'')),
    group('',node('span',status,'badge '+(!d.online?'':!d.accepting?'paused':d.busy?'busy':'on')),node('small',sub)),
    group('',node('b',String(d.phantom)),node('small',d.noQueue?'Выкл. участником':d.limit?'Авто · до '+d.limit:'Отключена')),
    group('actions',button(d.paused?'Снять':'Пауза',d.paused?'play':'pause',
      ()=>change({action:'settings',id:'device-'+d.id,paused:!d.paused},d.paused?'Пауза шлюза снята':'Новые задачи приостановлены'),
      '',d.paused?'Снять паузу шлюза':'Поставить на паузу'),
      button('','edit',()=>edit(d),'icon','Настройки '+name)));
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); }
  catch { throw Error('Браузер запретил копирование. Выделите текст вручную.'); }
  if (el('modal').open) el('message').textContent='Скопировано';
  else notice('Адрес скопирован');
}
function modelRow(m) {
  const url=new URL('../'+m.path,location.href).href;
  return group('item',group('',node('b',m.id),node('small','GPU свободно '+m.free_slots+'/'+m.total_slots+
    ' · в очереди '+m.queued+'/'+m.phantom_slots+' · лимит приёма '+m.admission_slots)),
    button('Адрес','copy',()=>copy(url),'',url));
}
function invitationRow(invite) {
  const id=invite.id.slice(7);
  return group('item',group('',node('b','ID · '+id),node('small','До '+date(invite.until))),
    button('Отозвать',null,()=>revoke(invite.id,id),'danger'));
}
function accountRow(a) {
  const label=a.suspended?'Разблокировать':'Заблокировать';
  return group('item',group('',node('b',a.name),node('small','Устройств: '+a.devices.length+' · '+date(a.created))),
    button(label,null,()=>modal(label+' участника?',node('p',a.suspended?
      'Участник сможет войти и подключить свои устройства заново.':'Сеансы и ключи устройств будут отозваны. Активные генерации прервутся.'),
      group('actions',button('Отмена',null,close),button(label,null,()=>change(
        {action:'suspend',name:a.name,suspended:!a.suspended},'Настройки участника изменены'),'primary')))));
}
function fill(id,items,render,empty) {
  el(id).replaceChildren(...(items.length?items.map(render):[node('div',empty,'empty')]));
}
function draw() {
  fill('projects',state.projects,projectRow,'Нет активных ключей');
  fill('events',state.events,e=>group('item',node('small',date(e.time)),node('b',e.action),node('span',e.subject),node('small',e.actor)),'Событий пока нет');
  const {devices,models,invites}=state;
  const sum=k=>models.reduce((n,m)=>n+m[k],0);
  el('online').textContent=devices.filter(d=>d.online).length;
  el('total').textContent='Всего: '+devices.length;
  el('free').textContent=sum('free_slots');
  el('physical').textContent='В пуле: '+sum('total_slots');
  el('queued').textContent=sum('queued');
  el('waiting').textContent='Мест: '+sum('phantom_slots');
  const visible=devices.filter(d=>filter==='all'||(filter==='offline'?!d.online:filter==='active'?d.accepting:d.online&&!d.accepting));
  const signature=JSON.stringify([state.accounts,visible.map(d=>({...d,lastSeen:d.online?null:d.lastSeen}))]);
  if (lastCards!==signature) {
    fill('devices',visible,deviceRow,devices.length?'Нет устройств с таким статусом.':'Пригласите участника, чтобы подключить первую карту.');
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
    modal('Одноразовое приглашение',node('p','Для регистрации нужны обе части. Действует до '+date(result.until)+'.'),
      link,button('Копировать ссылку','copy',()=>copy(url)),code,button('Копировать код','copy',()=>copy(result.code)),
      node('p','Передайте ссылку и код по разным каналам. После закрытия окна их нельзя посмотреть снова.'),
      group('actions',button('Закрыть',null,close,'primary')));
    await refresh();
  } catch (e) {notice(e.message);}
  finally {el('invite').disabled=false;}
};
setInterval(()=>{if(key && state && !document.hidden) refresh();},4000);
document.addEventListener('visibilitychange',()=>{if(key && !document.hidden) refresh();});
