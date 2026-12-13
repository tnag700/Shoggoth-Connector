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
        using var single = new Mutex(true, @"Local\ShoggothConnector" + (preview ? "Preview" : ""), out var primary);
        using var activate = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\ShoggothConnectorShow" + (preview ? "Preview" : ""));
        if (!primary) { activate.Set(); return; }
        if(!preview)
        {
            string? next=null;
            try { next=Updates.NextExecutable(); }
            catch (Exception) { MessageBox.Show("Не удалось подтвердить обновление. Запускаем установленную версию.","Shoggoth Connector"); }
            if(next!=null)
            {
                single.ReleaseMutex();
                single.Dispose();
                Process.Start(new ProcessStartInfo(next,Array.Exists(args,a=>a=="--tray")?"--tray":"")
                    {WorkingDirectory=Path.GetDirectoryName(next)!,UseShellExecute=false});
                return;
            }
        }

        var app = new Application();
        try
        {
            var window = new ConnectorWindow(preview, Array.Exists(args, a => a == "--tray"));
            var registration = ThreadPool.RegisterWaitForSingleObject(activate,
                (_, _) => window.Dispatcher.InvokeAsync(window.Restore), null, Timeout.Infinite, false);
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
