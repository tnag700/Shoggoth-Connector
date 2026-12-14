using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows;

namespace ShoggothConnector;

internal static class Program
{
    [STAThread]
    public static void Main(string[] args)
    {
        if(args is ["--verify-release", var manifest, var zip])
        {
            try { Updates.VerifyFile(manifest,zip); }
            catch { Environment.ExitCode=1; }
            return;
        }
        bool preview = Array.Exists(args, a => a == "--preview");
        string? inviteFile=Array.Find(args,a=>a.EndsWith(".shoggoth",StringComparison.OrdinalIgnoreCase));
        Invitation? invitation=null;
        if (inviteFile!=null)
        {
            try { invitation=Invitation.Read(inviteFile); }
            catch(Exception ex)
            {
                MessageBox.Show(ex is ArgumentException or InvalidDataException ? ex.Message :
                    "Не удалось открыть приглашение. Сохраните файл .shoggoth на этом компьютере.","Shoggoth Connector");
                return;
            }
        }
        using var single = new Mutex(true, @"Local\ShoggothConnector" + (preview ? "Preview" : ""), out var primary);
        using var activate = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\ShoggothConnectorShow" + (preview ? "Preview" : ""));
        if (!primary)
        {
            if (invitation!=null)
            {
                try
                {
                    Directory.CreateDirectory(Vault.Root);
                    Vault.Store("incoming-invite",invitation.Encode());
                }
                catch (Exception)
                {
                    MessageBox.Show("Перетащите файл в открытое окно коннектора.","Shoggoth Connector");
                }
            }
            activate.Set();
            return;
        }
        if(!preview)
        {
            string? next=null;
            try { next=Updates.NextExecutable(); }
            catch (Exception) { MessageBox.Show("Не удалось подтвердить обновление. Запускаем установленную версию.","Shoggoth Connector"); }
            if(next!=null)
            {
                single.ReleaseMutex();
                single.Dispose();
                var start=new ProcessStartInfo(next){WorkingDirectory=Path.GetDirectoryName(next)!,UseShellExecute=false};
                if (inviteFile!=null) start.ArgumentList.Add(Path.GetFullPath(inviteFile));
                else if (Array.Exists(args,a=>a=="--tray")) start.ArgumentList.Add("--tray");
                Process.Start(start);
                return;
            }
        }

        var app = new Application();
        if (!preview)
        {
            try { Invitation.Register(); }
            catch (Exception ex) when (ex is UnauthorizedAccessException or IOException or System.Security.SecurityException)
            {
                // Restricted Windows profiles can still import a file inside the app.
            }
        }
        try
        {
            // The empty profile ID is the primary server. No --resume argument means normal startup.
            var resume=Array.Exists(args,a=>a=="--restart")
                ? Array.FindAll(args,a=>a.StartsWith("--resume=",StringComparison.Ordinal))
                    .Select(a=>a["--resume=".Length..]).ToArray()
                : null;
            var window = new ConnectorWindow(preview, Array.Exists(args, a => a == "--tray"),invitation,resume);
            var registration = ThreadPool.RegisterWaitForSingleObject(activate,
                (_, _) => window.Dispatcher.InvokeAsync(window.ActivateInvitation), null, Timeout.Infinite, false);
            app.Run(window);
            registration.Unregister(null);
            if (window.RestartAfterClose is { } restart)
            {
                // Starting while the mutex exists would only signal the closing window.
                single.ReleaseMutex();
                single.Dispose();
                Process.Start(restart);
            }
        }
        catch (Exception ex)
        {
            if (!preview) RecoveryLog.Record(Vault.Root,DateTimeOffset.UtcNow,"desktop_error",ex.HResult,"unknown");
            if (preview) File.WriteAllText(Path.Combine(Path.GetTempPath(), "connector-preview-error.log"),ex.ToString());
            else MessageBox.Show(ex.Message, "Shoggoth Connector", MessageBoxButton.OK, MessageBoxImage.Error);
            Environment.ExitCode = 1;
        }
    }
}
