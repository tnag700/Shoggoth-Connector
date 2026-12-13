using System;
using System.IO;
using System.Threading;
using System.Windows;

namespace ShoggothConnector;

internal static class Program
{
    [STAThread]
    public static void Main(string[] args)
    {
        bool preview = Array.Exists(args, a => a == "--preview");
        using var single = new Mutex(true, @"Local\ShoggothConnector" + (preview ? "Preview" : ""), out var primary);
        using var activate = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\ShoggothConnectorShow" + (preview ? "Preview" : ""));
        if (!primary) { activate.Set(); return; }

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
