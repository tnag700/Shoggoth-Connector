using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace ShoggothConnector;

internal sealed record Settings(int Port = 0, string Model = "", bool LaunchAtLogin = false,
    bool StartHidden = false, bool HideOnClose = true, bool ConnectOnLaunch = true, bool AutoUpdate = true,
    string Server = "", string[]? Models = null, string Description = "", string Theme = "system", string Protocol = "auto",
    Dictionary<string,string>? ModelDescriptions = null, bool? CheckForUpdates = null, bool OpenCodeOwners = false,
    bool UpdateNotifications = false, bool ShareHardware = false, bool AutoDiagnostics = true, bool IdleUnload = false,
    int IdleMinutes = Settings.MinIdleMinutes)
{
    internal const int MinIdleMinutes=15;
    internal const int MaxIdleMinutes=1440;
    internal static bool TryParseIdleMinutes(string text,out int minutes) =>
        int.TryParse(text.Trim(),NumberStyles.None,CultureInfo.InvariantCulture,out minutes) &&
        minutes is >=MinIdleMinutes and <=MaxIdleMinutes;

    // Older versions had one switch. Keep background activity off if the user disabled it.
    internal bool ChecksEnabled => CheckForUpdates ?? AutoUpdate;
    internal bool ShouldNotifyUpdates => ChecksEnabled && UpdateNotifications;
}
internal sealed record ModelList(string Protocol, string[] Models, string? LoadingModel=null)
{
    internal static bool CanManage(string? confirmedModel,string[] selected,string protocol) =>
        protocol is "auto" or "openai" && selected is [var id] && id==confirmedModel && !string.IsNullOrEmpty(id);
}

internal sealed record ServerSuggestion(string Address, string Protocol, string[] Models, string Engine);
internal sealed record ServerInfo(string Engine, string[] Models, int Context, string Origin, int Queue,
    bool NeedsServer=false, ServerSuggestion? Suggestion=null, string? LoadingModel=null);
internal sealed record DeviceState(string Id, bool Paused, bool LocalPaused, bool NoQueue,
    bool Online, bool Accepting, bool Busy, bool InFlight, int Phantom, int Limit,string? Trust)
{
    public Dictionary<string,ModelCapabilities>? CapabilitiesByModel { get; init; }
    internal string? LoadState => ModelActivity.State(CapabilitiesByModel);
}

