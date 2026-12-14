using System;
using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace ShoggothConnector;

internal sealed class Invitation
{
    private const string Prefix=Worker.Gateway+"account/#join=";
    public string Link { get; }
    public string? Code { get; }
    public DateTimeOffset? Until { get; }

    private Invitation(string url,string? code=null,DateTimeOffset? until=null)
    {
        Link=Parse(url);
        Code=code;
        Until=until;
    }

    public static string Parse(string value)
    {
        string url=value.Trim();
        if (!url.StartsWith(Prefix,StringComparison.Ordinal) ||
            !Regex.IsMatch(url[Prefix.Length..],@"\A[A-Za-z0-9_-]{43}\z"))
            throw new ArgumentException("Нужна полная ссылка приглашения этого шлюза.");
        return url[Prefix.Length..];
    }

    // Only the two join credentials go to the configured gateway. Never navigate to a file-supplied URL.
    public string Encode() => Code==null ? Prefix+Link :
        JsonSerializer.Serialize(new {version=1,url=Prefix+Link,code=Code,until=Until?.ToUnixTimeMilliseconds()});

    public static Invitation Decode(string content)
    {
        if (!content.TrimStart().StartsWith('{')) return new Invitation(content);
        const string invalid="Файл приглашения повреждён. Попросите администратора прислать новый.";
        try
        {
            using var json=JsonDocument.Parse(content);
            var root=json.RootElement;
            if (!root.TryGetProperty("version",out var version) || !version.TryGetInt32(out int format) || format!=1)
                throw new ArgumentException("Неизвестный формат приглашения. Проверьте обновления коннектора.");
            if (!root.TryGetProperty("url",out var url) || url.GetString() is not string address ||
                !root.TryGetProperty("code",out var code) || code.GetString() is not string value ||
                !Regex.IsMatch(value,@"\A[0-9a-f]{20}\z") ||
                !root.TryGetProperty("until",out var until) || !until.TryGetInt64(out long time))
                throw new ArgumentException(invalid);
            return new Invitation(address,value,DateTimeOffset.FromUnixTimeMilliseconds(time));
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or ArgumentOutOfRangeException)
        {
            throw new ArgumentException(invalid);
        }
    }

    public static Invitation Read(string path)
    {
        if (!Path.GetExtension(path).Equals(".shoggoth",StringComparison.OrdinalIgnoreCase) ||
            Path.GetFullPath(path).StartsWith(@"\\",StringComparison.Ordinal))
            throw new ArgumentException("Выберите локальный файл .shoggoth.");
        using var file=File.OpenRead(path);
        if (file.Length>1024) throw new InvalidDataException("Файл приглашения слишком большой.");
        using var reader=new StreamReader(file);
        return Decode(reader.ReadToEnd());
    }

    public static void Register()
    {
        const string app="ShoggothConnector.Invitation";
        using var existing=Registry.ClassesRoot.OpenSubKey(".shoggoth");
        if (existing?.GetValue("") is string other && other.Length>0 && other!=app) return;
        using var classes=Registry.CurrentUser.CreateSubKey(@"Software\Classes");
        using var command=classes.CreateSubKey(app+@"\shell\open\command");
        command.SetValue("","\""+Environment.ProcessPath+"\" \"%1\"");
        using var ext=classes.CreateSubKey(".shoggoth");
        ext.SetValue("",app);
    }
}
