using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.Text;
using ShoggothConnector;

internal static class OpenCodeTests
{
    private static void Check(bool success,string error)
    {
        if (!success) throw new Exception("OpenCode: "+error);
    }

    private static void MustReject(Action action)
    {
        try { action(); }
        catch (Exception ex) when (ex is InvalidOperationException or InvalidDataException) { return; }
        throw new Exception("OpenCode: не отклонена опасная или конфликтующая настройка");
    }

    internal static async Task Run(string root,Uri gateway,Account account,string[] clients)
    {
        string home=Path.Combine(root,"профиль OpenCode");
        string config=Path.Combine(home,".config","opencode");
        string secrets=Path.Combine(home,"private");
        Directory.CreateDirectory(config);
        var target=new OpenCodeConfig(config,secrets,new Uri(gateway,"v1").AbsoluteUri);
        string keyPath=Path.Combine(secrets,"opencode-"+account.Name+".key");
        string json=Path.Combine(config,"opencode.json");
        string jsonc=json+"c";
        var overview=new GatewayOverview([
            new("aaaabbbbcccc",null,"Basalt","",[new("team/Qwen:4",32768)],true,0,null),
            new("111122223333",null,"Strata","",[new("team/Qwen:4",8192)],false,1,null)
        ],[]);
        var grouped=OpenCodeConfig.Catalog(overview);
        Check(grouped.Length==1 && grouped[0].Context==8192,"контекст общего пула");
        MustReject(()=>OpenCodeConfig.Catalog(overview,true));
        var owned=overview with {OpenCodeOwners=true,Servers=[
            overview.Servers[0] with {Owner="alice",OpenCodeRoute="alice~1234567890abcdef"},
            overview.Servers[1] with {Owner="bob",OpenCodeRoute="bob~fedcba0987654321"},
            overview.Servers[1] with {Owner="alice",OpenCodeRoute="alice~1234567890abcdef",Models=[new("team/Qwen:4",16384)]},
            overview.Servers[1]
        ]};
        var expanded=OpenCodeConfig.Catalog(owned,true);
        Check(expanded.Length==3 && expanded[0].Context==8192 && expanded[1].Context==16384 && expanded[2].Context==8192,
            "общий минимум и независимые контексты двух исполнителей");
        MustReject(()=>OpenCodeConfig.Catalog(owned with {Servers=[owned.Servers[0] with {Owner="fake"}]},true));
        MustReject(()=>OpenCodeConfig.Catalog(owned with {Servers=[owned.Servers[0] with {OpenCodeRoute="{file:key}"}]},true));
        MustReject(()=>OpenCodeConfig.Catalog(new GatewayOverview([],[])));
        MustReject(()=>OpenCodeConfig.Catalog(new GatewayOverview([
            overview.Servers[0] with {Models=[new("{file:example}",4096)]}],[])));
        foreach(string broken in new[]{"not json","[]","{\"provider\":[],}","{\"provider\":{},\"providers\":{}}",
            "{\"provider\":{},\"provider\":{}}","{\"provider\":{\"cyberkolkhoz\":{}}}",
            "{\"disabled_providers\":[\"cyberkolkhoz\"]}","{\"enabled_providers\":[\"other\"]}"})
            MustReject(()=>target.Configure(Encoding.UTF8.GetBytes(broken),grouped,keyPath));

        const string other="\"other\": {\"name\":\"Мой провайдер\",\"models\": {}}";
        foreach(bool modern in new[]{false,true})
        {
            string section=modern ? "providers" : "provider";
            string text="// настройки\n{\"model\":\"other/test\", \""+section+"\": { /* оставить */ "+other+",},}";
            byte[] original=[..Encoding.UTF8.Preamble,..Encoding.UTF8.GetBytes(text)];
            var saved=target.Configure(original,grouped,keyPath);
            Check(saved.AsSpan().StartsWith(Encoding.UTF8.Preamble) &&
                Encoding.UTF8.GetString(saved).Contains("/* оставить */ "+other+",}"),"комментарии или второй провайдер");
            Check(target.Configure(saved,grouped,keyPath).SequenceEqual(saved),"повторное подключение изменило файл");
            var ownerConfig=target.Configure(saved,expanded,keyPath);
            Check(Encoding.UTF8.GetString(ownerConfig).Contains("@alice · team/Qwen:4"),"подпись владельца");
            Check(target.Configure(ownerConfig,grouped,keyPath).SequenceEqual(saved),"выключение режима владельцев");
            var changed=target.Configure(saved,[new("model-0",16384)],keyPath);
            Check(!Encoding.UTF8.GetString(changed).Contains("team/Qwen:4"),"устаревшая модель");
            MustReject(()=>target.Configure(saved,grouped,keyPath+".other"));
        }

        // Test a locked destination after staging the config. Both files must be rolled back.
        Directory.CreateDirectory(keyPath);
        try { await target.Connect(account,default); throw new Exception("Занятый путь ключа принят"); }
        catch(Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        Check(!File.Exists(jsonc),"после отказа записи ключа осталась битая ссылка");
        Directory.Delete(keyPath);
        var models=await target.Connect(account,default);
        Check(models.Length==2 && File.Exists(jsonc),"каталог шлюза");
        string key=await account.GetHarnessKey();
        string settings=File.ReadAllText(jsonc);
        Check(File.ReadAllText(keyPath)==key && !settings.Contains(key),"секрет в JSON");
        Check(settings.Contains("{file:"+keyPath.Replace('\\','/')+"}"),"экранирован путь ключа");
        var acl=new FileInfo(keyPath).GetAccessControl();
        using var identity=WindowsIdentity.GetCurrent();
        Check(acl.AreAccessRulesProtected && acl.GetAccessRules(true,true,typeof(SecurityIdentifier)).Count==1 &&
            acl.GetOwner(typeof(SecurityIdentifier))!.Equals(identity.User),"права файла ключа");
        File.WriteAllText(json,"{}");
        try { await target.Connect(account,default); throw new Exception("Конфликт файлов проигнорирован"); }
        catch (InvalidOperationException) { }
        File.Delete(jsonc);
        await target.Connect(account,default);
        Check(File.ReadAllText(json+".cyberkolkhoz.bak")=="{}","резервная копия");
        File.Delete(json);
        Console.WriteLine("OpenCode: JSON/JSONC, V1/V2, refresh, models, conflicts, key ACL, backup and rollback OK");

        foreach(string executable in clients)
        {
            string version=await RunCli(executable,home,"--version");
            bool modern=version.StartsWith("opencode v2.");
            Check(modern || version.StartsWith("1."),"неизвестная версия CLI");
            foreach(bool native in modern ? new[]{false,true} : new[]{false})
            {
                if (native) File.WriteAllText(jsonc,"// настройки OpenCode 2\n{\"providers\":{},}");
                else File.Delete(jsonc);
                var catalog=await target.Connect(account,default,true);
                string pinned=catalog.Single(m=>m.Id.StartsWith("model-0~contributor~")).Id;
                string listing=modern ? await RunCli(executable,home,"models","--standalone")
                    : await RunCli(executable,home,"models","cyberkolkhoz");
                Check(listing.Contains("cyberkolkhoz/model-0") && listing.Contains("cyberkolkhoz/model-1"),"список CLI");
                Check(listing.Contains("cyberkolkhoz/"+pinned),"нет модели с владельцем");
                foreach (string model in new[]{"model-0",pinned})
                {
                    var run=new List<string>{"run","-m","cyberkolkhoz/"+model,"Read fixture.txt using read."};
                    if (modern) run.Insert(1,"--standalone");
                    string response=await RunCli(executable,home,run.ToArray());
                    Check(response.Contains("TOOL_ROUNDTRIP_OK"),"нет ответа после вызова инструмента");
                }
                Console.WriteLine($"OpenCode {version} ({(native ? "providers" : "provider")}) -> pool + owner -> gateway -> worker -> SSE + read + final OK");
            }
        }
    }

    private static async Task<string> RunCli(string executable,string home,params string[] args)
    {
        string project=Directory.CreateDirectory(Path.Combine(home,"project")).FullName;
        File.WriteAllText(Path.Combine(project,"fixture.txt"),"LOCAL_FIXTURE_82931");
        var start=new ProcessStartInfo(executable) {
            WorkingDirectory=project,UseShellExecute=false,CreateNoWindow=true,
            RedirectStandardInput=true,RedirectStandardError=true,RedirectStandardOutput=true
        };
        foreach(string arg in args) start.ArgumentList.Add(arg);
        var env=start.Environment;
        foreach(string name in env.Keys.Where(n=>n.StartsWith("OPENCODE_")).ToArray()) env.Remove(name);
        env["USERPROFILE"]=env["HOME"]=env["OPENCODE_TEST_HOME"]=home;
        env["LOCALAPPDATA"]=env["APPDATA"]=Directory.CreateDirectory(Path.Combine(home,"local")).FullName;
        env["XDG_CONFIG_HOME"]=Path.Combine(home,".config");
        env["XDG_DATA_HOME"]=Path.Combine(home,".local","share");
        env["XDG_STATE_HOME"]=Path.Combine(home,".local","state");
        env["XDG_CACHE_HOME"]=Path.Combine(home,".cache");
        env["OPENCODE_DISABLE_AUTOUPDATE"]=env["OPENCODE_DISABLE_DEFAULT_PLUGINS"]="true";
        env["OPENCODE_DISABLE_MODELS_FETCH"]=env["OPENCODE_DISABLE_CLAUDE_CODE"]="true";
        using var cli=Process.Start(start)!;
        cli.StandardInput.Close();
        var output=cli.StandardOutput.ReadToEndAsync();
        var error=cli.StandardError.ReadToEndAsync();
        using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(45));
        try { await cli.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException) { cli.Kill(entireProcessTree:true); throw; }
        await error;
        Check(cli.ExitCode==0,"CLI завершился с кодом "+cli.ExitCode+" при "+args[0]);
        return (await output).Trim();
    }
}
