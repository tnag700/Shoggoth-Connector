using System;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace ShoggothConnector;

// Stored separately for each profile. Never persist output, URLs or exception text.
internal sealed record DiagnosticEntry(long Time,string Reason,int Code,string Update,
    [property:JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] string? RequestId=null,
    [property:JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] int? DurationMs=null);

internal static class RecoveryLog
{
    private sealed record Entry(DateTimeOffset Time,string Reason,int Code,string Update,string? RequestId=null,int? DurationMs=null);
    // stdout callbacks and the desktop poll can record events concurrently.
    private static readonly Lock WriteLock=new();
    // Rebuild every field from an allowlist. Neither the UI text nor raw log lines are uploadable.
    public static DiagnosticEntry[] Snapshot(string directory,DateTimeOffset now)
    {
        lock (WriteLock) return SnapshotLocked(directory,now);
    }

    private static DiagnosticEntry[] SnapshotLocked(string directory,DateTimeOffset now)
    {
        var path=Path.Combine(directory,"recovery.jsonl");
        if (!File.Exists(path)) return [];
        var entries=new System.Collections.Generic.List<DiagnosticEntry>();
        foreach (var line in File.ReadLines(path).TakeLast(128))
        {
            Entry? item;
            try { item=JsonSerializer.Deserialize<Entry>(line); }
            catch (JsonException) { continue; }
            if (item==null || item.Time>now || item.Time<=now.AddHours(-72).AddMinutes(1)) continue;
            if (item.Reason==null || !DiagnosticEvents.ValidDetails(item.RequestId,item.DurationMs)) continue;
            if (!DiagnosticEvents.Known(item.Reason) && item.Reason is not ("start" or "stop" or "retry" or "retry_limit" or "restart" or "update"
                or "desktop_error" or "start_failed" or "process_exit" or "online" or "offline" or "gateway_error"
                or "engine_unavailable")) continue;
            if (item.Update is not ("enabled" or "disabled" or "checking" or "downloading" or "ready" or "installing" or "unknown")) continue;
            entries.Add(new(item.Time.ToUnixTimeMilliseconds(),item.Reason,item.Code,item.Update,item.RequestId,item.DurationMs));
        }
        return entries.TakeLast(60).ToArray();
    }

    public static void Record(string directory,DiagnosticEntry entry) =>
        Rewrite(directory,DateTimeOffset.UtcNow,new Entry(DateTimeOffset.FromUnixTimeMilliseconds(entry.Time),
            entry.Reason,entry.Code,entry.Update,entry.RequestId,entry.DurationMs));

    public static void Prune(string directory,DateTimeOffset now) => Rewrite(directory,now,null);

    public static void Record(string directory,DateTimeOffset now,string reason,int code,string update) =>
        Rewrite(directory,now,new Entry(now,reason,code,update));

    // The start of a missed-poll interval predates other events already on disk.
    public static void RecordGap(string directory,long time,string reason)
    {
        var now=DateTimeOffset.UtcNow;
        var from=DateTimeOffset.FromUnixTimeMilliseconds(time);
        if (from>now.AddHours(-72).AddMinutes(1))
            Rewrite(directory,now,new Entry(from,reason,0,"unknown"));
    }

    private static void Rewrite(string directory,DateTimeOffset now,Entry? entry)
    {
        lock (WriteLock)
        {
            // Callers can acquire the lock out of timestamp order. Do not prune a concurrent writer as future-dated.
            var acquired=DateTimeOffset.UtcNow;
            RewriteLocked(directory,now>acquired ? now : acquired,entry);
        }
    }

