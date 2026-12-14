using System;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace ShoggothConnector;

internal readonly record struct DownloadSample(long Received,long Size,double BytesPerSecond)
{
    internal double Percent => 100d*Received/Size;
}

// Only the download task writes the byte count. The UI samples it at its own rate, even during stalls.
internal sealed class UpdateDownload(long size)
{
    private long _received;
    private long _lastCount;
    private TimeSpan _lastTime;

    internal DownloadSample Measure(TimeSpan elapsed)
    {
        long count=Interlocked.Read(ref _received);
        double seconds=(elapsed-_lastTime).TotalSeconds;
        double speed=seconds>0 ? (count-_lastCount)/seconds : 0;
        _lastCount=count;
        _lastTime=elapsed;
        return new(count,size,speed);
    }

    internal async Task CopyAsync(Stream source,Stream target,CancellationToken ct)
    {
        var buffer=new byte[64*1024];
        long written=0;
        while (true)
        {
            int count=await source.ReadAsync(buffer,ct).ConfigureAwait(false);
            if (count==0) break;
            if (written+count>size) throw new InvalidDataException("Пакет больше подписанного размера.");
            await target.WriteAsync(buffer.AsMemory(0,count),ct).ConfigureAwait(false);
            written+=count;
            Interlocked.Exchange(ref _received,written);
        }
        if (written!=size) throw new InvalidDataException("Загрузка прервалась до конца архива.");
    }
}

internal static class Updates
{
    internal sealed record Release(string Version,long Size,string Sha256,string Signature);
    private static readonly string Folder=Path.Combine(Vault.Root,"updates");
    private static readonly string Latest=Path.Combine(Folder,"latest.json");
    private const string Endpoint="releases/windows-x64";
    internal static readonly TimeSpan CheckInterval=TimeSpan.FromMinutes(1);
    internal static readonly Version Current=typeof(Updates).Assembly.GetName().Version!;

    private static Version Authenticate(Release m)
    {
        if (m.Size is <1 or >268435456 || m.Sha256.Length!=64 ||
            !Version.TryParse(m.Version,out var version) || version.Build<0 || version.Revision>=0)
            throw new InvalidDataException("Некорректная версия обновления.");
        using var pem=new StreamReader(typeof(Updates).Assembly.GetManifestResourceStream("release-key")!);
        using var key=RSA.Create();
        key.ImportFromPem(pem.ReadToEnd());
        var message=Encoding.UTF8.GetBytes(FormattableString.Invariant($"Shoggoth-Connector-Windows-x64\n{m.Version}\n{m.Size}\n{m.Sha256}"));
        if(!key.VerifyData(message,Convert.FromBase64String(m.Signature),HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1))
            throw new InvalidDataException("Не удалось подтвердить подпись обновления.");
        return version;
    }

    private static FileStream OpenVerified(string file,Release release)
    {
        var stream=File.OpenRead(file);
        try
        {
            if(stream.Length!=release.Size || Convert.ToHexStringLower(SHA256.HashData(stream))!=release.Sha256)
                throw new InvalidDataException("Архив повреждён.");
            stream.Position=0;
            return stream;
        }
        catch { stream.Dispose(); throw; }
    }

    internal static void VerifyFile(string manifest,string zip)
    {
        var release=JsonSerializer.Deserialize<Release>(File.ReadAllText(manifest),JsonSerializerOptions.Web)!;
        Authenticate(release);
        using var stream=OpenVerified(zip,release);
    }

    internal static HttpClient Client(string key)
    {
        var http=new HttpClient(new HttpClientHandler{AllowAutoRedirect=false,UseCookies=false})
        {
            BaseAddress=new Uri(Worker.Gateway),Timeout=TimeSpan.FromSeconds(15),MaxResponseContentBufferSize=4096
        };
        http.DefaultRequestHeaders.Authorization=new AuthenticationHeaderValue("Bearer",key);
        return http;
    }

