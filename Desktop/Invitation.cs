using System;
using System.IO;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace ShoggothConnector;

internal static class Invitation
{
    private const string Prefix=Worker.Gateway+"account/#join=";
    public static string Parse(string value)
    {
        string url=value.Trim();
        if (!url.StartsWith(Prefix,StringComparison.Ordinal) ||
            !Regex.IsMatch(url[Prefix.Length..],@"\A[A-Za-z0-9_-]{43}\z"))
            throw new ArgumentException("Вставьте полную ссылку приглашения этого шлюза. Код вводится отдельно.");
        return url[Prefix.Length..];
    }

    public static string Read(string path)
    {
        if (!Path.GetExtension(path).Equals(".shoggoth",StringComparison.OrdinalIgnoreCase) ||
            Path.GetFullPath(path).StartsWith(@"\\",StringComparison.Ordinal))
            throw new ArgumentException("Выберите локальный файл .shoggoth.");
        using var file=File.OpenRead(path);
        if (file.Length>1024) throw new InvalidDataException("Файл приглашения слишком большой.");
        using var reader=new StreamReader(file);
        return Prefix+Parse(reader.ReadToEnd());
    }

    public static void Register()
    {
        using var classes=Registry.CurrentUser.CreateSubKey(@"Software\Classes");
        using var ext=classes.CreateSubKey(".shoggoth");
        const string app="ShoggothConnector.Invitation";
        if (ext.GetValue("") is string other && other.Length>0 && other!=app)
            throw new InvalidOperationException("Расширение уже занято. Используйте кнопку «Открыть файл».");
        using var command=classes.CreateSubKey(app+@"\shell\open\command");
        command.SetValue("","\""+Environment.ProcessPath+"\" \"%1\"");
        ext.SetValue("",app);
    }
}
