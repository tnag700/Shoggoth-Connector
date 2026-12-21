using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace ShoggothConnector;

internal sealed record MemberDevice(string Id,string Alias,bool Online,bool Busy,bool Accepting,string Trust,DeviceInfo? Info)
{
    public bool InFlight { get; init; }
    public System.Collections.Generic.Dictionary<string,ModelCapabilities>? CapabilitiesByModel { get; init; }
    internal string Status => !Online ? "Офлайн" : Trust=="blocked" ? "Ждёт допуска" :
        !Accepting ? "Приостановлен" : ModelActivity.Label(ModelActivity.State(CapabilitiesByModel),InFlight,Busy);
}
internal sealed record DeviceInfo(string Engine,string Model,string? Description);
internal sealed record MemberSession(string Id,long Created,long Until,bool Current);
internal sealed record AccountSnapshot(string Name,MemberDevice[] Devices,MemberSession[]? Sessions,bool HasHarnessKey=false);

internal sealed class Account : IDisposable
{
    private sealed record Login(string Name,string Token);
    private sealed class HarnessAccess { public string? Key { get; init; } }
    private sealed record ApiError(string Message);
    private sealed record Failure(ApiError? Error);
    private readonly string _directory;
    private readonly HttpClient _http;
    private string _token;
    public string Name { get; private set; } = "";
    public bool SignedIn => Name.Length!=0;
    internal string UpdateKey => _token;
    public bool HasSession => _token.Length>0;
    internal bool TemporarySession => HasSession && !File.Exists(Path.Combine(_directory,"account.dpapi"));
    public bool HasHarnessKey { get; private set; }

    public Account(string? directory=null,HttpMessageHandler? handler=null)
    {
        _directory=directory ?? Vault.Root;
        _http=new HttpClient(handler ?? new HttpClientHandler {AllowAutoRedirect=false,UseCookies=false}) {
            BaseAddress=new Uri(Worker.Gateway+"account/"), Timeout=TimeSpan.FromSeconds(15),
            MaxResponseContentBufferSize=1024*1024
        };
        _token=Vault.Load("account",_directory);
    }

    private async Task<T> Post<T>(string route,object body,bool authenticated=true,CancellationToken ct=default) where T:class
    {
        using var request=new HttpRequestMessage(HttpMethod.Post,route) {Content=JsonContent.Create(body)};
        if (authenticated)
        {
            if (!HasSession) throw new InvalidOperationException("Войдите в аккаунт.");
            request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",_token);
        }
        using var response=await _http.SendAsync(request,ct);
        ct.ThrowIfCancellationRequested();
        if (!response.IsSuccessStatusCode)
        {
            if (authenticated && response.StatusCode==HttpStatusCode.Unauthorized)
            {
                Forget();
                throw new UnauthorizedAccessException("Сеанс завершён. Войдите в аккаунт повторно.");
            }
            string? reason=null;
            try { reason=(await response.Content.ReadFromJsonAsync<Failure>())?.Error?.Message; }
            catch (JsonException) { }
            throw new InvalidOperationException(reason switch {
                "invalid_invitation"=>"Приглашение недействительно. Проверьте код или попросите новый файл. Если уже зарегистрировались, вернитесь ко входу.",
                "invalid_credentials" or "login_failed"=>"Проверьте логин и пароль. Пароль должен содержать не менее 12 символов.",
                "name_taken"=>"Этот логин уже занят. Выберите другой или войдите.",
                "retry_later"=>"Слишком много попыток. Попробуйте чуть позже.",
                "device_limit"=>"Достигнут лимит в 16 серверов. Отвяжите неиспользуемый сервер.",
                "session_limit"=>"Войдите без запоминания и завершите ненужные сеансы.",
                "already_enrolled"=>"Этот сервер уже привязан к другому аккаунту.",
                "unknown_session"=>"Сеанс уже завершён. Обновите список.",
                "unknown_account_route" when route=="efficiency"=>"Этот шлюз ещё не поддерживает рейтинг. Нужна версия 1.9 или новее.",
                "efficiency_unavailable"=>"Статистика временно недоступна на шлюзе.",
                "unknown_account_route" when route=="overview"=>"Этот шлюз ещё не поддерживает обзор. Нужна версия 1.6 или новее.",
                _=>"Шлюз не принял запрос (HTTP "+(int)response.StatusCode+"). Обновите список или повторите попытку."
            });
        }
        return await response.Content.ReadFromJsonAsync<T>() ?? throw new InvalidDataException("Пустой ответ шлюза.");
    }

