using System.IO;
using System.Text.Json;
using ShoggothConnector;

internal static class DesktopWatchTests
{
    // Test executable substitutes only the tray window. Both the watcher and
    // the workers are real child processes with live, redirected Windows pipes.
    internal static async Task<bool> RunFixture(string[] args)
    {
        if (args is ["--test-watch-policy"])
        {
            if (DesktopWatch.NextAttempt(2, TimeSpan.FromSeconds(10))!=3 ||
                DesktopWatch.NextAttempt(3, TimeSpan.FromSeconds(10))!=null ||
                DesktopWatch.NextAttempt(3, TimeSpan.FromMinutes(2))!=1)
                throw new Exception("Recovery budget did not reset or stop as expected");
            return true;
        }

        string? fixture=Environment.GetEnvironmentVariable("SHOGGOTH_TEST_DESKTOP");
        if (fixture==null) return false;
        if (args.Contains("--restart"))
        {
            File.AppendAllText(Path.Combine(fixture,"restored.jsonl"),JsonSerializer.Serialize(args)+"\n");
            return true;
        }
        if (args is not ["--test-owner",var address] || !new Uri(address).IsLoopback)
            throw new InvalidOperationException("Expected a loopback engine");

        string storage=Path.Combine(fixture,"ShoggothGateway","private");
        using var watch=new DesktopWatch(0,Console.Error.WriteLine);
        using var first=new Worker(storage:storage);
        using var second=new Worker(new string('a',32),storage);
        foreach (var worker in new[] { first, second })
        {
            var profile=worker.Profile;
            var dir=profile=="" ? storage : Path.Combine(storage,"servers",profile);
            Vault.Store("device",new string(profile=="" ? 'x' : 'y',43),dir);
            worker.Configure(new Settings(Server:address,Models:["fixture"]), "", false);
            worker.ConnectionChanged+=watch.Track;
            worker.Start(new ServerInfo("Basalt",["fixture"],8192,address,0));
        }

        Console.WriteLine("ready");
        switch(await Console.In.ReadLineAsync())
        {
            case "stop-second":
                await second.Stop();
                Console.WriteLine("stopped");
                await Console.In.ReadLineAsync();
                break;
            case "update":
                await Task.WhenAll(first.DrainForUpdate(),second.DrainForUpdate());
                break;
            case "quit":
                await Task.WhenAll(first.Stop(),second.Stop());
                break;
        }
        return true;
    }
}