    private static void RewriteLocked(string directory,DateTimeOffset now,Entry? entry)
    {
        var path=Path.Combine(directory,"recovery.jsonl");
        try
        {
            if (File.Exists(path+".new")) File.Delete(path+".new");
            if (entry==null && !File.Exists(path)) return;
            var lines=File.Exists(path) ? File.ReadAllLines(path) : [];
            var kept=lines.TakeLast(entry==null ? 128 : 127).Where(line=>{
                try
                {
                    var item=JsonSerializer.Deserialize<Entry>(line);
                    return item!=null && item.Time<=now && item.Time>now.AddHours(-72).AddMinutes(1);
                }
                catch (JsonException) { return false; }
            }).ToList();
            if (entry!=null) kept.Add(JsonSerializer.Serialize(entry));
            else if (kept.Count==lines.Length) return;
            if (kept.Count==0) { File.Delete(path); return; }
            File.WriteAllLines(path+".new",kept);
            File.Move(path+".new",path,true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Diagnostics must not prevent reconnection on a full disk.
        }
    }
}

internal sealed partial class Worker
{
    private string? _instance;
    private string _update="enabled";
    private bool _wanted;
    private int _attempts;
    private DateTimeOffset _started, _retryAt, _pruneAt;
    internal bool Recovering => _wanted && _process==null;
    internal bool ConnectedOrRecovering => IsRunning || Recovering;

    private string? _lastConnection;
    private sealed record ConnectionNotice(string Reason,long Time);
    private ConnectionNotice? _connectionNotice;
    private string? _recoveryCause;
    private DiagnosticEntry[]? _pendingReport;
    private DateTimeOffset _sendAfter;
    private int _reportAttempts;

    // Take only the current incident. The longer preview remains a manual action.
    internal static DiagnosticEntry[] Incident(DiagnosticEntry[] entries,string cause)
    {
        int start=Array.FindLastIndex(entries,e=>e.Reason==cause);
        if (start<0) return [];
        int end=Array.FindLastIndex(entries,e=>e.Reason=="online");
        if (end<=start) return [];
        entries=entries[..(end+1)];
        // Missed poll intervals are appended only on reconnect. Include errors that occurred inside the gap.
        if (cause is "offline" or "engine_unavailable")
        {
            long since=entries[start].Time;
            return entries.Where(e=>e.Time>=since).OrderBy(e=>e.Time).ToArray();
        }
        return entries[start..];
    }

    private async Task ReportRecovery(DateTimeOffset now,bool enabled)
    {
        var notice=Interlocked.Exchange(ref _connectionNotice,null);
        if (!enabled)
        {
            _pendingReport=null;
            _recoveryCause=null;
        }
        try
        {
            if (notice!=null)
            {
                var cause=_recoveryCause ?? (notice.Reason=="online" ? null : notice.Reason);
                _recoveryCause=null;
                if (cause!=null)
                {
                    if (cause is "offline" or "engine_unavailable")
                        RecoveryLog.RecordGap(_directory,notice.Time,cause);
                    RecordEvent("online");
                    _lastConnection="online";
                    if (enabled)
                    {
                        _pendingReport=Incident(DiagnosticEntries(),cause);
                        _reportAttempts=0;
                    }
                }
            }
            if (!enabled || _pendingReport is not {Length:>0} entries || now<_sendAfter || !Registered) return;
            _reportAttempts++;
            using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(3));
            using var response=await Post("worker/diagnostics",DeviceKey,
                new {version=Updates.Current.ToString(3),entries,automatic=true},timeout.Token);
            _pendingReport=null;
            _sendAfter=now.AddMinutes(1);
            Log?.Invoke("После восстановления на шлюз отправлен краткий отчёт.");
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException
            or UnauthorizedAccessException or System.Security.Cryptography.CryptographicException)
        {
            // Never interrupt the live worker or change its own restart budget.
            if (ex is UnauthorizedAccessException || _reportAttempts>=3 ||
                ex is HttpRequestException {StatusCode:System.Net.HttpStatusCode.BadRequest})
            {
                _pendingReport=null;
                Log?.Invoke("Не удалось передать автоотчёт. Журнал можно отправить вручную в разделе «События».");
            }
            _sendAfter=now.AddSeconds(_reportAttempts<=1 ? 30 : 90);
        }
    }

    internal void ObserveConnection(bool? online)
    {
        var reason=online switch {true=>"online",false=>"offline",null=>"gateway_error"};
        if (_lastConnection==reason) return;
        _lastConnection=reason;
        RecordEvent(reason);
    }