    public async Task SignIn(string name,string password,bool remember,string? link=null,string? code=null)
    {
        if (HasSession) throw new InvalidOperationException("Сначала выйдите из текущего аккаунта.");
        name=name.Trim().ToLowerInvariant();
        if (!Regex.IsMatch(name,@"\A[a-z0-9][a-z0-9_-]{2,31}\z"))
            throw new ArgumentException("Логин от 3 до 32 знаков. Начните с латинской буквы или цифры. Далее можно добавить дефис или подчёркивание.");
        if (link!=null && name is "admin" or "administrator" or "system" or "con" or "aux" or "nul")
            throw new ArgumentException("Этот логин зарезервирован. Придумайте другой.");
        if (password.Length is <12 or >256) throw new ArgumentException("Введите пароль длиной от 12 до 256 символов.");
        if (link!=null && !Regex.IsMatch(code ?? "",@"\A[0-9a-f]{20}\z"))
            throw new ArgumentException("Введите отдельный код приглашения из 20 знаков.");
        var result=await Post<Login>(link==null ? "login" : "register",new {name,password,remember,link,code},false);
        if (result.Name!=name || !Regex.IsMatch(result.Token,@"\A[\w-]{43}\z"))
            throw new InvalidDataException("Некорректный ответ шлюза.");
        _token=result.Token;
        Name=name;
        if (remember) Vault.Store("account",_token,_directory);
    }

    public async Task<AccountSnapshot> Refresh()
    {
        var snapshot=await Post<AccountSnapshot>("devices",new {});
        if (!Regex.IsMatch(snapshot.Name,@"\A[a-z0-9][a-z0-9_-]{2,31}\z"))
            throw new InvalidDataException("Некорректный логин.");
        Name=snapshot.Name;
        HasHarnessKey=snapshot.HasHarnessKey;
        return snapshot;
    }

    // Only copying the key or explicitly connecting OpenCode may issue a personal key.
    public async Task<string> GetHarnessKey()
    {
        var result=await Post<HarnessAccess>("harness-key",new {});
        if (result.Key is null || !Regex.IsMatch(result.Key,@"\A[A-Za-z0-9_-]{43}\z") || result.Key==_token)
            throw new InvalidDataException("Шлюз не вернул корректный ключ харнеса.");
        HasHarnessKey=true;
        return result.Key;
    }

    public async Task RevokeHarnessKey()
    {
        await Post<object>("revoke-harness-key",new {});
        HasHarnessKey=false;
    }

    // A best-effort pulse must not clear a newer login or affect work on an older gateway.
    public async Task<bool> SendPresence(CancellationToken ct)
    {
        if (!SignedIn || !HasSession) return false;
        using var request=new HttpRequestMessage(HttpMethod.Post,"presence") {
            Content=JsonContent.Create(new {connectorVersion=Updates.Current.ToString(3)})
        };
        request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",_token);
        try
        {
            using var response=await _http.SendAsync(request,ct);
            return response.IsSuccessStatusCode;
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException) { return false; }
    }

    public Task<EfficiencyBoard> Efficiency(CancellationToken ct) => Post<EfficiencyBoard>("efficiency",new {},ct:ct);
    public Task<GatewayOverview> Overview(CancellationToken ct,bool openCodeOwners=false) =>
        Post<GatewayOverview>("overview",openCodeOwners ? new { openCodeOwners=true } : new {},ct:ct);
    public Task Attach(string device) => Post<object>("connect",new {device});
    public Task Revoke(string id) => Post<object>("revoke",new {id});
    public Task EndSession(string id) => Post<object>("end-session",new {id});

    private void Forget()
    {
        _token=Name="";
        HasHarnessKey=false;
        Vault.Store("account","",_directory);
    }

    public async Task Logout()
    {
        try { if (HasSession) await Post<object>("logout",new {}); }
        finally { Forget(); }
    }

    public void Dispose() => _http.Dispose();
}
