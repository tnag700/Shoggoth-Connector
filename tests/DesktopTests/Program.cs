using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using ShoggothConnector;

if (Environment.GetEnvironmentVariable("SHOGGOTH_TEST_DESKTOP") is string fixture &&
    DesktopWatch.RunIfWatcher(args,Path.Combine(fixture,"ShoggothGateway","private"))) return;
if (await DesktopWatchTests.RunFixture(args)) return;

if (args is ["--compare-updates",var previousZip,var targetZip])
{
    await UpdateDeltaTests.Compare(previousZip,targetZip);
    return;
}

// This runner only talks to the loopback fixture created by desktop.integration.mjs.
var url=new Uri(args[0]);
if (!url.IsLoopback) throw new InvalidOperationException();
var directory=Path.Combine(args[1],"ShoggothGateway","private");
Directory.CreateDirectory(directory);
await UpdateTests.Run(directory);
await UpdateDeltaTests.Run(directory);
EfficiencyTests.Run();
DiagnosticTests.Run(directory);
var invite=Invitation.Read(Path.Combine(args[1],"invite.shoggoth"));
var legacy=Invitation.Read(Path.Combine(args[1],"legacy.shoggoth"));
Check(legacy.Link==invite.Link && legacy.Code==null && invite.Code?.Length==20,"Неверный формат приглашения");
Check(invite.Until>DateTimeOffset.UtcNow,"Срок приглашения потерян");
var forwarded=Invitation.Decode(invite.Encode());
Check(forwarded.Code==invite.Code && forwarded.Link==invite.Link && forwarded.Until==invite.Until,"Потеря данных при передаче в трей");
Check(Invitation.Decode(legacy.Encode()).Code==null,"У старого файла появился код");
void Reject(string text)
{
    try { Invitation.Decode(text); throw new Exception("Принято некорректное приглашение"); }
    catch (ArgumentException) { }
}
Reject("https://example.invalid/account/#join="+invite.Link);
Reject(invite.Encode().Replace(Worker.Gateway,"https://example.invalid/"));
Reject(invite.Encode().Replace(invite.Code!,"no"));
Reject(invite.Encode().Replace("\"version\":1","\"version\":2"));
Reject("{");
Reject("{}");
var oversized=Path.Combine(args[1],"large.shoggoth");
File.WriteAllText(oversized,legacy.Encode()+new string(' ',1024));
try { Invitation.Read(oversized); throw new Exception("Слишком большой файл принят"); }
catch (InvalidDataException) { }
var password=Guid.NewGuid().ToString("N");
using (var signup=new Account(directory,new LocalGateway(url)))
{
    try { await signup.SignIn("admin",password,true,forwarded.Link,forwarded.Code); throw new Exception("Принят служебный логин"); }
    catch (ArgumentException) { }
    await signup.SignIn("contributor",password,true,forwarded.Link,forwarded.Code);
    Check((await signup.Refresh()).Devices.Length==0,"Неверный список устройств");
    Check(await signup.SendPresence(CancellationToken.None),"Версия приложения не отправлена");
    var readers=await signup.Overview(CancellationToken.None);
    Check(readers.Servers.Length==0 && readers.VisibleMembers.Single().Login=="@contributor" &&
        readers.VisibleMembers.Single().VersionLabel=="v"+Updates.Current.ToString(3),"Вход без сервера не виден");
    Check(new GatewayOverview([],[]).VisibleMembers.Length==0,"Обзор старого шлюза");
    Check(new PoolRequest("qwen",15).QueueLabel=="qwen","Старый шлюз не сообщает позицию");
    Check(new PoolRequest("qwen",15,2,1).QueueLabel=="qwen  ·  место 2  ·  впереди 1","Позиция в очереди шлюза");
    Check(new PoolRequest("qwen",15,2,2).QueueLabel=="qwen","Противоречивая позиция");
    Check(new PoolRequest("qwen",15,0,-1).QueueLabel=="qwen","Недопустимый номер в очереди");
    Check((readers with {OnlineMembers=[new("bad",["<bad>"])]}).VisibleMembers.Length==0,"Некорректная версия в списке");
}
using (var replay=new Account(args[1],new LocalGateway(url)))
{
    try { await replay.SignIn("second",password,false,invite.Link,invite.Code); throw new Exception("Повторная регистрация"); }
    catch (InvalidOperationException ex) when (ex.Message.Contains("Приглашение")) { }
    Check(!replay.HasSession,"Повторное открытие создало сеанс");
}
using var account=new Account(directory,new LocalGateway(url));
Check((await account.Refresh()).Name=="contributor","Сеанс не восстановлен");
using var first=new Worker(storage:directory);
var relay=new LocalGateway(url);
using var second=new Worker(Guid.NewGuid().ToString("N"),directory,relay);
using var http=new HttpClient { BaseAddress=url };
Check(Worker.HarnessUrl==Worker.Gateway+"v1","Неверный URL подключения харнеса");
async Task<HttpStatusCode> Capacity(string key)
{
    using var request=new HttpRequestMessage(HttpMethod.Get,"v1/capacity");
    request.Headers.Authorization=new("Bearer",key);
    using var response=await http.SendAsync(request);
    return response.StatusCode;
}
Check(!account.HasHarnessKey,"Ключ появился без команды пользователя");
var empty=await account.Overview(CancellationToken.None);
empty.Validate();
Check(empty.Servers.Length==0 && empty.Queue.Length==0 && !account.HasHarnessKey,"Неверный пустой обзор");
try
{
    await account.Overview(new CancellationToken(true));
    throw new Exception("Отмена обновления не сработала");
}
catch (OperationCanceledException) { }
var multi=new GatewayOverview([
    new("abcdef123456",null,"Basalt","",[new("a",4096),new("b",8192)],false,2,new("b",73)),
    new("fedcba654321","user","OpenAI","",[new("a",2048)],true,0,null)
],[new("a",7)]);
multi.Validate();
var coldServer=System.Text.Json.JsonSerializer.Deserialize<PoolServer>("""
    {"id":"abcdef123456","engine":"Basalt","models":[{"id":"qwen","context":4096,
     "capabilities":{"loadState":"loadable"}}],"available":false,"active":null}
    """,System.Text.Json.JsonSerializerOptions.Web)!;
