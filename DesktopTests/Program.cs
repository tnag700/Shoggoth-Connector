using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using ShoggothConnector;

// This runner only talks to the loopback fixture created by desktop.integration.mjs.
var url=new Uri(args[0]);
if (!url.IsLoopback) throw new InvalidOperationException();
var directory=Path.Combine(args[1],"ShoggothGateway","private");
Directory.CreateDirectory(directory);
var link=Invitation.Parse(Invitation.Read(Path.Combine(args[1],"invite.shoggoth")));
try
{
    Invitation.Parse("https://example.invalid/account/#join="+link);
    throw new Exception("Принята ссылка чужого шлюза");
}
catch (ArgumentException) { }
var password=Guid.NewGuid().ToString("N");
using (var signup=new Account(directory,new LocalGateway(url)))
{
    await signup.SignIn("contributor",password,true,link,args[2]);
    Check((await signup.Refresh()).Devices.Length==0,"Неверный список устройств");
}
using var account=new Account(directory,new LocalGateway(url));
Check((await account.Refresh()).Name=="contributor","Сеанс не восстановлен");
using var first=new Worker(storage:directory);
using var second=new Worker(Guid.NewGuid().ToString("N"),directory);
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
        var address=args[3+i];
        var secret="engine-"+i;
        var models=await w.Discover(address,secret,false,"auto");
        Check(models.Models.Single()=="model-"+i,"Неверная модель сервера");
        w.Configure(new Settings(Server:address,Models:models.Models),secret,false);
        await w.Attach(account);
        Check(!w.Confirmed,"Публикация без подтверждения");
        var server=await w.Inspect();
        Check(server.Models.Single()=="model-"+i,"Профили перепутаны");
        Check(server.Engine==(i==0 ? "Basalt" : "llama.cpp"),"Неверное имя движка в обзоре");
        Check(server.Origin==address,"Неверный адрес для копирования и открытия");
        w.Start(server);
    }
    var devices=(await account.Refresh()).Devices;
    Check(devices.Length==2 && first.DeviceId!=second.DeviceId,"Ключи серверов совпали");
    await WaitFor(async ()=> (await account.Refresh()).Devices.All(d=>d.Online));
    using var pause=new HttpRequestMessage(HttpMethod.Post,"worker/control"){Content=JsonContent.Create(new {localPaused=true})};
    pause.Headers.Authorization=new("Bearer",first.DeviceKey);
    using var response=await http.SendAsync(pause);
    response.EnsureSuccessStatusCode();
    var paused=await response.Content.ReadFromJsonAsync<DeviceState>();
    Check(paused!.LocalPaused,"Не удалось поставить на паузу");
    using var checkSecond=new HttpRequestMessage(HttpMethod.Post,"worker/control"){Content=JsonContent.Create(new {})};
    checkSecond.Headers.Authorization=new("Bearer",second.DeviceKey);
    using var secondResponse=await http.SendAsync(checkSecond);
    secondResponse.EnsureSuccessStatusCode();
    var other=await secondResponse.Content.ReadFromJsonAsync<DeviceState>();
    Check(other!.Online && !other.LocalPaused,"Пауза затронула второй сервер");
    await account.Revoke(first.DeviceId!);
    await first.Stop();
    Check(second.IsRunning && (await account.Refresh()).Devices.Single().Id==second.DeviceId,"Остановлен второй сервер");
    await account.Logout();
    Check(!account.HasSession && !account.HasHarnessKey && second.IsRunning,"Выход не сбросил UI или остановил сервер");
    Check(await Capacity(harnessKey)==HttpStatusCode.OK,"Выход из приложения отключил Shoggoth");
    Check(!File.Exists(Path.Combine(directory,"account.dpapi")),"Сеанс сохранён после выхода");
    Check(!File.ReadAllText(Path.Combine(directory,"ui.json")).Contains("engine-0"),"Ключ попал в настройки");
    await second.Stop();
    for (int i=0;i<workers.Length;i++)
    {
        using var restored=new Worker(workers[i].Profile,directory);
        Check(restored.Options.Server==args[3+i],"Изменился адрес после перезапуска");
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

sealed class LocalGateway(Uri origin) : DelegatingHandler(new HttpClientHandler {AllowAutoRedirect=false})
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken ct)
    {
        var route=request.RequestUri!.AbsoluteUri;
        if(!route.StartsWith(Worker.Gateway+"account/",StringComparison.Ordinal)) throw new InvalidOperationException(route);
        request.RequestUri=new Uri(origin,route[Worker.Gateway.Length..]);
        return base.SendAsync(request,ct);
    }
}
