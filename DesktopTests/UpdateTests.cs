using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;
using ShoggothConnector;

internal static class UpdateTests
{
    public static async Task Run(string directory)
    {
        var old=JsonSerializer.Deserialize<Settings>("""{"autoUpdate":false}""",JsonSerializerOptions.Web)!;
        if (old.ChecksEnabled || !new Settings().ChecksEnabled)
            throw new Exception("Изменился выбор фоновой проверки при обновлении");
        var settings=old with { CheckForUpdates=true };
        using (var worker=new Worker(storage:directory)) worker.Configure(settings,"",false);
        using (var restored=new Worker(storage:directory))
            if (!restored.Options.ChecksEnabled || restored.Options.AutoUpdate)
                throw new Exception("Проверка без загрузки не сохранилась");

        var folder=Path.Combine(directory,"updates");
        var notices=new UpdateNotice(folder);
        int shown=0;
        notices.ShowOnce("1.2.3",()=>shown++);
        notices.ShowOnce("1.2.3",()=>shown++);
        var restarted=new UpdateNotice(folder);
        restarted.ShowOnce("1.2.3",()=>shown++);
        restarted.ShowOnce("1.2.4",()=>shown++);
        if (shown!=2 || File.Exists(Path.Combine(folder,"latest.json")))
            throw new Exception("История уведомлений повторила показ или затронула установку");

        using var http=new HttpClient(new InvalidManifest()) {BaseAddress=new Uri(Worker.Gateway)};
        try
        {
            await Updates.CheckAsync(http,CancellationToken.None);
            throw new Exception("Неподписанная версия доступна для уведомления");
        }
        catch (InvalidDataException) { }
    }

    private sealed class InvalidManifest : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken token)
        {
            if (request.RequestUri!.AbsoluteUri!=Worker.Gateway+"releases/windows-x64")
                throw new Exception("Проверка версии обратилась к архиву");
            var manifest=new Updates.Release("99.0.0",1024,new string('0',64),Convert.ToBase64String(new byte[384]));
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) {Content=JsonContent.Create(manifest)});
        }
    }
}