Check(coldServer.Status=="Выгружена · запуск по запросу" && coldServer.StatusHint.Contains("запрос на генерацию"),"Выгрузка не означает занятость");
Check(new GatewayOverview([coldServer],[]).Free==0,"Выгруженный сервер не свободен");
PoolServer ForState(string state,PoolRequest? active=null) => coldServer with {
    Models=[new("qwen",4096,Capabilities:new ModelCapabilities(LoadState:state))], Active=active
};
var request=new PoolRequest("qwen",73);
Check(ForState("loading",request).Status=="Загружается · 01:13","Ожидание загрузки не означает генерацию");
Check(ForState("ready",request).Status=="Генерация · 01:13","Генерация после загрузки");
Check(ForState("failed").Status=="Ошибка загрузки","Ошибка запуска");
Check(ForState("paused").Status=="Приостановлен","Пауза");
var legacyServer=multi.Servers[1];
Check(legacyServer.Status=="Свободен" && (legacyServer with { Available=false }).Status=="Занят","Совместимость со старым шлюзом");
Check((legacyServer with { Available=false,LocalLoadState="loadable" }).Status==coldServer.Status,"Локальная выгрузка на старом шлюзе");
var memberDevice=new MemberDevice("abcdef123456","",true,true,true,"trusted",null) {
    InFlight=true,CapabilitiesByModel=new() { ["qwen"]=new(LoadState:"loading") }
};
Check(memberDevice.Status=="Загружается" && (memberDevice with {Accepting=false}).Status=="Приостановлен","Приоритет паузы в аккаунте");
Check(first.Options.IdleMinutes==15,"Неверный интервал по умолчанию");
Check(Settings.TryParseIdleMinutes("15",out int minimum) && minimum==15,"Минимальный простой");
Check(Settings.TryParseIdleMinutes("1440",out int maximum) && maximum==1440,"Максимальный простой");
foreach (string value in new[]{"","14","0","-1","15.5","1441","30 мин","99999999999"})
    Check(!Settings.TryParseIdleMinutes(value,out _),"Принят неверный интервал "+value);
