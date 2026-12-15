using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace ShoggothConnector;

// One process per desktop session. The pipe carries only profile IDs and PIDs.
// The worker owns the running request and is the only one allowed to signal
// desktop_lost. A dead desktop alone is not permission to reconnect a server.
internal sealed class DesktopWatch(int attempts,Action<string> log) : IDisposable
{
    // Reserved by connector.mjs after /worker/leave and cleanup of running.pid.
    private const int DesktopLost=76;
    private readonly Dictionary<string,int> _active=new();
    private Process? _watcher;

    private static ProcessStartInfo Self()
    {
        string exe=Environment.ProcessPath ?? throw new IOException("Отсутствует путь приложения.");
        var start=new ProcessStartInfo(exe) {UseShellExecute=false,CreateNoWindow=true,
            WorkingDirectory=AppContext.BaseDirectory};
        if (Path.GetFileName(exe).Equals("dotnet.exe",StringComparison.OrdinalIgnoreCase))
            start.ArgumentList.Add(typeof(DesktopWatch).Assembly.Location);
        return start;
    }

    // Called on the dispatcher only. Zero withdraws the profile before a manual stop.
    internal void Track(string profile,int pid)
    {
        if (pid>0) _active[profile]=pid;
        else _active.Remove(profile);
        if (_active.Count==0) { Dispose(); return; }
        try
        {
            if (_watcher is { HasExited:false })
            {
                _watcher.StandardInput.WriteLine($"{pid}:{profile}");
                return;
            }
            _watcher?.Dispose();
            _watcher=null;
            var start=Self();
            start.RedirectStandardInput=true;
            start.StandardInputEncoding=new UTF8Encoding(false);
            start.ArgumentList.Add("--watch-desktop");
            start.ArgumentList.Add(Environment.ProcessId.ToString());
            start.ArgumentList.Add(attempts.ToString());
            _watcher=Process.Start(start) ?? throw new IOException();
            foreach (var pair in _active)
                _watcher.StandardInput.WriteLine($"{pair.Value}:{pair.Key}");
        }
        catch (Exception ex) when (ex is IOException or Win32Exception or InvalidOperationException)
        {
            CloseWatcher();
            log("Не удалось включить восстановление окна. Текущие подключения продолжают работать.");
        }
    }

    private void CloseWatcher()
    {
        if (_watcher==null) return;
        try
        {
            _watcher.StandardInput.WriteLine("quit");
            _watcher.StandardInput.Close();
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException) { }
        finally { _watcher.Dispose(); _watcher=null; }
    }

    public void Dispose()
    {
        _active.Clear();
        CloseWatcher();
    }

    internal static int? NextAttempt(int previous,TimeSpan uptime) =>
        uptime>=TimeSpan.FromMinutes(2) ? 1 : previous<3 ? previous+1 : null;

    internal static bool RunIfWatcher(string[] args,string directory)
    {
        if (args is not ["--watch-desktop",var ownerText,var retriesText]) return false;
        if (!int.TryParse(ownerText,out int pid) || !int.TryParse(retriesText,out int retries)
            || retries is <0 or >3 || pid<=0 || pid==Environment.ProcessId) return true;
        try
        {
            using var owner=Process.GetProcessById(pid);
            // Keep the handle while the desktop is alive. Windows can discard
            // the process record before the pipe reports EOF.
            _=owner.Handle;
            var started=owner.StartTime.ToUniversalTime();
            if (!string.Equals(owner.MainModule?.FileName,Environment.ProcessPath,StringComparison.OrdinalIgnoreCase)) return true;
            Observe(owner,started,retries,directory);
        }
        catch (Exception ex) when (ex is IOException or ArgumentException or Win32Exception
            or InvalidOperationException or UnauthorizedAccessException)
        {
            // The owner may already be gone. Never guess which servers to restore.
            Environment.ExitCode=1;
        }
        return true;
    }

    private static void Observe(Process owner,DateTime started,int retries,string directory)
    {
        var workers=new Dictionary<string,Process>();
        try
        {
            using var input=new StreamReader(Console.OpenStandardInput(),Encoding.UTF8);
            while (input.ReadLine() is { } line)
            {
                if (line=="quit") return;
                var fields=line.Split(':');
                if (fields.Length!=2 || !int.TryParse(fields[0],out int pid) || pid<0) return;
                string profile=fields[1];
                if (profile.Length>0 && !Guid.TryParseExact(profile,"N",out _)) return;
                if (workers.Remove(profile,out var prior)) prior.Dispose();
                if (pid==0) continue;
                try
                {
                    var worker=Process.GetProcessById(pid);
                    workers.Add(profile,worker);
                    // Pin the handle now, so an exit code can never be read from a reused PID.
                    _=worker.Handle;
                }
                catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception)
                {
                    if (workers.Remove(profile,out var gone)) gone.Dispose();
                }
            }

            // EOF can also be a broken pipe while the UI is still alive.
            if (workers.Count==0 || !owner.WaitForExit(5000)) return;
            var ended=new DateTimeOffset(owner.ExitTime.ToUniversalTime());
            int? attempt=NextAttempt(retries,ended.UtcDateTime-started);

            // Wait concurrently. One idle slot must not reopen the desktop while
            // another still streams a response to a client.
            using var timeout=new CancellationTokenSource(TimeSpan.FromMinutes(11));
            try
            {
                Task.WhenAll(workers.Values.Select(p=>p.WaitForExitAsync(timeout.Token)))
                    .GetAwaiter().GetResult();
            }
            catch (OperationCanceledException) { return; }
            var profiles=new List<string>();
            foreach (var (profile,worker) in workers)
            {
                if (worker.ExitCode!=DesktopLost) continue;
                string dir=profile.Length==0 ? directory : Path.Combine(directory,"servers",profile);
                if (!File.Exists(Path.Combine(dir,"device.dpapi")) || File.Exists(Path.Combine(dir,"confirm"))
                    || File.Exists(Path.Combine(dir,"stop"))) continue;
                RecoveryLog.Record(dir,ended,"desktop_error",owner.ExitCode,"unknown");
                if (attempt==null)
                    RecoveryLog.Record(dir,DateTimeOffset.UtcNow,"retry_limit",0,"unknown");
                profiles.Add(profile);
            }
            if (profiles.Count==0 || attempt==null) return;
            var start=Self();
            start.ArgumentList.Add("--tray");
            start.ArgumentList.Add("--restart");
            start.ArgumentList.Add("--recovered="+attempt);
            foreach (string profile in profiles) start.ArgumentList.Add("--resume="+profile);
            using var replacement=Process.Start(start);
        }
        finally
        {
            foreach (var worker in workers.Values) worker.Dispose();
        }
    }
}
