using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace ShoggothConnector;

internal static class UpdateCache
{
    private const string LoginKey=@"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string InviteKey=@"Software\Classes\ShoggothConnector.Invitation\shell\open\command";
    private const string Exe="ShoggothConnector.exe";
    private static readonly Regex PackageName=new(@"\A[0-9a-f]{64}\.zip\z");

    // Older versions only updated the login command when the user changed a setting.
    // Replace only our own exact command. Never enable startup or change its arguments.
    internal static string LoginCommand(string root,string running,string login)
    {
        var prefix="\""+root+"\\";
        if (!login.StartsWith(prefix,StringComparison.OrdinalIgnoreCase)) return login;
        var match=Regex.Match(login[prefix.Length..],@"\A[0-9a-f]{64}\\(?:app\\)?ShoggothConnector\.exe""( --tray)?\z");
        return match.Success ? "\""+running+"\""+match.Groups[1].Value : login;
    }

    private static string[] RegisteredCommands(DirectoryInfo root,string running)
    {
        using var run=Registry.CurrentUser.OpenSubKey(LoginKey);
        string login=run?.GetValue("ShoggothConnector") as string ?? "";
        var replacement=LoginCommand(root.FullName,running,login);
        if (login!=replacement)
        {
            using var writable=Registry.CurrentUser.OpenSubKey(LoginKey,true);
            if (writable?.GetValue("ShoggothConnector") as string==login)
                writable.SetValue("ShoggothConnector",replacement);
        }
        using var invite=Registry.CurrentUser.OpenSubKey(InviteKey);
        return [run?.GetValue("ShoggothConnector") as string ?? "", invite?.GetValue("") as string ?? ""];
    }

    internal static void Prune(DirectoryInfo root,string hash,string running,string[]? commands=null)
    {
        var current=Path.Combine(root.FullName,hash);
        if (!PackageName.IsMatch(hash+".zip") || !string.Equals(running,Path.Combine(current,"app",Exe),StringComparison.OrdinalIgnoreCase)
            || IsLink(root) || IsLink(new DirectoryInfo(current)) || IsLink(new DirectoryInfo(Path.Combine(current,"app")))
            || !File.Exists(running) || IsLink(new FileInfo(running))) return;
        var archive=new FileInfo(current+".zip");
        if (!archive.Exists || IsLink(archive)) return;
        commands??=RegisteredCommands(root,running);
        var expired=DateTime.UtcNow.AddDays(-1);
        foreach (var file in root.EnumerateFiles())
        {
            try
            {
                if (IsLink(file)) continue;
                if (file.Name=="latest.json.new" ||
                    (file.Extension==".partial" && PackageName.IsMatch(Path.GetFileNameWithoutExtension(file.Name))))
                {
                    if (file.LastWriteTimeUtc<expired) file.Delete();
                    continue;
                }
                // A download can finish before its manifest is committed. Never touch newer files.
                if (!PackageName.IsMatch(file.Name) || file.Name==archive.Name ||
                    file.LastWriteTimeUtc>=archive.LastWriteTimeUtc) continue;
                var folder=new DirectoryInfo(Path.Combine(root.FullName,Path.GetFileNameWithoutExtension(file.Name)));
                if (commands.Any(command=>command.Contains(folder.FullName,StringComparison.OrdinalIgnoreCase))) continue;
                RemovePackage(file,folder);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException)
            {
                // A busy or unreadable package must not prevent cleanup of other releases.
            }
        }
    }

    private static bool IsLink(FileSystemInfo item) => (item.Attributes & FileAttributes.ReparsePoint)!=0;

    private static void RemovePackage(FileInfo archive,DirectoryInfo folder)
    {
        // Only delete files identified by the original ZIP. Never follow links or recursively
        // remove an arbitrary hash-shaped directory containing someone else's files.
        using (var stream=archive.Open(FileMode.Open,FileAccess.Read,FileShare.None))
        {
            if (Convert.ToHexStringLower(SHA256.HashData(stream))+".zip"!=archive.Name) return;
            stream.Position=0;
            using var zip=new ZipArchive(stream,ZipArchiveMode.Read);
            if (zip.GetEntry(Exe)==null) return;
            if (folder.Exists)
            {
                var files=new List<FileSystemInfo>();
                if (!CollectFiles(folder,folder.FullName,zip,files)) return;
                foreach (var item in files) item.Delete();
                folder.Delete();
            }
        }
        archive.Delete();
    }

    private static bool CollectFiles(DirectoryInfo folder,string root,ZipArchive zip,List<FileSystemInfo> files)
    {
        if (IsLink(folder)) return false;
        foreach (var item in folder.EnumerateFileSystemInfos())
        {
            if (IsLink(item) || (item.Attributes & FileAttributes.ReadOnly)!=0) return false;
            var name=Path.GetRelativePath(root,item.FullName).Replace('\\','/');
            if (item is DirectoryInfo child)
            {
                if (!zip.Entries.Any(e=>e.FullName.StartsWith(name+"/",StringComparison.Ordinal))
                    || !CollectFiles(child,root,zip,files)) return false;
            }
            else if (item is FileInfo file)
            {
                var entry=zip.GetEntry(name);
                if (entry==null || entry.Length!=file.Length) return false;
                using var check=file.Open(FileMode.Open,FileAccess.Read,FileShare.None);
                // ZIP extraction preserves the timestamp. Check edited files even if their length is unchanged.
                if (Math.Abs((file.LastWriteTimeUtc-entry.LastWriteTime.UtcDateTime).TotalSeconds)>2)
                {
                    using var original=entry.Open();
                    if (!SHA256.HashData(check).SequenceEqual(SHA256.HashData(original))) return false;
                }
            }
            files.Add(item);
        }
        return true;
    }
}