var oldProfile=Path.Combine(directory,"old-timer");
Directory.CreateDirectory(oldProfile);
File.WriteAllText(Path.Combine(oldProfile,"ui.json"),"""{"idleMinutes":7,"loadTimeoutSeconds":1,"theme":"dark"}""");
using (var old=new Worker(storage:oldProfile))
{
    Check(old.Options is { IdleMinutes:15, Theme:"dark" },"Не перенесены старые настройки");
    try { old.Configure(old.Options with { IdleMinutes=14 },"",false); throw new Exception("Сохранён слишком короткий интервал"); }
    catch (ArgumentException) { }
    old.Configure(old.Options,"",false);
    Check(!File.ReadAllText(Path.Combine(oldProfile,"ui.json")).Contains("loadTimeoutSeconds"),"Остался локальный срок загрузки");
}
Check(!new Settings().ShareHardware,"Публикация нагрузки должна быть добровольной");
var measured=multi.Servers[0] with {
    Performance=new(72,[new("b",2,123,1,87,1040,458,0,30,0)],new(85,800,400,4096,8192,900,60,55))
};
Check(measured.DisplayModels[0].History==null && measured.DisplayModels[1].History?.Requests==2,"Замеры разных моделей смешаны");
Check(measured.Current?.Occupancy==50 && (measured with {Active=null}).Current==null,"Устаревший контекст");
Check(ModelStats.Rate(null)=="—" && ModelStats.Percent(0)=="0%","Нет данных и ноль должны различаться");
Check(multi.ModelCount==2 && multi.Free==1 && multi.Servers[0].Active!.Duration=="01:13" &&
    multi.Queue[0].Duration=="00:07","Неверные счётчики или время запроса");