    // A check only reads the signed manifest, including when automatic downloads are off.
    internal static async Task<Release?> CheckAsync(HttpClient http,CancellationToken ct)
    {
        using var meta=await http.GetAsync(Endpoint,ct);
        meta.EnsureSuccessStatusCode();
        var m=await meta.Content.ReadFromJsonAsync<Release>(ct) ?? throw new InvalidDataException();
        return Authenticate(m)>Current ? m : null;
    }

    // Only the signed manifest selects a file, never a URL from the server.
    internal static async Task StageAsync(HttpClient http,Release m,UpdateDownload download,Action verifying,CancellationToken ct)
    {
        if (Authenticate(m)<=Current) throw new InvalidDataException("Версия уже установлена.");
        Directory.CreateDirectory(Folder);
        var path=Path.Combine(Folder,m.Sha256+".zip");
        if (File.Exists(path))
        {
            // Recover from a damaged cache rather than retrying the same corrupt file forever.
            try { await Task.Run(()=>{using var valid=OpenVerified(path,m);},ct); }
            catch (InvalidDataException) { File.Delete(path); }
        }
        if(!File.Exists(path))
        {
            using var response=await http.GetAsync(Endpoint+"/zip",HttpCompletionOption.ResponseHeadersRead,ct);
            response.EnsureSuccessStatusCode();
            if(response.Content.Headers.ContentLength!=m.Size) throw new InvalidDataException("Размер обновления изменился.");
            using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromMinutes(10));
            try
            {
                await using (var input=await response.Content.ReadAsStreamAsync(deadline.Token))
                await using (var temp=File.Create(path+".partial",65536,FileOptions.Asynchronous))
                    await download.CopyAsync(input,temp,deadline.Token);
                verifying();
                await Task.Run(()=>{using var valid=OpenVerified(path+".partial",m);},ct);
                ct.ThrowIfCancellationRequested();
                File.Move(path+".partial",path);
            }
            finally { File.Delete(path+".partial"); }
        }
        else verifying();
        await Task.Run(()=>{using var valid=OpenVerified(path,m);},ct);
        ct.ThrowIfCancellationRequested();
        File.WriteAllText(Latest+".new",JsonSerializer.Serialize(m,JsonSerializerOptions.Web));
        File.Move(Latest+".new",Latest,true);
    }

    // A verified update is used both on ordinary startup and on the restart requested by the UI.
    internal static bool CanRestartAutomatically(Settings options,bool editing,bool temporarySession,bool active) =>
        options.ChecksEnabled && options.AutoUpdate && !editing && !temporarySession && !active;

    internal static string? NextExecutable()
    {
        if(!File.Exists(Latest)) return null;
        var m=JsonSerializer.Deserialize<Release>(File.ReadAllText(Latest),JsonSerializerOptions.Web)!;
        if(Authenticate(m)<=Current) return null;
        using var archive=OpenVerified(Path.Combine(Folder,m.Sha256+".zip"),m);
        var target=Path.Combine(Folder,m.Sha256);
        Directory.CreateDirectory(target);
        ZipFile.ExtractToDirectory(archive,target,true);
        var exe=Path.Combine(target,"ShoggothConnector.exe");
        if(!File.Exists(exe)) throw new InvalidDataException("В обновлении нет приложения.");
        return exe;
    }
}

// Keep notification history separate from latest.json, which authorizes installation on restart.
internal sealed class UpdateNotice(string directory)
{
    private readonly string _file=Path.Combine(directory,"notified-version.txt");
    private string? _shown;

    internal void ShowOnce(string version,Action show)
    {
        if (_shown==version) return;
        if (File.Exists(_file) && File.ReadAllText(_file)==version)
        {
            _shown=version;
            return;
        }
        show();
        _shown=version;
        Directory.CreateDirectory(directory);
        File.WriteAllText(_file,version);
    }
}
