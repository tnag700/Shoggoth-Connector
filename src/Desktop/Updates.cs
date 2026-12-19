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

    internal void AddReceived(int count) => Interlocked.Add(ref _received,count);

    internal async Task CopyAsync(Stream source,Stream target,CancellationToken ct,long? rangeSize=null)
    {
        var buffer=new byte[64*1024];
        long written=0,expected=rangeSize ?? size;
        while (true)
        {
            int count=await source.ReadAsync(buffer,ct).ConfigureAwait(false);
            if (count==0) break;
            if (written+count>expected) throw new InvalidDataException("Пакет больше подписанного размера.");
            await target.WriteAsync(buffer.AsMemory(0,count),ct).ConfigureAwait(false);
            written+=count;
            AddReceived(count);
        }
        if (written!=expected) throw new InvalidDataException("Загрузка прервалась до конца архива.");
    }
}

internal static class Updates
{
    internal sealed record Release(string Version,long Size,string Sha256,string Signature);
    private static readonly string Folder=Path.Combine(Vault.Root,"updates");
    private static readonly string Latest=Path.Combine(Folder,"latest.json");
    private const string Endpoint="releases/windows-x64";
    internal const string ArchiveEndpoint=Endpoint+"/zip";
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

    private static string? CachedArchive()
    {
        if (!File.Exists(Latest)) return null;
        var cached=JsonSerializer.Deserialize<Release>(File.ReadAllText(Latest),JsonSerializerOptions.Web);
        if (cached?.Sha256 is not {Length:64} hash || !System.Text.RegularExpressions.Regex.IsMatch(hash,"^[0-9a-f]{64}$"))
            return null;
        return Path.Combine(Folder,hash+".zip");
    }

    private static async Task FetchAsync(HttpClient http,Release release,string temp,string? previous,
        Action<UpdateDownload,bool> progress,CancellationToken ct)
    {
        await using var output=File.Create(temp,65536,FileOptions.Asynchronous);
        if (previous!=null)
        {
            await using var source=File.OpenRead(previous);
            await UpdateDelta.AssembleAsync(http,source,output,release.Size,d=>progress(d,true),ct);
            return;
        }

        using var response=await http.GetAsync(ArchiveEndpoint,HttpCompletionOption.ResponseHeadersRead,ct);
        response.EnsureSuccessStatusCode();
        if(response.Content.Headers.ContentLength!=release.Size) throw new InvalidDataException("Размер обновления изменился.");
        var download=new UpdateDownload(release.Size);
        progress(download,false);
        await using var input=await response.Content.ReadAsStreamAsync(ct);
        await download.CopyAsync(input,output,ct);
    }

    // Only use a local ZIP as a source of bytes. A corrupt cache, unsupported
    // ranges or a changed release must fall back to the original full download.
    internal static async Task DownloadVerifiedAsync(HttpClient http,Release release,string temp,
        Func<string?> previous,Action<UpdateDownload,bool> progress,CancellationToken ct)
    {
        try
        {
            var source=previous();
            if (source!=null && File.Exists(source))
            {
                using var limit=CancellationTokenSource.CreateLinkedTokenSource(ct);
                limit.CancelAfter(TimeSpan.FromMinutes(2));
                await FetchAsync(http,release,temp,source,progress,limit.Token);
                await Task.Run(()=>{using var valid=OpenVerified(temp,release);},ct);
                return;
            }
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException or HttpRequestException or
            JsonException or UnauthorizedAccessException or OperationCanceledException)
        {
            ct.ThrowIfCancellationRequested();
        }
        using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromMinutes(10));
        await FetchAsync(http,release,temp,null,progress,deadline.Token);
        await Task.Run(()=>{using var valid=OpenVerified(temp,release);},ct);
    }

    internal static async Task StageAsync(HttpClient http,Release m,Action<UpdateDownload,bool> progress,
        Action verifying,CancellationToken ct)
    {
        if (Authenticate(m)<=Current) throw new InvalidDataException("Версия уже установлена.");
        Directory.CreateDirectory(Folder);
        var path=Path.Combine(Folder,m.Sha256+".zip");
        if (File.Exists(path))
        {
            try { await Task.Run(()=>{using var valid=OpenVerified(path,m);},ct); }
            catch (InvalidDataException) { File.Delete(path); }
        }
        if(!File.Exists(path))
        {
            try
            {
                await DownloadVerifiedAsync(http,m,path+".partial",CachedArchive,progress,ct);
                ct.ThrowIfCancellationRequested();
                File.Move(path+".partial",path);
            }
            finally { File.Delete(path+".partial"); }
        }
        verifying();
        await Task.Run(()=>{using var valid=OpenVerified(path,m);},ct);
        ct.ThrowIfCancellationRequested();
        File.WriteAllText(Latest+".new",JsonSerializer.Serialize(m,JsonSerializerOptions.Web));
        File.Move(Latest+".new",Latest,true);
    }

    // Only the running, signed release can retire old packages. A pending update,
    // a portable launch or a failed handover must leave the previous installation intact.
    internal static bool CleanAfterStartup()
    {
        if (!File.Exists(Latest) || Environment.ProcessPath is not string running) return true;
        try
        {
            using var manifest=File.OpenRead(Latest);
            var release=JsonSerializer.Deserialize<Release>(manifest,JsonSerializerOptions.Web);
            if (release is not {Sha256:not null,Signature:not null} || Authenticate(release).ToString()!=Current.ToString(3)) return false;
            using var verified=OpenVerified(Path.Combine(Folder,release.Sha256+".zip"),release);
            UpdateCache.Prune(new DirectoryInfo(Folder),release.Sha256,running);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException
            or CryptographicException or JsonException or FormatException or ArgumentException or System.Security.SecurityException)
        {
            return false;
        }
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