try
{
    (multi with {Servers=[multi.Servers[0] with {Id="short"}]}).Validate();
    throw new Exception("Принят некорректный ответ шлюза");
}
catch (InvalidDataException) { }
var originalKey=await account.GetHarnessKey();
Check(account.HasHarnessKey && await Capacity(originalKey)==HttpStatusCode.OK,"Не удалось получить слоты шлюза");
using (var reopened=new Account(directory,new LocalGateway(url)))
{
    Check((await reopened.Refresh()).HasHarnessKey,"Статус ключа не восстановился");
    Check(await reopened.GetHarnessKey()==originalKey,"Повторное копирование сменило ключ");
    await reopened.RevokeHarnessKey();
    Check(!reopened.HasHarnessKey && await Capacity(originalKey)==HttpStatusCode.Unauthorized,"Ключ не отозван");
}
var harnessKey=await account.GetHarnessKey();
Check(harnessKey!=originalKey && await Capacity(harnessKey)==HttpStatusCode.OK,"Новый ключ не работает");
var workers=new[]{first,second};
try
{
    try
    {
        await second.Attach(account);
        throw new Exception("Привязан сервер с несохранённым адресом");
    }
    catch (InvalidOperationException) { }
    var unconfigured=await first.Inspect();
    Check(unconfigured.NeedsServer,"Пустой адрес должен требовать явного выбора сервера");
    try
    {
        first.Start(unconfigured);
        throw new Exception("Запущена публикация без сохранённого адреса");
    }
    catch (InvalidOperationException) { }
    for(int i=0;i<workers.Length;i++)
    {
        var w=workers[i];
        var address=args[2+i];
        var secret="engine-"+i;
        var models=await w.Discover(address,secret,false,"auto");
        Check(models.Models.Single()=="model-"+i,"Неверная модель сервера");
        Check(ModelList.CanManage(models.LoadingModel,models.Models,"auto")==(i==0),"Управление в каталоге не соответствует движку");
        Check(!ModelList.CanManage(models.LoadingModel,[],"auto") &&
              !ModelList.CanManage(models.LoadingModel,["model-0","other"],"openai") &&
              !ModelList.CanManage(models.LoadingModel,["other"],"auto") &&
              !ModelList.CanManage(models.LoadingModel,models.Models,"ollama"),"Разрешение перенесено на другую модель или протокол");
        try {
            await w.Discover(address,secret,false,"auto",models.Models.Single());
            Check(i==0,"Принята выгрузка без Basalt");
        } catch (IOException ex) when (i==1 && ex.Message.Contains("Basalt")) { }
        // Во втором профиле имитируем ранее сохранённое разрешение от другого движка.
        w.Configure(new Settings(Server:address,Models:models.Models,IdleUnload:i==1,Description:"Сервер "+i,
            ModelDescriptions:new() { [models.Models.Single()]="Ревью "+i, ["hidden"]="Скрытая" }),secret,false);
        await w.Attach(account);
        Check(!w.Confirmed,"Публикация без подтверждения");
        var server=await w.Inspect();
        Check(server.Models.Single()=="model-"+i,"Профили перепутаны");
        Check(server.Engine==(i==0 ? "Basalt" : "llama.cpp"),"Неверное имя движка в обзоре");
        Check(w.CanManageModel==(i==0),"Таймер должен быть доступен только для проверенного Basalt");
        Check(!w.Options.IdleUnload,"Разрешение на выгрузку перенеслось на другой движок");
        Check(server.Origin==address,"Неверный адрес для копирования и открытия");
        Check(w.DetectedEngine==server.Engine && w.ActiveAddress==server.Origin &&
            w.DetectedModels.SequenceEqual(server.Models),"Карточка сервера не соответствует проверенному профилю");
        w.Start(server);
    }
    var example=new PoolModel("test",8192);
    Check(example.Features.All(f=>f.Label.Contains("неизвестно")),"Отсутствие наблюдений не означает запрет");
    var declared=example with {Capabilities=new ModelCapabilities(Vision:false,Tools:true)};
    Check(declared.Features[0].Label=="Зрение · нет" && declared.Features[1].Label=="Инструменты · да",
        "Различаем доступные и отключённые функции");
    var annotated=example with {Capabilities=new(true,true,true,Confidence:new("declared","confirmed","inferred"))};
    Check(annotated.Features.Select(f=>f.Label).SequenceEqual(["Зрение · заявлено","Инструменты · подтверждено",
        "Рассуждение · предполагается"]),"Источники по отдельным возможностям");
    Check(new ModelFeature("Зрение",false,"confirmed").Level==null &&
        new ModelFeature("Зрение",true,"unexpected").Label=="Зрение · да","Запрет и незнакомый формат");
    var devices=(await account.Refresh()).Devices;
    Check(devices.Length==2 && first.DeviceId!=second.DeviceId,"Ключи серверов совпали");
    await WaitFor(async ()=> (await account.Refresh()).Devices.All(d=>d.Online));
    Check((await account.Overview(CancellationToken.None)).Servers.Length==0,"В обзоре видны недопущенные серверы");
    using var login=new HttpRequestMessage(HttpMethod.Post,"admin/login"){Content=JsonContent.Create(new {})};
    login.Headers.Authorization=new("Bearer",args[4]);
    using var loginResponse=await http.SendAsync(login);
    var session=(await loginResponse.Content.ReadFromJsonAsync<AdminSession>())!.Token;
    foreach(var device in devices)
    {
        using var approve=new HttpRequestMessage(HttpMethod.Post,"admin/change"){
            Content=JsonContent.Create(new {action="settings",id="device-"+device.Id,trust="trusted"})};
        approve.Headers.Authorization=new("Bearer",session);
        using var approved=await http.SendAsync(approve);
        approved.EnsureSuccessStatusCode();
    }
    var overview=await account.Overview(CancellationToken.None);
    overview.Validate();
    Check(overview.Servers.Length==2 && overview.Servers.All(s=>s.Owner=="contributor") &&
        overview.ModelCount==2 && overview.Free==2,"Обзор двух серверов");
    Check(overview.Servers.All(s=>s.ConnectorVersion==Updates.Current.ToString(3)) &&
        overview.VisibleMembers.Count(m=>m.Name=="contributor")==1,"Версия двух подключений одного участника");
    var listed=overview.Servers.Single(s=>s.Id==first.DeviceId);
    Check(listed.Description=="Сервер 0" && listed.Models.Single().Description=="Ревью 0","Описание потеряно");
    await OpenCodeTests.Run(args[1],url,account,args[5..]);
    first.Configure(first.Options with { IdleMinutes=17 },"",false);
    using (var restoredTimers=new Worker(first.Profile,directory))
        Check(restoredTimers.Options is { IdleMinutes:17, IdleUnload:false },
            "Интервал не сохранён или публикация изменилась");
    first.Configure(first.Options with { Description="Изменено",ModelDescriptions=new() {["model-0"]="Код"} },"",false);
    await WaitFor(async ()=> (await account.Overview(CancellationToken.None)).Servers
        .Any(s=>s.Id==first.DeviceId && s.Description=="Изменено" && s.Models.Single().Description=="Код"));
    first.Configure(first.Options with { Description="",ModelDescriptions=null },"",false);
    await WaitFor(async ()=> (await account.Overview(CancellationToken.None)).Servers
        .Any(s=>s.Id==first.DeviceId && s.Description=="" && s.Models.Single().Description==null));
    using var pause=new HttpRequestMessage(HttpMethod.Post,"worker/control"){Content=JsonContent.Create(new {localPaused=true})};
    pause.Headers.Authorization=new("Bearer",first.DeviceKey);
    using var response=await http.SendAsync(pause);
    response.EnsureSuccessStatusCode();
    var paused=await response.Content.ReadFromJsonAsync<DeviceState>();
    Check(paused!.LocalPaused,"Не удалось поставить на паузу");
    Check((await account.Overview(CancellationToken.None)).Servers.Single().Id==second.DeviceId,"Пауза не отражена в обзоре");
    using var checkSecond=new HttpRequestMessage(HttpMethod.Post,"worker/control"){Content=JsonContent.Create(new {})};
    checkSecond.Headers.Authorization=new("Bearer",second.DeviceKey);
    using var secondResponse=await http.SendAsync(checkSecond);
    secondResponse.EnsureSuccessStatusCode();
    var other=await secondResponse.Content.ReadFromJsonAsync<DeviceState>();
    Check(other!.Online && !other.LocalPaused,"Пауза затронула второй сервер");
    // Kill only our isolated loopback worker. A clean stop or update must cancel retries.
    var pidFile=Path.Combine(directory,"servers",second.Profile,"running.pid");
    int previousPid=int.Parse(File.ReadAllText(pidFile));
    async Task CrashWorker()
    {
        using var child=System.Diagnostics.Process.GetProcessById(int.Parse(File.ReadAllText(pidFile)));
        Check(child.MainModule!.FileName==Path.Combine(args[1],"worker","runtime","node.exe"),"Unexpected child path");
        child.Kill();
        await child.WaitForExitAsync();
    }
    await CrashWorker();
    var now=DateTimeOffset.UtcNow;
    await second.Supervise(now,"checking");
    Check(second.Recovering && !second.IsRunning,"Crash must schedule a delayed restart");
    await second.Supervise(now.AddSeconds(10),"enabled");
    await WaitFor(async ()=> (await account.Overview(CancellationToken.None)).Servers.Any(s=>s.Id==second.DeviceId));
    Check(int.Parse(File.ReadAllText(pidFile))!=previousPid && !second.Recovering,"Worker was not replaced");
    var history=Path.Combine(Path.GetDirectoryName(pidFile)!,"recovery.jsonl");
    Check(File.ReadAllText(history).Contains("process_exit"),"Crash not recorded");
    File.AppendAllText(history,"not-json\n"+System.Text.Json.JsonSerializer.Serialize(
        new {Time=DateTimeOffset.UtcNow,Reason="private-canary",Code=1,Update="enabled"})+"\n");
    var report=second.DiagnosticEntries();
    Check(report.Any(e=>e.Reason=="process_exit") && !System.Text.Json.JsonSerializer.Serialize(report).Contains("private-canary"),
        "Unsafe report or missing exit event");
    Check(relay.Automatic.Count==0,"Normal launch or failed process sent a report");
    relay.RejectNext=true;
    await WaitFor(async ()=>{ await second.Supervise(DateTimeOffset.UtcNow,"enabled"); return relay.Automatic.Count==1; });
    Check(!relay.Automatic[0].Contains("private-canary") && relay.Automatic[0].Contains("process_exit")
        && relay.Automatic[0].Contains("online"),"Auto report must contain only recovery details");
    await second.Supervise(now.AddSeconds(15),"enabled");
    Check(relay.Automatic.Count==1,"Automatic upload did not back off");
    await second.Supervise(now.AddSeconds(35),"enabled");
    await second.Supervise(now.AddSeconds(75),"enabled");
    Check(relay.Automatic.Count==2 && relay.Automatic[0]==relay.Automatic[1],"Retry duplicated or changed report");
    await second.UploadDiagnostics(report);
    Check(relay.Automatic.Count==2,"Manual upload mislabelled");
    RecoveryLog.Prune(Path.GetDirectoryName(history)!,now.AddHours(73));
    Check(!File.Exists(history) || File.ReadAllText(history).Length==0,"Old diagnostics were retained");
    // A user disconnect cancels a pending restart.
    await CrashWorker();
    await second.Supervise(now.AddSeconds(12),"disabled");
    Check(second.Recovering,"Missing second retry");
    await second.Stop();
    await second.Supervise(now.AddSeconds(60),"enabled");
    Check(!second.IsRunning && !second.Recovering,"Manual stop did not cancel recovery");
    // Four consecutive failures allow only three restarts. A new manual start resets the limit.
    second.Start(await second.Inspect());
    var tick=DateTimeOffset.UtcNow;
    foreach (var delay in new[]{4,12,30,0})
    {
        await WaitFor(async ()=> (await account.Overview(CancellationToken.None)).Servers.Any(s=>s.Id==second.DeviceId));
        await CrashWorker();
        await second.Supervise(tick,"enabled");
        if (delay==0) break;
        tick=tick.AddSeconds(delay);
        await second.Supervise(tick.AddMilliseconds(-1),"enabled");
        Check(!second.IsRunning && second.Recovering,"Retry skipped backoff");
        await second.Supervise(tick,"enabled");
    }
    await second.Supervise(tick.AddMinutes(2),"enabled");
    Check(!second.IsRunning && !second.Recovering,"Crash loop exceeded retry limit");
    Check(new Settings().AutoDiagnostics,"Automatic diagnostics default changed");
    var crash=new DiagnosticEntry(1,"desktop_error",-1,"unknown");
    var onlineEntry=new DiagnosticEntry(2,"online",0,"enabled");
    Check(Worker.Incident([new(0,"stop",0,"disabled"),crash,onlineEntry],"desktop_error").SequenceEqual([crash,onlineEntry]),
        "Earlier events included in automatic report");
    Check(Worker.Incident([crash],"desktop_error").Length==0,"Sent before successful reconnect");
    var profileDirectory=Path.GetDirectoryName(history)!;
    RecoveryLog.Record(profileDirectory,DateTimeOffset.UtcNow,"desktop_error",42,"unknown");
    second.Start(await second.Inspect(),recoveredDesktop:true);
    await WaitFor(async ()=> (await account.Overview(CancellationToken.None)).Servers.Any(s=>s.Id==second.DeviceId));
    await Task.Delay(350);
    await second.Supervise(tick.AddMinutes(3),"enabled",autoDiagnostics:false);
    await second.Supervise(tick.AddMinutes(4),"enabled");
    Check(relay.Automatic.Count==2,"Opt-out leaked a deferred report");
    Check(!second.Options.IdleUnload,"Выгрузка включилась без согласия владельца");
    await second.Disconnect();
    using (var restored=new Worker(second.Profile,directory))
        Check(!restored.Confirmed && !restored.ConnectedOrRecovering,"Отключение потеряно при перезапуске");
    second.Start(await second.Inspect());
    Check(second.Confirmed,"Явный запуск не снял запрет восстановления");
    await WaitFor(async ()=> (await account.Overview(CancellationToken.None)).Servers.Any(s=>s.Id==second.DeviceId));
    await account.Revoke(first.DeviceId!);
    await first.Stop();
    Check(second.IsRunning && (await account.Refresh()).Devices.Single().Id==second.DeviceId,"Остановлен второй сервер");
    await account.Logout();
    Check(!account.HasSession && !account.HasHarnessKey && second.IsRunning,"Выход не сбросил UI или остановил сервер");
    Check(await Capacity(harnessKey)==HttpStatusCode.OK,"Выход из приложения отключил Shoggoth");
    Check(!File.Exists(Path.Combine(directory,"account.dpapi")),"Сеанс сохранён после выхода");
    Check(!File.ReadAllText(Path.Combine(directory,"ui.json")).Contains("engine-0"),"Ключ попал в настройки");
    await second.DrainForUpdate().WaitAsync(TimeSpan.FromSeconds(15));
    await second.Supervise(now.AddMinutes(2),"ready");
    Check(!second.Recovering && !second.IsRunning,"Подключение не завершилось перед обновлением");
    await second.DrainForUpdate();
    var extra=new Worker(Guid.NewGuid().ToString("N"),directory);
    string extraDirectory=Path.Combine(directory,"servers",extra.Profile);
    RecoveryLog.Record(extraDirectory,DateTimeOffset.UtcNow,"gateway_error",0,"enabled");
    extra.ForgetDevice();
    Check(extra.DiagnosticEntries().Length==0,"Diagnostic history leaked across device changes");
    RecoveryLog.Record(extraDirectory,DateTimeOffset.UtcNow,"start",0,"enabled");
    extra.RemoveLocal();
    extra.Dispose();
    Check(!Directory.Exists(extraDirectory),"Removed profile left diagnostics on disk");
    for (int i=0;i<workers.Length;i++)
    {
        using var restored=new Worker(workers[i].Profile,directory);
        Check(restored.Options.Server==args[2+i],"Изменился адрес после перезапуска");
        var server=await restored.Inspect();
        Check(server.Models.Single()=="model-"+i,"После отключения потерян доступ к внешнему движку");
    }
    Console.WriteLine("Desktop: personal Shoggoth key, reissue, explicit address, registration, DPAPI, two workers, pause, revoke, logout, independent engines and settings after restart OK");
}
finally { await Task.WhenAll(workers.Select(w=>w.Stop())); }

