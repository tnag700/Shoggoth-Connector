const el=id=>document.getElementById(id);
// A participant may paste a new invitation while the login page is open.
window.addEventListener('hashchange',()=>{
  if(new URLSearchParams(location.hash.slice(1)).has('join')) location.reload();
});
const link=new URLSearchParams(location.hash.slice(1)).get('join');
const registering=!!link;
if(location.hash) history.replaceState(null,'',location.pathname);
let session='',deviceUntil=0,devicesBeforePair=[];
const errors={login_failed:'Не удалось войти. Проверьте имя и пароль.',name_taken:'Это имя уже занято.',
  invalid_credentials:'Проверьте имя и длину пароля.',invalid_invitation:'Ссылка или код недействительны. Проверьте обе части приглашения и его срок.',
  retry_later:'Слишком много попыток. Попробуйте через минуту.',login_required:'Сеанс завершён. Войдите заново.'};

async function request(path,body={}) {
  const r=await fetch(path,{method:'POST',redirect:'error',cache:'no-store',
    headers:{'Content-Type':'application/json',...(session ? {Authorization:'Bearer '+session} : {})},body:JSON.stringify(body)});
  const result=await r.json();
  if (r.status===401 && session) location.replace(location.pathname);
  if (!r.ok) throw Error(errors[result.error?.message] || 'Не удалось выполнить запрос.');
  return result;
}
function clearCode() {
  deviceUntil=0;
  el('token').textContent='';
  el('pairing').hidden=true;
}
function deviceRow(d) {
  const row=document.createElement('div');
  row.className='item';
  const label=document.createElement('div');
  label.textContent=d.alias || d.info?.gpu || 'Новая карта';
  const meta=document.createElement('small');
  meta.textContent=[d.id,d.info?.model,!d.online?'Офлайн':!d.accepting?'Пауза':d.busy?'В работе':'Свободна'].filter(Boolean).join(' · ');
  label.append(meta);
  const revoke=document.createElement('button');
  revoke.className='danger';
  revoke.textContent='Отвязать';
  revoke.onclick=async()=>{
    if(!confirm('Отозвать ключ этой карты? Генерация прервётся.')) return;
    try {await request('revoke',{id:d.id});await refresh();}
    catch(e){el('warning').textContent=e.message;}
  };
  row.append(label,revoke);
  return row;
}
async function refresh() {
  const {name,devices}=await request('devices');
  el('identity').textContent='Аккаунт · '+name;
  if (deviceUntil && devices.some(d=>!devicesBeforePair.includes(d.id))) clearCode();
  devicesBeforePair=devices.map(d=>d.id);
  el('devices').replaceChildren(...devices.map(deviceRow));
  if(!devices.length){
    const blank=document.createElement('div');
    blank.className='empty';blank.textContent='Пока нет подключённых карт.';
    el('devices').append(blank);
  }
  el('warning').textContent='';
}
async function pair(){
  const {code,until}=await request('pair');
  deviceUntil=until;
  el('pairing').hidden=false;
  el('copy').textContent='Копировать код';
  el('token').textContent=code;
  el('expiry').textContent='До '+new Date(until).toLocaleTimeString('ru-RU')+' · новый код отменит предыдущий';
}
if(registering){
  el('invite').hidden=false;
  el('code').required=true;
  el('password').autocomplete='new-password';
  el('title').textContent='Регистрация';
  el('lead').textContent='Введите код для этой ссылки. Его отправляет администратор отдельным сообщением.';
  el('submit').textContent='Создать аккаунт';
}
el('form').onsubmit=async e=>{
  e.preventDefault();
  el('submit').disabled=true;
  try {
    const body={name:el('name').value.trim(),password:el('password').value};
    if(registering) Object.assign(body,{link,code:el('code').value.trim().toLowerCase()});
    const result=await request(registering?'register':'login',body);
    session=result.token;
    el('password').value=el('code').value='';
    el('auth').hidden=true;
    el('cabinet').hidden=el('logout').hidden=false;
    await refresh();
    if(registering) await pair();
  } catch(e){el(session?'warning':'error').textContent=e.message;}
  finally {el('submit').disabled=false;}
};
el('copy').onclick=async()=>{
  try {await navigator.clipboard.writeText(el('token').textContent);el('copy').textContent='Скопировано';}
  catch {el('warning').textContent='Выделите код и скопируйте вручную.';}
};
el('pair').onclick=async()=>{try{await pair();}catch(e){el('warning').textContent=e.message;}};
el('refresh').onclick=()=>refresh().catch(e=>el('warning').textContent=e.message);
el('logout').onclick=async()=>{try{await request('logout');}finally{session='';location.replace(location.pathname);}};
setInterval(()=>{
  if(deviceUntil && Date.now()>=deviceUntil) clearCode();
  if(session && !document.hidden) refresh().catch(e=>el('warning').textContent=e.message);
},5000);
