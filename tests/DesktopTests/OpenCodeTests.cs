using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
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
        var rich=new ModelCapabilities(Vision:true,Tools:true,Reasoning:true,MaxOutputTokens:1024,ReasoningEfforts:["medium","high"]);
        var plain=new ModelCapabilities(Vision:false,Tools:true);
        var mixedPool=overview with { Servers=[
            overview.Servers[0] with { Models=[new("same",8192,Capabilities:rich)] },
            overview.Servers[1] with { Models=[new("same",8192,Capabilities:plain)] }
        ]};
        var common=OpenCodeConfig.Catalog(mixedPool).Single().Capabilities!;
        Check(common.Vision==false && common.Tools==true && common.Reasoning==null &&
            common.ReasoningEfforts==null && common.MaxOutputTokens==1024,"возможности общего пула");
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
        Check(expanded.Length==2 && expanded[0].Context==16384 && expanded[1].Context==8192 &&
            expanded.All(m=>m.Id.Contains('~')),"только владельцы, один вариант на ник и модель");
        MustReject(()=>OpenCodeConfig.Catalog(overview with {OpenCodeOwners=true},true));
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
            // Simulate a 1.10.0 profile containing both forms and a local vision setting.
            var mixed=target.Configure(saved,[..grouped,..expanded],keyPath);
            const string vision="\"modalities\":{\"input\":[\"text\",\"image\"],\"output\":[\"text\"]},";
            string mixedJson=Encoding.UTF8.GetString(mixed).Replace("\"name\": \"@alice",vision+"\"name\": \"@alice");
            var refreshed=target.Configure(Encoding.UTF8.GetBytes(mixedJson),expanded,keyPath);
            using var doc=JsonDocument.Parse(refreshed.AsMemory(Encoding.UTF8.Preamble.Length),
                new JsonDocumentOptions { CommentHandling=JsonCommentHandling.Skip,AllowTrailingCommas=true });
            var entries=doc.RootElement.GetProperty(section).GetProperty("cyberkolkhoz").GetProperty("models");
            Check(entries.EnumerateObject().Count()==2 && !entries.TryGetProperty(grouped[0].Id,out _),
                "при обновлении осталась модель без ника");
            Check(entries.GetProperty(expanded[0].Id).GetProperty("modalities").GetProperty("input")[1].GetString()=="image" &&
                !entries.GetProperty(expanded[1].Id).TryGetProperty("modalities",out _),"зрение относится только к своему маршруту");
            Check(target.Configure(refreshed,expanded,keyPath).SequenceEqual(refreshed),"повторное обновление списка владельцев");
            var visionModel=expanded[0] with {Capabilities=rich with {Confidence=new(Vision:"declared",Tools:"inferred")}};
            var active=target.Configure(refreshed,[visionModel],keyPath,refreshOnly:true);
            Check(active.SequenceEqual(target.Configure(active,[visionModel],keyPath,refreshOnly:true)),"повторная синхронизация");
            Check(target.Configure(original,[visionModel],keyPath,refreshOnly:true).SequenceEqual(original),"создан чужой провайдер");
            using var auto=JsonDocument.Parse(active.AsMemory(Encoding.UTF8.Preamble.Length),
                new JsonDocumentOptions { CommentHandling=JsonCommentHandling.Skip,AllowTrailingCommas=true });
            var after=auto.RootElement.GetProperty(section).GetProperty("cyberkolkhoz").GetProperty("models");
            var entry=after.GetProperty(visionModel.Id);
            var features=entry.GetProperty(modern ? "capabilities" : "modalities");
            Check((modern ? features.GetProperty("tools") : entry.GetProperty("tool_call")).GetBoolean() &&
                !features.TryGetProperty("confidence",out _) && !entry.TryGetProperty("confidence",out _),
                "OpenCode получает флаг инструментов без неизвестных полей");
            var verified=visionModel with {Capabilities=rich with {Confidence=new(Vision:"declared",Tools:"confirmed")}};
            Check(active.SequenceEqual(target.Configure(active,[verified],keyPath,refreshOnly:true)),
                "Смена уровня не должна перезаписывать конфигурацию OpenCode");
            Check(features.GetProperty("input")[1].GetString()=="image" &&
                entry.GetProperty("limit").GetProperty("output").GetInt32()==1024,"автоматическое зрение и лимит");
            Check(after.EnumerateObject().Count()==2 && after.TryGetProperty(expanded[1].Id,out _),"потерян офлайн-маршрут");
            var reduced=target.Configure(active,[visionModel with {Capabilities=plain}],keyPath,refreshOnly:true);
            Check(!Encoding.UTF8.GetString(reduced).Contains("\"image\""),"устаревшее зрение осталось в профиле");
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
        Check(models.Single(m=>m.Id=="model-0").Capabilities is {Vision:true,Tools:true,Reasoning:true},
            "не дошли сведения о модели");
        Check(!await target.RefreshCapabilities(account,false,default),"первое обновление изменило готовый каталог");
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
                foreach (bool owners in new[]{false,true})
                {
                    var catalog=await target.Connect(account,default,owners);
                    string model=owners ? catalog.Single(m=>m.Id.StartsWith("model-0~contributor~")).Id : "model-0";
                    string listing=modern ? await RunCli(executable,home,"models","--standalone")
                        : await RunCli(executable,home,"models","cyberkolkhoz");
                    var entries=listing.Split(['\r','\n'],StringSplitOptions.RemoveEmptyEntries|StringSplitOptions.TrimEntries)
                        .Where(line=>line.StartsWith("cyberkolkhoz/",StringComparison.Ordinal)).ToArray();
                    Check(entries.Contains("cyberkolkhoz/"+model) && entries.All(id=>id.Contains('~')==owners),
                        "CLI смешивает варианты с никами и общий пул");
                    var run=new List<string>{"run","-m","cyberkolkhoz/"+model,"Read fixture.txt using read."};
                    run.AddRange(["--file","fixture.png"]);
                    if (modern) run.Insert(1,"--standalone");
                    string response=await RunCli(executable,home,run.ToArray());
                    Check(response.Contains("TOOL_ROUNDTRIP_OK"),"нет ответа после вызова инструмента");
                }
                Console.WriteLine($"OpenCode {version} ({(native ? "providers" : "provider")}) -> pool then owners-only -> gateway -> worker -> SSE + read + final OK");
            }
        }
    }

    private static async Task<string> RunCli(string executable,string home,params string[] args)
    {
        string project=Directory.CreateDirectory(Path.Combine(home,"project")).FullName;
        File.WriteAllText(Path.Combine(project,"fixture.txt"),"LOCAL_FIXTURE_82931");
        File.WriteAllBytes(Path.Combine(project,"fixture.png"),Convert.FromBase64String(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="));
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