static void Check(bool success,string error) { if (!success) throw new Exception(error); }
static async Task WaitFor(Func<Task<bool>> condition)
{
    for (int i=0;i<90;i++) { if (await condition()) return; await Task.Delay(150); }
    throw new TimeoutException("Оба сервера не подключились");
}

sealed record AdminSession(string Token);

sealed class LocalGateway(Uri origin) : DelegatingHandler(new HttpClientHandler {AllowAutoRedirect=false})
{
    public List<string> Automatic {get;}=[];
    public bool RejectNext {get;set;}
    private async Task<HttpResponseMessage> Diagnostics(HttpRequestMessage request,CancellationToken ct)
    {
        var body=await request.Content!.ReadAsStringAsync(ct);
        using var doc=System.Text.Json.JsonDocument.Parse(body);
        if (doc.RootElement.TryGetProperty("automatic",out var automatic) && automatic.GetBoolean())
        {
            Automatic.Add(body);
            if (RejectNext) { RejectNext=false; return new HttpResponseMessage(System.Net.HttpStatusCode.ServiceUnavailable); }
        }
        return await base.SendAsync(request,ct);
    }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken ct)
    {
        var route=request.RequestUri!.AbsoluteUri;
        if(route!=Worker.Gateway+"worker/diagnostics" && route!=Worker.Gateway+"worker/leave" && !route.StartsWith(Worker.Gateway+"account/",StringComparison.Ordinal)) throw new InvalidOperationException(route);
        request.RequestUri=new Uri(origin,route[Worker.Gateway.Length..]);
        if (route==Worker.Gateway+"worker/diagnostics") return Diagnostics(request,ct);
        return base.SendAsync(request,ct);
    }
}
