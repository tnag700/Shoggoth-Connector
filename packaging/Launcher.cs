using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows.Forms;

// The original updater opens ShoggothConnector.exe at the ZIP root.
// Forward every argument directly to the self-contained WPF application.
internal static class Launcher
{
    private static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') slashes = slashes * 2 + 1;
            result.Append('\\', slashes).Append(c);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool wait = args.Contains("--verify-release") || args.Contains("--preview");
        try
        {
            string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app", "ShoggothConnector.exe");
            var start = new ProcessStartInfo(path, string.Join(" ", args.Select(Quote))) { UseShellExecute = false };
            using (var app = Process.Start(start))
            {
                if (!wait) return 0;
                app.WaitForExit();
                return app.ExitCode;
            }
        }
        catch (Exception)
        {
            if (!wait) MessageBox.Show("Распакуйте архив целиком. В папке app должно быть приложение Shoggoth Connector.", "Shoggoth Connector");
            return 1;
        }
    }
}