    internal void ObserveGatewayFailure(Exception error)
    {
        var (reason,code)=DiagnosticEvents.GatewayFailure(error);
        string signature=reason+":"+code;
        if (_lastConnection==signature) return;
        _lastConnection=signature;
        var entry=new DiagnosticEntry(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),reason,code,_update);
        RecoveryLog.Record(_directory,entry);
        Log?.Invoke(DiagnosticEvents.Describe(entry));
    }

    private void RecordEvent(string reason) =>
        RecoveryLog.Record(_directory,DateTimeOffset.UtcNow,reason,0,_update);

    internal DiagnosticEntry[] DiagnosticEntries() => RecoveryLog.Snapshot(_directory,DateTimeOffset.UtcNow);

    internal async Task UploadDiagnostics(DiagnosticEntry[] entries)
    {
        if (!Registered || entries.Length is <1 or >60)
            throw new InvalidOperationException("Для отправки нужны привязанный сервер и события.");
        using var response=await Post("worker/diagnostics",DeviceKey,
            new {version=Updates.Current.ToString(3),entries});
    }

    private void CancelRecovery()
    {
        _pendingReport=null;
        _recoveryCause=null;
        Interlocked.Exchange(ref _connectionNotice,null);
        if (_wanted) ConnectionChanged?.Invoke(Profile,0);
        _wanted=false;
        _attempts=0;
    }

    private void Schedule(DateTimeOffset now)
    {
        if (_attempts>=3)
        {
            CancelRecovery();
            RecordEvent("retry_limit");
            Log?.Invoke("Три попытки восстановления не удались. Проверьте движок и нажмите «Подключиться».");
            return;
        }
        int delay=_attempts switch {0=>4,1=>12,_=>30};
        _attempts++;
        _retryAt=now.AddSeconds(delay);
        Log?.Invoke($"Восстановление подключения через {delay} с. Попытка {_attempts} из 3.");
    }

    // Serialized with Stop and DrainForUpdate by the desktop refresh loop.
    // Only supervise the child we launched. Never replay a generation or start an engine.
    internal async Task Supervise(DateTimeOffset now,string update,bool autoDiagnostics=true)
    {
        if (now>=_pruneAt)
        {
            _pruneAt=now.AddMinutes(1);
            RecoveryLog.Prune(_directory,now);
        }
        if (_update!=update)
        {
            _update=update;
            if (_process is {HasExited:false} running)
            {
                try { await running.StandardInput.WriteLineAsync("update:"+update); }
                catch (Exception ex) when (ex is IOException or InvalidOperationException) { }
            }
        }
        if (!_wanted) return;
        if (_process!=null)
        {
            if (!_process.HasExited)
            {
                await ReportRecovery(now,autoDiagnostics);
                return;
            }
            int code=_process.ExitCode;
            _process.Dispose();
            _process=null;
            if (code==0) { CancelRecovery(); return; }
            RecoveryLog.Record(_directory,now,"process_exit",code,update);
            _pendingReport=null;
            _recoveryCause=autoDiagnostics ? "process_exit" : null;
            Log?.Invoke($"Рабочий процесс завершился с кодом {code}.");
            // 77/78 are terminal authentication and configuration errors from connector.mjs.
            if (code is 77 or 78 || !Registered || !Confirmed) CancelRecovery();
            else
            {
                if (now-_started>=TimeSpan.FromMinutes(2)) _attempts=0;
                Schedule(now);
            }
            if (!Registered) return;
            try
            {
                using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(2));
                using var response=await Post("worker/leave",DeviceKey,
                    new {instance=_instance,reason="process_exit",exitCode=code,update},timeout.Token);
            }
            catch (UnauthorizedAccessException) { CancelRecovery(); }
            catch (Exception) { Log?.Invoke("Не удалось передать код завершения шлюзу."); }
            return;
        }
        if (now<_retryAt) return;
        if (!Registered || !Confirmed || IsRunning || File.Exists(Private("stop")))
        {
            CancelRecovery();
            return;
        }
        RecordEvent("retry");
        try { Launch(); }
        catch (Exception ex) when (ex is IOException or System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            RecoveryLog.Record(_directory,now,"start_failed",ex.HResult,update);
            Schedule(now);
        }
    }
}
