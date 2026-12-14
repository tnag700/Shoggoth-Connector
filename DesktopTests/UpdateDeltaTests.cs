using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Json;
using ShoggothConnector;

internal static class UpdateDeltaTests
{
    private static byte[] Package(params byte[][] files)
    {
        using var buffer=new MemoryStream();
        using (var zip=new ZipArchive(buffer,ZipArchiveMode.Create,true))
        {
            var entries=new List<object>();
            for (int i=0;i<files.Length;i++)
            {
                int start=(int)buffer.Position;
                var entry=zip.CreateEntry("file"+i,CompressionLevel.NoCompression);
                entry.LastWriteTime=new DateTimeOffset(2000,1,1,0,0,0,TimeSpan.Zero);
                using (var output=entry.Open()) output.Write(files[i]);
                int size=(int)buffer.Position-start;
                var hash=SHA256.HashData(buffer.GetBuffer().AsSpan(start,size));
                entries.Add(new {size,hash=Convert.ToBase64String(hash)});
            }
            zip.Comment="SG1"+JsonSerializer.Serialize(entries);
        }
        return buffer.ToArray();
    }

    private sealed class Ranges(byte[] bytes,string mode) : HttpMessageHandler
    {
        public long Received;
        public int Full;
        public int Partial;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            var range=request.Headers.Range?.Ranges.Single();
            if (range==null || mode=="unsupported")
            {
                if (range==null) Full++;
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK){Content=new ByteArrayContent(bytes)});
            }
            Partial++;
            int start=(int)range.From!.Value,end=(int)range.To!.Value;
            var part=bytes[start..(end+1)];
            if (mode=="corrupt" && Partial==2) part[0]^=1;
            Received+=part.Length;
            var content=new ByteArrayContent(part);
            content.Headers.ContentRange=new ContentRangeHeaderValue(start,end,bytes.Length+(mode=="wrong-size"?1:0));
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.PartialContent){Content=content});
        }
    }

    private static async Task<long> Check(string previous,byte[] next,string mode,bool expectFull)
    {
        var ranges=new Ranges(next,mode);
        using var http=new HttpClient(ranges){BaseAddress=new Uri(Worker.Gateway)};
        var release=new Updates.Release("9.0.0",next.Length,Convert.ToHexStringLower(SHA256.HashData(next)),"");
        string result=previous+".rebuilt";
        try
        {
            UpdateDownload? transfer=null;
            await Updates.DownloadVerifiedAsync(http,release,result,()=>previous,(d,_)=>transfer=d,CancellationToken.None);
            if (ranges.Full!=(expectFull?1:0) || !File.ReadAllBytes(result).SequenceEqual(next))
                throw new Exception("Содержимое или способ загрузки неверны для "+mode);
            var sample=transfer!.Measure(TimeSpan.FromSeconds(1));
            if (sample.Percent!=100 || sample.Size!=(expectFull?next.Length:ranges.Received))
                throw new Exception("Неверно посчитан объём сетевой передачи");
            return ranges.Received;
        }
        finally {File.Delete(result);}
    }

    public static async Task Run(string directory)
    {
        var runtime=RandomNumberGenerator.GetBytes(512*1024);
        var previous=Path.Combine(directory,"previous.zip");
        var old=Package([1,2],runtime,[3]);
        var next=Package([42],runtime,[3],[19]);
        File.WriteAllBytes(previous,old);
        if (await Check(previous,next,"normal",false)>=next.Length/4) throw new Exception("Повторная загрузка runtime");
        foreach (var mode in new[]{"unsupported","wrong-size","corrupt"}) await Check(previous,next,mode,true);
        old[200]^=1;
        File.WriteAllBytes(previous,old);
        await Check(previous,next,"bad-cache",true);
        File.WriteAllBytes(previous,[0,1]);
        await Check(previous,next,"legacy",true);
        File.Delete(previous);
        await Check(previous,next,"missing",true);
        using var source=new MemoryStream(next);
        using var http=new HttpClient(new Ranges(next,"normal"));
        try
        {
            await UpdateDelta.AssembleAsync(http,source,Stream.Null,next.Length,_=>{},new CancellationToken(true));
            throw new Exception("Отмена частичного обновления проигнорирована");
        }
        catch (OperationCanceledException) { }
    }

    public static async Task Compare(string previous,string target)
    {
        byte[] bytes=File.ReadAllBytes(target);
        long received=await Check(previous,bytes,"packages",false);
        Console.WriteLine($"Verified ZIP: {received} transferred / {bytes.Length} total, {100d*(1d-received/(double)bytes.Length):F2}% saved");
    }
}
