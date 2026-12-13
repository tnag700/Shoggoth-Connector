using System;
using System.Diagnostics;
using System.IO;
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
        string? invitation=null;
        if (inviteFile!=null)
        {
            try { invitation=Invitation.Read(inviteFile); }
            catch(Exception) { MessageBox.Show("Не удалось прочитать приглашение этого шлюза.","Shoggoth Connector"); return; }
        }
        using var single = new Mutex(true, @"Local\ShoggothConnector" + (preview ? "Preview" : ""), out var primary);
        using var activate = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\ShoggothConnectorShow" + (preview ? "Preview" : ""));
        if (!primary)
        {
            if (invitation!=null)
            {
                Directory.CreateDirectory(Vault.Root);
                Vault.Store("incoming-invite",invitation);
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
        try
        {
            var window = new ConnectorWindow(preview, Array.Exists(args, a => a == "--tray"),invitation);
            var registration = ThreadPool.RegisterWaitForSingleObject(activate,
                (_, _) => window.Dispatcher.InvokeAsync(window.ActivateInvitation), null, Timeout.Infinite, false);
            app.Run(window);
            registration.Unregister(null);
        }
        catch (Exception ex)
        {
            if (preview) File.WriteAllText(Path.Combine(Path.GetTempPath(), "connector-preview-error.log"),ex.ToString());
            else MessageBox.Show(ex.Message, "Shoggoth Connector", MessageBoxButton.OK, MessageBoxImage.Error);
            Environment.ExitCode = 1;
        }
    }
}
