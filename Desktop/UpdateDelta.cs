using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace ShoggothConnector;

// Every record covers one complete compressed entry including its local header.
// The map in the ZIP comment is only a download hint. The signed SHA-256 of
// the entire reconstructed ZIP remains the sole authority before activation.
internal static class UpdateDelta
{
    private const int TailSize=65535+22; // Maximum ZIP comment plus the end of central directory.
    private sealed record Entry(int Size,string Hash);
    private sealed record Part(long Offset,int Size,long? Local);

    private static Entry[] ReadMap(byte[] tail,long size)
    {
        int end=tail.AsSpan().LastIndexOf("PK\x05\x06"u8);
        if (end<0 || tail.Length-end<22) throw new InvalidDataException();
        var comment=tail.AsSpan(end+22);
        if (BinaryPrimitives.ReadUInt16LittleEndian(tail.AsSpan(end+20))!=comment.Length ||
            !comment.StartsWith("SG1"u8)) throw new InvalidDataException();
        var entries=JsonSerializer.Deserialize<Entry[]>(comment[3..],JsonSerializerOptions.Web);
        if (entries is not {Length:>0 and <=1024} ||
            entries.Any(e=>e==null || e.Size<=0 || e.Hash?.Length!=44) ||
            entries.Sum(e=>(long)e.Size)>=size) throw new InvalidDataException();
        return entries;
    }

    private static async Task<HttpResponseMessage> RangeAsync(HttpClient http,long start,long count,long total,CancellationToken ct)
    {
        using var request=new HttpRequestMessage(HttpMethod.Get,Updates.ArchiveEndpoint);
        request.Headers.Range=new RangeHeaderValue(start,start+count-1);
        var response=await http.SendAsync(request,HttpCompletionOption.ResponseHeadersRead,ct);
        var range=response.Content.Headers.ContentRange;
        if (response.StatusCode==HttpStatusCode.PartialContent && range?.Unit=="bytes" &&
            range.From==start && range.To==start+count-1 && range.Length==total &&
            response.Content.Headers.ContentLength==count)
            return response;
        response.Dispose();
        throw new InvalidDataException("Сервер не подтвердил диапазон обновления.");
    }

    private static List<Part> Plan(Entry[] previous,Entry[] next,long size)
    {
        var offsets=new Dictionary<Entry,long>();
        long offset=0;
        foreach (var entry in previous)
        {
            offsets[entry]=offset;
            offset+=entry.Size;
        }
        var result=new List<Part>();
        offset=0;
        foreach (var entry in next)
        {
            long? local=offsets.TryGetValue(entry,out var source) ? source : null;
            if (local==null && result.Count>0 && result[^1].Local==null)
                result[^1]=result[^1] with { Size=result[^1].Size+entry.Size };
            else result.Add(new(offset,entry.Size,local));
            offset+=entry.Size;
        }
        // The central directory is already in the downloaded suffix.
        if (size-offset>TailSize || result.Count(p=>p.Local==null)>24) throw new InvalidDataException();
        return result;
    }

    internal static async Task AssembleAsync(HttpClient http,Stream previous,Stream target,long size,
        Action<UpdateDownload> progress,CancellationToken ct)
    {
        if (previous.Length<TailSize || size<TailSize) throw new InvalidDataException();
        byte[] tail=new byte[TailSize];
        previous.Position=previous.Length-TailSize;
        await previous.ReadExactlyAsync(tail,ct);
        var old=ReadMap(tail,previous.Length);
        using (var response=await RangeAsync(http,size-TailSize,TailSize,size,ct))
        await using (var input=await response.Content.ReadAsStreamAsync(ct))
            await input.ReadExactlyAsync(tail,ct);
        var parts=Plan(old,ReadMap(tail,size),size);
        long network=TailSize+parts.Where(p=>p.Local==null).Sum(p=>(long)p.Size);
        if (network>=size) throw new InvalidDataException();
        var download=new UpdateDownload(network);
        download.AddReceived(TailSize);
        progress(download);

        var buffer=new byte[128*1024];
        foreach (var part in parts)
        {
            ct.ThrowIfCancellationRequested();
            if (part.Local is long start)
            {
                previous.Position=start;
                for (int left=part.Size;left>0;)
                {
                    var bytes=buffer.AsMemory(0,Math.Min(left,buffer.Length));
                    await previous.ReadExactlyAsync(bytes,ct);
                    await target.WriteAsync(bytes,ct);
                    left-=bytes.Length;
                }
            }
            else
            {
                using var response=await RangeAsync(http,part.Offset,part.Size,size,ct);
                await using var input=await response.Content.ReadAsStreamAsync(ct);
                await download.CopyAsync(input,target,ct,part.Size);
            }
        }
        int directorySize=(int)(size-target.Position);
        await target.WriteAsync(tail.AsMemory(TailSize-directorySize),ct);
    }
}
