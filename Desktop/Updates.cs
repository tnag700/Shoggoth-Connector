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

internal static class Updates
{
    internal sealed record Release(string Version,long Size,string Sha256,string Signature);
    private static readonly string Folder=Path.Combine(Vault.Root,"updates");
    private static readonly string Latest=Path.Combine(Folder,"latest.json");
    private const string Endpoint="releases/windows-x64";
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
    internal static async Task StageAsync(HttpClient http,Release m,CancellationToken ct)
    {
        if (Authenticate(m)<=Current) throw new InvalidDataException("Версия уже установлена.");
        Directory.CreateDirectory(Folder);
        var path=Path.Combine(Folder,m.Sha256+".zip");
        if(!File.Exists(path))
        {
            using var response=await http.GetAsync(Endpoint+"/zip",HttpCompletionOption.ResponseHeadersRead,ct);
            response.EnsureSuccessStatusCode();
            if(response.Content.Headers.ContentLength!=m.Size) throw new InvalidDataException("Размер обновления изменился.");
            using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromMinutes(10));
            try
            {
                await using(var temp=File.Create(path+".partial"))
                    await response.Content.CopyToAsync(temp,deadline.Token);
                await Task.Run(()=>{using var valid=OpenVerified(path+".partial",m);},ct);
                File.Move(path+".partial",path);
            }
            finally { File.Delete(path+".partial"); }
        }
        await Task.Run(()=>{using var valid=OpenVerified(path,m);},ct);
        ct.ThrowIfCancellationRequested();
        File.WriteAllText(Latest+".new",JsonSerializer.Serialize(m,JsonSerializerOptions.Web));
        File.Move(Latest+".new",Latest,true);
    }

    // Never interrupt an active generation. Hand over on the next launch.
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
