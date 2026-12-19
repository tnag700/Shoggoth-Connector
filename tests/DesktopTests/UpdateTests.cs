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
        await CheckTransfer();
        UpdateCacheTests.Run(directory);
        var old=JsonSerializer.Deserialize<Settings>("""{"autoUpdate":false}""",JsonSerializerOptions.Web)!;
        if (old.ChecksEnabled || !new Settings().ChecksEnabled)
            throw new Exception("Изменился выбор фоновой проверки при обновлении");
        var defaults=new Settings();
        var legacy=JsonSerializer.Deserialize<Settings>("""{"autoUpdate":true}""",JsonSerializerOptions.Web)!;
        if (Updates.CheckInterval!=TimeSpan.FromMinutes(1) ||
            defaults.UpdateNotifications || legacy.ShouldNotifyUpdates ||
            !Updates.CanRestartAutomatically(legacy,false,false,false))
            throw new Exception("Ожидалось тихое автообновление раз в минуту для новых и старых настроек");
        var settings=old with { CheckForUpdates=true, UpdateNotifications=true };
        if (!settings.ShouldNotifyUpdates || (settings with { CheckForUpdates=false }).ShouldNotifyUpdates)
            throw new Exception("Уведомления должны учитывать оба флажка и работать без автоматической установки");
        if (!Updates.CanRestartAutomatically(new Settings(),false,false,false) ||
            Updates.CanRestartAutomatically(settings,false,false,false) ||
            Updates.CanRestartAutomatically(new Settings(CheckForUpdates:false),false,false,false) ||
            Updates.CanRestartAutomatically(new Settings(),true,false,false) ||
            Updates.CanRestartAutomatically(new Settings(),false,true,false) ||
            Updates.CanRestartAutomatically(new Settings(),false,false,true))
            throw new Exception("Автоперезапуск не учёл выбор участника, черновик, временный вход или активное окно");
        using (var worker=new Worker(storage:directory)) worker.Configure(settings,"",false);
        using (var restored=new Worker(storage:directory))
            if (!restored.Options.ShouldNotifyUpdates || restored.Options.AutoUpdate)
                throw new Exception("Проверка без загрузки не сохранилась");

        using (var worker=new Worker(storage:directory)) worker.Configure(defaults,"",false);
        using (var restored=new Worker(storage:directory))
            if (restored.Options.UpdateNotifications || !Updates.CanRestartAutomatically(restored.Options,false,false,false))
                throw new Exception("Не сохранился тихий режим");

        if (OperatingSystem.IsWindows())
        {
            // A simultaneous reader can temporarily deny replacement of the Windows profile.
            using var worker=new Worker(storage:directory);
            using var reader=File.Open(Path.Combine(directory,"ui.json"),FileMode.Open,FileAccess.Read,FileShare.Read);
            var release=new Thread(()=>{Thread.Sleep(25); reader.Dispose();});
            release.Start();
            try { worker.Configure(defaults with {Description="locked"},"",false); }
            finally { release.Join(); }
            using var reopened=new Worker(storage:directory);
            if (reopened.Options.Description!="locked") throw new Exception("После снятия блокировки настройки не сохранены");
            worker.Configure(defaults,"",false);
        }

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

    private static async Task CheckTransfer()
    {
        byte[] content=new byte[192*1024];
        Random.Shared.NextBytes(content);
        var download=new UpdateDownload(content.Length);
        using var output=new MemoryStream();
        await download.CopyAsync(new MemoryStream(content),output,CancellationToken.None);
        var sample=download.Measure(TimeSpan.FromSeconds(2));
        if (!output.ToArray().SequenceEqual(content) || sample.Received!=content.Length ||
            sample.Percent!=100 || sample.BytesPerSecond!=96*1024)
            throw new Exception("Прогресс или скорость скачивания неверны");
        if (download.Measure(TimeSpan.FromSeconds(3)).BytesPerSecond!=0)
            throw new Exception("При остановке передачи скорость не обнулилась");
        foreach (int length in new[]{content.Length-1,content.Length+1})
        {
            try
            {
                await new UpdateDownload(length).CopyAsync(new MemoryStream(content),Stream.Null,CancellationToken.None);
                throw new Exception("Полученный размер отличается от подписанного");
            }
            catch (InvalidDataException) { }
        }
        var cancelled=new UpdateDownload(content.Length);
        try
        {
            await cancelled.CopyAsync(new MemoryStream(content),Stream.Null,new CancellationToken(true));
            throw new Exception("Отмена загрузки не сработала");
        }
        catch (OperationCanceledException) { }
        if (cancelled.Measure(TimeSpan.Zero).Received!=0) throw new Exception("Скачивание после отмены");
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
