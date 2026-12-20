using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text.Json;
using ShoggothConnector;

internal static class DiagnosticTests
{
    internal static void Run(string root)
    {
        static void Check(bool ok)
        {
            if (!ok) throw new InvalidDataException("Неверный формат диагностики");
        }
        Check(DiagnosticEvents.GatewayFailure(new TaskCanceledException())==("gateway_timeout",0));
        Check(DiagnosticEvents.GatewayFailure(new HttpRequestException("private",null,HttpStatusCode.ServiceUnavailable))==("gateway_http",503));
        var refused=new HttpRequestException("private",new SocketException((int)SocketError.ConnectionRefused));
        Check(DiagnosticEvents.GatewayFailure(refused)==("gateway_refused",0));
        Check(DiagnosticEvents.GatewayFailure(new JsonException())==("gateway_invalid",0));
        DiagnosticEntry[] gap=[new(1,"start",0,"enabled"),new(10,"gateway_timeout",0,"enabled"),
            new(8,"offline",0,"enabled"),new(20,"online",0,"enabled")];
        Check(Worker.Incident(gap,"offline").Select(e=>e.Time).SequenceEqual(new long[]{8,10,20}));
        const string frame="@event:test:load_timeout:0:1002:0123456789ab";
        foreach (var bad in new[]{frame+"x",frame.Replace("test","old"),frame.Replace("load_timeout","private"),
            frame.Replace("1002","-1"),frame.Replace("0123456789ab","123456789xyz"),"private"})
            Check(DiagnosticEvents.Parse(bad,"test","enabled")==null);
        Check(!DiagnosticEvents.DiscoveryError("secret private").Contains("private"));
        var entry=DiagnosticEvents.Parse(frame,"test","enabled") ?? throw new InvalidDataException();
        Check(!DiagnosticEvents.Describe(entry).Contains("код 0"));
        Check(DiagnosticEvents.Describe(entry).Contains("1002 мс"));
        var dir=Directory.CreateDirectory(Path.Combine(root,"reports")).FullName;
        RecoveryLog.Record(dir,entry);
        var earlier=DateTimeOffset.UtcNow.AddSeconds(-1);
        RecoveryLog.Record(dir,earlier,"offline",0,"enabled");
        Parallel.For(0,19,_=>RecoveryLog.Record(dir,DateTimeOffset.UtcNow,"online",0,"enabled"));
        var records=RecoveryLog.Snapshot(dir,DateTimeOffset.UtcNow);
        Check(records.Length==21 && records[0]==entry);
        var options=new JsonSerializerOptions(JsonSerializerDefaults.Web);
        Check(!JsonSerializer.Serialize(records[1],options).Contains("requestId"));
        Check(JsonSerializer.Serialize(entry,options).Contains("0123456789ab"));
    }
}