internal sealed partial class Worker : IDisposable
{
    internal const string Gateway = "https://cyberkolkhoz.2-26-19-137.sslip.io/gpu/";
    internal const string HarnessUrl = Gateway+"v1";
    // Packaged workers live next to app/. Keep the original layout for development and tests.
    private readonly string _root = File.Exists(Path.Combine(AppContext.BaseDirectory,"connector.mjs"))
        ? AppContext.BaseDirectory : Path.GetFullPath(Path.Combine(AppContext.BaseDirectory,"..","worker"));
    private readonly HttpClient _http;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public string Profile { get; }
    private readonly string _directory;
    private string Private(string file) => Path.Combine(_directory,file);
    public string DeviceKey => Vault.Load("device",_directory);
    public string? DeviceId => Registered ? Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(DeviceKey)))[..12] : null;
    private void ClearHistory()
    {
        File.Delete(Private("recovery.jsonl"));
        File.Delete(Private("recovery.jsonl.new"));
        _lastConnection=null;
    }

    public void ForgetDevice()
    {
        CancelRecovery();
        ClearHistory();
        Vault.Store("device","",_directory);
    }
    private string Read(string file)
    {
        // The worker removes running.pid as it exits, including between two UI ticks.
        try { return File.ReadAllText(Private(file)).Trim(); }
        catch (FileNotFoundException) { return ""; }
    }

    private void Save(string file,string value)
    {
        string pending=Private(file+".new"),target=Private(file);
        File.WriteAllText(pending,value);
        // An open Windows reader can briefly block replacement. Keep the old file
        // intact and surface persistent access errors after at most 120 ms of waits.
        for (int delay=8; ;delay*=2)
        {
            try { File.Move(pending,target,true); return; }
            catch (Exception ex) when (OperatingSystem.IsWindows() && delay<=64 &&
                ex is IOException or UnauthorizedAccessException && (ex.HResult & 0xffff) is 5 or 32 or 33)
            {
                Thread.Sleep(delay);
            }
        }
    }
    private Process? _process;
    public Settings Options { get; private set; }
    public bool Confirmed => !File.Exists(Private("confirm"));
    public void RequireConfirmation() => Save("confirm","1");
    internal volatile string? ModelLoadState;
    public string? ActiveAddress { get; private set; }
    public string DetectedEngine { get; private set; } = "";
    public string[] DetectedModels { get; private set; } = [];
    public string? LoadingModel { get; private set; }
    public bool CanManageModel => ModelList.CanManage(LoadingModel,Options.Models ?? [],Options.Protocol);
    public bool Registered => File.Exists(Private("device.dpapi"));
    public bool HasEngineKey => File.Exists(Private("engine-key.dpapi"));
    public event Action<string>? Log;
    internal event Action<string,int>? ConnectionChanged;

    public Worker(string profile="",string? storage=null,HttpMessageHandler? handler=null)
    {
        if (profile.Length>0 && !Guid.TryParseExact(profile,"N",out _)) throw new ArgumentException("Неверный профиль.");
        _http=new HttpClient(handler ?? new HttpClientHandler {AllowAutoRedirect=false,UseCookies=false})
        {
            BaseAddress=new Uri(Gateway),Timeout=TimeSpan.FromSeconds(8),MaxResponseContentBufferSize=1024*1024
        };
        Profile=profile;
        string folder=storage ?? Vault.Root;
        _directory=profile.Length==0 ? folder : Path.Combine(folder,"servers",profile);
        if (!File.Exists(Path.Combine(_root,"connector.mjs")))
            throw new FileNotFoundException("Распакуйте архив целиком. В папке worker нужен connector.mjs.");
        Directory.CreateDirectory(_directory);
        RecoveryLog.Prune(_directory,DateTimeOffset.UtcNow);
        if (profile.Length==0 && storage==null)
        {
            Vault.Migrate("device");
            Vault.Migrate("engine-key");
        }
        try { Options = JsonSerializer.Deserialize<Settings>(Read("ui.json"),Json) ?? new(); }
        catch (JsonException) { Options = new(); }
        // Ранее в основном профиле можно было сохранить интервал от 1 до 14 минут.
        if (Options.IdleMinutes is >0 and <Settings.MinIdleMinutes)
            Options=Options with { IdleMinutes=Settings.MinIdleMinutes };
        _update=Options.ChecksEnabled && Options.AutoUpdate ? "enabled" : "disabled";
        // Keep the address of the legacy local API key intact across the upgrade.
        if (Options.Port>0 && Options.Server.Length==0)
            Options=Options with { Server="http://127.0.0.1:"+Options.Port, Port=0,
                Models=Options.Model.Length>0 ? [Options.Model] : [], Model="" };
    }

    public void Configure(Settings next,string password,bool clearKey)
    {
        ValidateKeyTarget(next.Server,password,clearKey);
        if (next.IdleMinutes is <Settings.MinIdleMinutes or >Settings.MaxIdleMinutes)
            throw new ArgumentException("Введите целое число минут от 15 до 1440.");
        if (next.IdleUnload && next.Models is not {Length:1})
            throw new ArgumentException("Для выгрузки выберите одну модель Basalt.");
        if (next.Server.Length==0 && password.Length>0)
            throw new ArgumentException("Для ключа API укажите адрес сервера.");
        if (Profile.Length==0 && (next.LaunchAtLogin!=Options.LaunchAtLogin || next.StartHidden!=Options.StartHidden))
        {
            using var run=Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
            if(next.LaunchAtLogin) run.SetValue("ShoggothConnector","\""+Environment.ProcessPath+"\""+(next.StartHidden?" --tray":""));
            else run.DeleteValue("ShoggothConnector",false);
        }
        if (clearKey || password.Length>0) Vault.Store("engine-key",password,_directory);
        Save("ui.json",JsonSerializer.Serialize(next,Json));
        if (next.Server!=Options.Server || next.Protocol!=Options.Protocol || clearKey || password.Length>0 ||
            !(next.Models ?? []).SequenceEqual(Options.Models ?? []))
            LoadingModel=null;
        Options=next;
    }

    private void ValidateKeyTarget(string server,string password,bool clearKey)
    {
        if (server!=Options.Server && HasEngineKey && !clearKey && password.Length==0)
            throw new ArgumentException("Адрес изменился. Введите ключ нового сервера или выберите удаление старого.");
    }

    public bool IsRunning
    {
        get
        {
            if (_process is { HasExited:false }) return true;
            if (!int.TryParse(Read("running.pid"),out int pid)) return false;
            try
            {
                using var process=Process.GetProcessById(pid);
                return process.ProcessName.Equals("node",StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException) { return false; }
        }
    }

    private ProcessStartInfo Node(string action)
    {
        var node = Path.Combine(_root,"runtime","node.exe");
        var start=new ProcessStartInfo(node, "connector.mjs "+action)
        {
            WorkingDirectory=_root,UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,
            RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8,
            StandardErrorEncoding=Encoding.UTF8
        };
        start.Environment["SHOGGOTH_PROFILE"]=Profile;
        start.Environment["SHOGGOTH_CONNECTOR_VERSION"]=Updates.Current.ToString(3);
        start.Environment.Remove("SHOGGOTH_CHECK_UNLOAD");
        start.Environment.Remove("GPU_PORT");
        start.Environment.Remove("GPU_MODEL");
        start.Environment["GPU_SERVER"]=Options.Server;
        start.Environment["GPU_MODELS"]=JsonSerializer.Serialize(Options.Models ?? []);
        start.Environment["GPU_PROTOCOL"]=Options.Protocol;
        start.Environment["GPU_DESCRIPTION"]=Options.Description;
        return start;
    }

    public bool NeedsAddress => Profile.Length>0 && Options.Server.Length==0;

    private void CheckAddress()
    {
        if (NeedsAddress) throw new InvalidOperationException("Сначала сохраните адрес дополнительного сервера через «Настроить».");
    }

    public Task<ServerSuggestion[]> Scan() => ReadJson<ServerSuggestion[]>(Node("scan"));

    public async Task<ServerInfo> Inspect()
    {
        CheckAddress();
        LoadingModel=null;
        var inspected=Options;
        var server=await ReadJson<ServerInfo>(Node("info"));
        if (!ReferenceEquals(inspected,Options)) return server;
        LoadingModel=server.Engine=="Basalt" ? server.LoadingModel : null;
        // При смене движка по прежнему адресу старое разрешение не должно
        // включиться снова, даже если позже по этому адресу вернётся Basalt.
        if (inspected.IdleUnload && !server.NeedsServer && !string.IsNullOrEmpty(server.Engine) &&
            server.Engine!="Basalt")
        {
            Configure(inspected with { IdleUnload=false },"",false);
        }
        if (!IsRunning || string.IsNullOrEmpty(ActiveAddress))
        {
            ActiveAddress=string.IsNullOrEmpty(server.Origin) ? null : server.Origin;
            DetectedEngine=server.Engine ?? "";
            DetectedModels=server.Models ?? [];
        }
        return server;
    }

    public Task<ModelList> Discover(string server,string password,bool clearKey,string protocol,string? idleModel=null)
    {
        ValidateKeyTarget(server,password,clearKey);
        var start=Node("catalog");
        start.Environment["GPU_SERVER"]=server;
        start.Environment["GPU_PROTOCOL"]=protocol;
        if (idleModel!=null) start.Environment["SHOGGOTH_CHECK_UNLOAD"]=idleModel;
        string key=password.Length==0 && !clearKey && HasEngineKey ? Vault.Load("engine-key",_directory) : password;
        return ReadJson<ModelList>(start,key);
    }

    private static async Task<T> ReadJson<T>(ProcessStartInfo start,string? input=null) where T:class
    {
        start.StandardInputEncoding=new UTF8Encoding(false);
        using var process=Process.Start(start) ?? throw new IOException("Не удалось запустить диагностику.");
        var error=process.StandardError.ReadToEndAsync();
        var output=process.StandardOutput.ReadToEndAsync();
        if (input!=null) await process.StandardInput.WriteAsync(input);
        process.StandardInput.Close();
        using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(45));
        try { await process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException) { process.Kill(true); throw new IOException("Сервер не ответил вовремя."); }
        if (process.ExitCode!=0) throw new IOException(DiagnosticEvents.DiscoveryError(await error));
        return JsonSerializer.Deserialize<T>(await output,Json) ?? throw new InvalidDataException("Нет данных о сервере.");
    }

    public void Start(ServerInfo server,bool recoveredDesktop=false)
    {
        if (IsRunning) return;
        if (Options.Server.Length==0 || server.NeedsServer || string.IsNullOrEmpty(server.Origin))
            throw new InvalidOperationException("Сначала выберите движок через «Настроить».");
        CancelRecovery();
        Launch();
        if (recoveredDesktop) _recoveryCause="desktop_error";
        ActiveAddress=server.Origin;
        File.Delete(Private("confirm"));
    }

    private void Launch()
    {
        var start=Node("desktop");
        _instance=Guid.NewGuid().ToString("N");
        start.Environment["SHOGGOTH_WORKER_INSTANCE"]=_instance;
        start.Environment["SHOGGOTH_UPDATE_STATE"]=_update;
        var child=new Process {StartInfo=start};
        child.OutputDataReceived+=Report;
        // Drain stderr separately. Only structured stdout from this worker may become a desktop event.
        try { child.Start(); }
        catch { child.Dispose(); throw; }
        _process?.Dispose();
        ModelLoadState=null;
        _process=child;
        Interlocked.Exchange(ref _connectionNotice,null);
        _started=DateTimeOffset.UtcNow;
        _wanted=true;
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
        RecordEvent("start");
        ConnectionChanged?.Invoke(Profile,child.Id);
    }

    private void Report(object sender,DataReceivedEventArgs line)
    {
        var s=line.Data;
        if (s==null || s.Length>160 || !ReferenceEquals(_process,sender) || _instance==null) return;
        if (s.StartsWith("@model:",StringComparison.Ordinal))
        {
            if (s.Split(':',4) is [_,var instance,var state,_] && instance==_instance)
                ModelLoadState=state is "ready" or "loading" or "loadable" or "failed" ? state : null;
            return;
        }
        // Only this child's first successful poll or recovery can trigger a report.
        if (s.StartsWith("@connection:",StringComparison.Ordinal))
        {
            if (ReferenceEquals(_process,sender) && s.StartsWith("@connection:"+_instance+":",StringComparison.Ordinal))
            {
                if (s.Split(':') is [_,_,var reason,var value] && reason is "online" or "engine_unavailable" or "offline"
                    && long.TryParse(value,out var at) && at>0 && at<=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                    Interlocked.Exchange(ref _connectionNotice,new ConnectionNotice(reason,at));
            }
            return;
        }
        var entry=DiagnosticEvents.Parse(s,_instance,_update);
        if (entry==null) return;
        // Successful requests have a full trace on the gateway. Keep the bounded recovery history for incidents.
        if (entry.Reason is not ("job_start" or "job_engine" or "job_upload" or "job_ok"))
            RecoveryLog.Record(_directory,entry);
        Log?.Invoke(DiagnosticEvents.Describe(entry));
    }

    // Only the desktop worker owns this pipe. Never force-stop the engine or another connector.
    internal async Task DrainForUpdate(bool installing=true)
    {
        CancelRecovery();
        if (_process is not {HasExited:false} process) return;
        RecordEvent(installing ? "update" : "restart");
        try { await process.StandardInput.WriteLineAsync(installing ? "drain" : "restart"); }
        catch (IOException) when (process.HasExited) { return; }
        await process.WaitForExitAsync();
    }

    // Подтверждение проверяют и автозапуск, и восстановление после сбоя Desktop.
    public Task Disconnect()
    {
        RequireConfirmation();
        return Stop();
    }

    public async Task Stop()
    {
        if (_wanted) RecordEvent("stop");
        CancelRecovery();
        if (!IsRunning) return;
        for(int i=0;i<36 && IsRunning;i++)
        {
            File.WriteAllText(Private("stop"),"");
            await Task.Delay(250);
        }
        if (_process is {HasExited:false}) _process.Kill(entireProcessTree:true);
        if (IsRunning) throw new IOException("Коннектор ещё завершает запрос. Проверьте состояние через несколько секунд.");
    }

    private async Task<HttpResponseMessage> Post(string url,string key,object body,CancellationToken ct=default)
    {
        using var request=new HttpRequestMessage(HttpMethod.Post,url){Content=JsonContent.Create(body)};
        request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",key);
        var response=await _http.SendAsync(request,ct);
        if (response.IsSuccessStatusCode) return response;
        var status=response.StatusCode;
        response.Dispose();
        if (status==HttpStatusCode.Unauthorized)
            throw new UnauthorizedAccessException(url=="enroll" ? "Код устройства истёк или уже использован." : "Доступ отозван. Войдите в аккаунт и привяжите сервер заново.");
        throw new HttpRequestException("Шлюз вернул HTTP "+(int)status,null,status);
    }

    public async Task Attach(Account account)
    {
        CheckAddress();
        if (Registered || IsRunning) throw new InvalidOperationException("Сервер уже привязан.");
        string pending="pending-"+account.Name;
        string key=Vault.Load(pending,_directory);
        if (key.Length==0)
        {
            key=Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+','-').Replace('/','_');
            // A lost response must not consume a second device on retry.
            Vault.Store(pending,key,_directory);
        }
        RequireConfirmation();
        ClearHistory();
        await account.Attach(key);
        Vault.Store("device",key,_directory);
        Vault.Store(pending,"",_directory);
    }

    public void RemoveLocal()
    {
        if (Profile.Length==0 || IsRunning || Registered) throw new InvalidOperationException("Сначала отвяжите сервер.");
        ClearHistory();
        foreach (var file in new[]{"ui.json","engine-key.dpapi","stop","running.pid","confirm","unloaded.json"})
            File.Delete(Private(file));
        foreach (var file in Directory.GetFiles(_directory,"pending-*.dpapi")) File.Delete(file);
        Directory.Delete(_directory);
    }

    public async Task Pair(string code)
    {
        CheckAddress();
        if (code.Length!=43) throw new ArgumentException("Вставьте код устройства из кабинета, а не код приглашения.");
        if (IsRunning) throw new InvalidOperationException("Сначала отключите устройство.");
        string device=Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+','-').Replace('/','_');
        ClearHistory();
        using var response=await Post("enroll",code,new {device});
        RequireConfirmation();
        Vault.Store("device",device,_directory);
    }

    private sealed record Health(string Status);

    // The health endpoint is public. Do not send an account token or a device key.
    public async Task<bool> IsGatewayOnline(CancellationToken ct)
    {
        var health=await _http.GetFromJsonAsync<Health>("health",ct);
        return health?.Status=="ok";
    }

    public async Task<GatewayOverview> Overview(CancellationToken ct)
    {
        using var response=await Post("worker/overview",DeviceKey,new {},ct);
        return await response.Content.ReadFromJsonAsync<GatewayOverview>(ct)
            ?? throw new IOException("Пустой ответ шлюза.");
    }

    public async Task<DeviceState> Control(object? patch=null)
    {
        using var response=await Post("worker/control",DeviceKey,patch ?? new {});
        var state=await response.Content.ReadFromJsonAsync<DeviceState>();
        if (state?.Id==null || !DiagnosticEvents.ValidLabel(state.Id))
            throw new InvalidDataException("Некорректный идентификатор сервера.");
        return state;
    }

    public void Dispose()
    {
        CancelRecovery();
        _process?.Dispose();
        _http.Dispose();
    }
}
