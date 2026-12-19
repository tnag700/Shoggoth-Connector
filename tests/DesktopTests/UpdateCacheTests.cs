using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using ShoggothConnector;

internal static class UpdateCacheTests
{
    internal static void Run(string directory)
    {
        var root=Directory.CreateDirectory(Path.Combine(directory,"cache-test"));
        var now=DateTime.UtcNow;
        string Package(int index,bool extract=true)
        {
            var temp=Path.Combine(root.FullName,"test.zip");
            using (var zip=ZipFile.Open(temp,ZipArchiveMode.Create))
            {
                foreach (var name in new[]{"ShoggothConnector.exe","app/ShoggothConnector.exe","worker/connector.mjs"})
                {
                    using var entry=zip.CreateEntry(name).Open();
                    entry.WriteByte((byte)index);
                }
            }
            var hash=Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(temp)));
            var target=Path.Combine(root.FullName,hash);
            File.Move(temp,target+".zip");
            File.SetLastWriteTimeUtc(target+".zip",now.AddDays(index-20));
            if (extract)
            {
                ZipFile.ExtractToDirectory(target+".zip",target);
                Directory.SetCreationTimeUtc(target,now.AddDays(index-20));
            }
            return target;
        }

        string old=Package(1), archiveOnly=Package(2,false), startup=Package(3), custom=Package(4);
        string locked=Package(5), previous=Package(6), current=Package(7), pending=Package(8,false);
        File.WriteAllText(Path.Combine(custom,"my-notes.txt"),"keep");
        string partial=archiveOnly+".zip.partial";
        File.WriteAllText(partial,"incomplete");
        File.SetLastWriteTimeUtc(partial,now.AddDays(-2));
        File.WriteAllText(pending+".zip.partial","active");
        foreach (var name in new[]{"latest.json","notified-version.txt","notes.zip","latest.json.new"})
            File.WriteAllText(Path.Combine(root.FullName,name),"keep");

        string exe=Path.Combine(current,"app","ShoggothConnector.exe");
        string login=$"\"{startup}\\app\\ShoggothConnector.exe\" --tray";
        if (UpdateCache.LoginCommand(root.FullName,exe,login)!=$"\"{exe}\" --tray" ||
            UpdateCache.LoginCommand(root.FullName,exe,$"\"{startup}\\ShoggothConnector.exe\"")!=$"\"{exe}\"")
            throw new Exception("Автозапуск остался на старой версии");
        foreach (var command in new[]{"",login+" --custom","\"C:\\Portable\\ShoggothConnector.exe\""})
            if (UpdateCache.LoginCommand(root.FullName,exe,command)!=command)
                throw new Exception("Изменены посторонние параметры автозапуска");
        var changed=Package(0);
        string script=Path.Combine(changed,"worker","connector.mjs");
        File.WriteAllBytes(script,[42]);
        File.SetLastWriteTimeUtc(script,now.AddHours(-2));
        void Clean(string running) => UpdateCache.Prune(root,Path.GetFileName(current),running,[login]);
        Clean(Path.Combine(previous,"ShoggothConnector.exe"));
        if (!Directory.Exists(old) || !File.Exists(archiveOnly+".zip"))
            throw new Exception("До запуска новой версии кэш изменился");

        using (File.OpenRead(locked+".zip")) Clean(exe);
        if (!Directory.Exists(locked) || !File.Exists(locked+".zip"))
            throw new Exception("Занятый пакет удалён частично");
        Clean(exe);
        Clean(exe);
        foreach (var path in new[]{old,archiveOnly,locked,previous})
            if (Directory.Exists(path) || File.Exists(path+".zip"))
                throw new Exception("Остался устаревший пакет");
        foreach (var path in new[]{startup,custom,current,changed})
            if (!File.Exists(Path.Combine(path,"worker","connector.mjs")) || !File.Exists(path+".zip"))
                throw new Exception("Удалена защищённая версия");
        if (File.Exists(partial) || !File.Exists(pending+".zip") || !File.Exists(pending+".zip.partial"))
            throw new Exception("Очистка перепутала старую и текущую загрузку");
        foreach (var name in new[]{"latest.json","notified-version.txt","notes.zip","latest.json.new"})
            if (!File.Exists(Path.Combine(root.FullName,name))) throw new Exception("Удалён файл "+name);
    }
}
