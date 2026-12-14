using System;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace ShoggothConnector;

// Edit only the provider entry. Re-serializing the whole JSONC file would lose user comments.
internal sealed class OpenCodeConfig(string configDirectory,string privateDirectory,string baseUrl)
{
    internal static OpenCodeConfig ForUser()
    {
        string? configHome=Environment.GetEnvironmentVariable("XDG_CONFIG_HOME");
        if (string.IsNullOrWhiteSpace(configHome))
            configHome=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".config");
        if (!Path.IsPathFullyQualified(configHome) || configHome.StartsWith(@"\\"))
            throw new InvalidOperationException("Для OpenCode нужна локальная папка настроек с полным путём.");
        return new OpenCodeConfig(Path.Combine(configHome,"opencode"),Vault.Root,Worker.HarnessUrl);
    }

    private const string Provider="cyberkolkhoz";
    private static readonly JsonReaderOptions Jsonc=new() { AllowTrailingCommas=true,CommentHandling=JsonCommentHandling.Skip };
    // OpenCode expands {file:...} before decoding JSON escapes. Keep Unicode paths literal.
    private static readonly JsonSerializerOptions Indented=new() {
        WriteIndented=true,Encoder=JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    internal async Task<PoolModel[]> Connect(Account account,CancellationToken ct,bool includeOwners=false)
    {
        if (!account.SignedIn) throw new InvalidOperationException("Сначала войдите в аккаунт шлюза.");
        var overview=await account.Overview(ct,includeOwners);
        overview.Validate();
        var models=Catalog(overview,includeOwners);
        string keyPath=Path.Combine(privateDirectory,"opencode-"+account.Name+".key");
        string path=ConfigPath();
        byte[]? original=ReadConfig(path);
        byte[] updated=Configure(original,models,keyPath);
        if (updated.Length>4*1024*1024)
            throw new InvalidOperationException("Список не помещается в настройки OpenCode. Оставьте только общий пул.");
        ct.ThrowIfCancellationRequested();
        string key=await account.GetHarnessKey();
        ct.ThrowIfCancellationRequested();
        Save(path,original,updated,keyPath,key);
        return models;
    }

    internal static PoolModel[] Catalog(GatewayOverview overview,bool includeOwners=false)
    {
        // A request may land on any server advertising the same model.
        var models=overview.Servers.SelectMany(s=>s.Models)
            .GroupBy(m=>m.Id,StringComparer.Ordinal)
            .Select(g=>new PoolModel(g.Key,g.Min(m=>m.Context)))
            .OrderBy(m=>m.Id,StringComparer.Ordinal).ToArray();
        if (models.Length==0)
            throw new InvalidOperationException("На шлюзе пока нет моделей. Настройки OpenCode сохранены без изменений. Повторите позже.");
        if (models.Any(m=>!Regex.IsMatch(m.Id,@"\A[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}\z") ||
            m.Id is "constructor" or "prototype" || m.Context is <512 or >4194304))
            throw new InvalidDataException("Шлюз прислал некорректное имя модели или размер контекста.");
        if (!includeOwners) return models;
        if (!overview.OpenCodeOwners)
            throw new InvalidOperationException("Шлюз ещё не поддерживает выбор владельца. Снимите флажок для общего пула.");

        // One entry per owner and model, even if several of their servers offer it.
        var routes=overview.Servers.Where(s=>s.Owner!=null).ToArray();
        foreach (var server in routes)
        {
            if (server.OpenCodeRoute is not string route ||
                !Regex.IsMatch(route,@"\A[a-z0-9][a-z0-9_-]{2,31}~[a-f0-9]{16}\z") ||
                !route.StartsWith(server.Owner+"~",StringComparison.Ordinal))
                throw new InvalidDataException("Шлюз не подтвердил владельца модели. Обновите список.");
        }
        var pinned=routes.SelectMany(s=>s.Models.Select(m=>new PoolModel(m.Id+"~"+s.OpenCodeRoute,m.Context)))
            .GroupBy(m=>m.Id,StringComparer.Ordinal)
            .Select(g=>new PoolModel(g.Key,g.Min(m=>m.Context)))
            .OrderBy(m=>m.Id,StringComparer.Ordinal);
        return [..models,..pinned];
    }

    internal static string ModelName(string id,bool withOwners)
    {
        if (!withOwners) return id;
        var parts=id.Split('~');
        return parts.Length==3 ? "@"+parts[1]+" · "+parts[0] : id+" · общий пул";
    }

    private string ConfigPath()
    {
        string json=Path.Combine(configDirectory,"opencode.json");
        string jsonc=json+"c";
        if (File.Exists(json) && File.Exists(jsonc))
            throw new InvalidOperationException("Найдены и opencode.json, и opencode.jsonc. Объедините настройки в одном файле, чтобы избежать конфликта.");
        return File.Exists(json) ? json : jsonc;
    }

    private static byte[]? ReadConfig(string path)
    {
        var file=new FileInfo(path);
        if (file.LinkTarget!=null) throw new IOException("Настройки OpenCode являются ссылкой. Автоматическая замена отменена.");
        if (!file.Exists) return null;
        if (file.Length>4*1024*1024) throw new IOException("Файл настроек OpenCode больше 4 МБ.");
        return File.ReadAllBytes(path);
    }

    internal byte[] Configure(byte[]? original,PoolModel[] models,string keyPath)
    {
        if (keyPath.IndexOfAny(['{','}'])>=0) throw new IOException("Путь к ключу OpenCode не должен содержать фигурные скобки.");
        string reference="{file:"+keyPath.Replace('\\','/')+"}";
        byte[] source=original ?? "{}"u8.ToArray();
        var json=source.AsSpan();
        if (json.StartsWith(Encoding.UTF8.Preamble)) json=json[Encoding.UTF8.Preamble.Length..];
        try
        {
            var reader=new Utf8JsonReader(json,Jsonc);
            using var doc=JsonDocument.ParseValue(ref reader);
            if (reader.Read()) throw new JsonException();
            var root=doc.RootElement;
            if (root.ValueKind!=JsonValueKind.Object) throw new JsonException();
            bool modern=root.TryGetProperty("providers",out _);
            if (modern && root.TryGetProperty("provider",out _))
                throw new InvalidOperationException("В OpenCode смешаны provider и providers. Оставьте один формат.");
            if ((root.TryGetProperty("disabled_providers",out var blocked) && Listed(blocked)) ||
                (root.TryGetProperty("enabled_providers",out var allowed) && !Listed(allowed)))
                throw new InvalidOperationException("Настройки OpenCode запрещают провайдера cyberkolkhoz. Разрешите его и повторите.");
            // OpenCode 2 also supports the V1 entry. A fresh profile can be shared by both CLIs.
            string section=modern ? "providers" : "provider";
            var auth=new {baseURL=baseUrl,apiKey=reference};
            bool withOwners=models.Any(m=>m.Id.Contains('~'));
            var catalog=models.ToDictionary(m=>m.Id,m=>{
                // The gateway advertises context size only. Reserve most of it for input and tools.
                var limit=new {context=m.Context,output=Math.Min(8192,m.Context/4)};
                string label=ModelName(m.Id,withOwners);
                return modern ? (object)new {modelID=m.Id,name=label,limit} : new {name=label,limit};
            });
            const string name="Киберколхоз";
            object provider=modern
                ? new {name,package="@opencode/ai/providers/openai-compatible",settings=auth,models=catalog}
                : new {name,npm="@ai-sdk/openai-compatible",options=auth,models=catalog};
            string value=JsonSerializer.Serialize(provider,Indented);
            var sectionSlot=Locate(json,section);
            if (!sectionSlot.Found)
                return Insert(source,json,sectionSlot,section,"{\n  \""+Provider+"\": "+Indent(value,2)+"\n}",2);

            var providers=json[sectionSlot.Start..sectionSlot.End];
            var slot=Locate(providers,Provider);
            if (!slot.Found) return Insert(source,providers,slot,Provider,value,4);
            var prior=root.GetProperty(section).GetProperty(Provider);
            string options=modern ? "settings" : "options";
            if (prior.ValueKind!=JsonValueKind.Object ||
                !prior.TryGetProperty(modern ? "package" : "npm",out var adapter) ||
                adapter.ToString()!=(modern ? "@opencode/ai/providers/openai-compatible" : "@ai-sdk/openai-compatible") ||
                !prior.TryGetProperty(options,out var settings) ||
                settings.ValueKind!=JsonValueKind.Object || !settings.TryGetProperty("apiKey",out var key) ||
                key.ToString()!=reference || !settings.TryGetProperty("baseURL",out var url) || url.ToString()!=baseUrl)
                throw new InvalidOperationException("В OpenCode уже есть другой провайдер или аккаунт cyberkolkhoz. Его настройки оставлены без изменений.");
            // Preserve any additional user settings on the provider when refreshing its models.
            var existing=providers[slot.Start..slot.End];
            var modelSlot=Locate(existing,"models");
            if (!modelSlot.Found) throw new JsonException();
            return Replace(source,existing,modelSlot,Indent(JsonSerializer.Serialize(catalog,Indented),6));
        }
        catch (JsonException)
        {
            throw new InvalidDataException("Проверьте синтаксис и повторяющиеся поля в настройках OpenCode. Файл не изменён.");
        }
    }

    private static bool Listed(JsonElement ids)
    {
        if (ids.ValueKind!=JsonValueKind.Array) throw new JsonException();
        return ids.EnumerateArray().Any(id=>id.ValueKind==JsonValueKind.String && id.ValueEquals(Provider));
    }

    private readonly record struct Slot(int Start,int End,bool Found,bool HasMembers);

    private static Slot Locate(ReadOnlySpan<byte> json,string name)
    {
        var reader=new Utf8JsonReader(json,Jsonc);
        if (!reader.Read() || reader.TokenType!=JsonTokenType.StartObject) throw new JsonException();
        int insertion=(int)reader.BytesConsumed;
        var slot=new Slot(insertion,insertion,false,false);
        while (reader.Read() && reader.TokenType==JsonTokenType.PropertyName)
        {
            bool match=reader.ValueTextEquals(name);
            if (!reader.Read()) throw new JsonException();
            int start=(int)reader.TokenStartIndex;
            reader.Skip();
            if (match && slot.Found) throw new JsonException();
            if (match) slot=new Slot(start,(int)reader.BytesConsumed,true,true);
            else slot=slot with {HasMembers=true};
        }
        return slot;
    }

    private static string Indent(string value,int spaces) =>
        value.Replace("\r\n","\n").Replace("\n","\n"+new string(' ',spaces));

    private static byte[] Insert(byte[] source,ReadOnlySpan<byte> obj,Slot slot,string name,string value,int spaces)
    {
        string entry="\n"+new string(' ',spaces)+"\""+name+"\": "+Indent(value,spaces);
        return Replace(source,obj,slot,entry+(slot.HasMembers ? "," : "\n"+new string(' ',spaces-2)));
    }

    private static byte[] Replace(byte[] source,ReadOnlySpan<byte> obj,Slot slot,string value)
    {
        source.AsSpan().Overlaps(obj,out int offset);
        return [..source.AsSpan(0,offset+slot.Start),..Encoding.UTF8.GetBytes(value),..source.AsSpan(offset+slot.End)];
    }

    private void Save(string path,byte[]? original,byte[] updated,string keyPath,string key)
    {
        Directory.CreateDirectory(configDirectory);
        Directory.CreateDirectory(privateDirectory);
        string staged=path+"."+Guid.NewGuid().ToString("N")+".tmp";
        string secret=keyPath+"."+Guid.NewGuid().ToString("N")+".tmp";
        try
        {
            using var identity=WindowsIdentity.GetCurrent();
            var acl=new FileSecurity();
            acl.SetAccessRuleProtection(true,false);
            acl.AddAccessRule(new FileSystemAccessRule(identity.User!,FileSystemRights.FullControl,AccessControlType.Allow));
            using (var stream=new FileInfo(secret).Create(FileMode.CreateNew,FileSystemRights.Write,FileShare.None,4096,FileOptions.None,acl))
                stream.Write(Encoding.UTF8.GetBytes(key));
            bool changed=!updated.AsSpan().SequenceEqual(original);
            if (changed) File.WriteAllBytes(staged,updated);
            byte[]? current=ReadConfig(path);
            if (ConfigPath()!=path || (current==null)!=(original==null) || !current.AsSpan().SequenceEqual(original))
                throw new IOException("Настройки OpenCode изменились во время подключения. Повторите попытку.");
            if (changed)
            {
                if (original==null) File.Move(staged,path);
                else File.Replace(staged,path,path+".cyberkolkhoz.bak");
            }
            try { File.Move(secret,keyPath,true); }
            catch
            {
                if (changed && ReadConfig(path).AsSpan().SequenceEqual(updated))
                {
                    if (original==null) File.Delete(path);
                    else File.Replace(path+".cyberkolkhoz.bak",path,null);
                }
                throw;
            }
        }
        finally { File.Delete(staged); File.Delete(secret); }
    }
}
