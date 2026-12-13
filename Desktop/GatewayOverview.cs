using System;
using System.IO;
using System.Linq;

namespace ShoggothConnector;

internal sealed record PoolModel(string Id,int Context,string? Description=null)
{
    public string ContextLabel => Context.ToString("N0")+" ток.";
}

internal sealed record PoolRequest(string Model,int ElapsedSeconds)
{
    public string Duration => TimeSpan.FromSeconds(ElapsedSeconds).ToString(ElapsedSeconds>=3600 ? @"h\:mm\:ss" : @"mm\:ss");
}

internal sealed record PoolServer(string Id,string? Owner,string Engine,string Description,
    PoolModel[] Models,bool Available,int QueueLimit,PoolRequest? Active)
{
    internal bool IsLocal { get; init; }
    public string OwnerLabel => (Owner==null ? "Без аккаунта" : "@"+Owner)+(IsLocal ? "  ·  этот ПК" : "");
    public string ServerLabel => (Engine=="OpenAI" ? "OpenAI API" : Engine)+"  ·  "+Id[..6];
    public string Status => Available ? "Свободен" : Active==null ? "Занят" : "Запрос  "+Active.Duration;
    public string QueueLabel => QueueLimit==0 ? "Без очереди" : "Лимит очереди · "+QueueLimit;
    public string? ActiveLabel => Active==null ? null : "Сейчас   "+Active.Model;
}

internal sealed record GatewayOverview(PoolServer[] Servers,PoolRequest[] Queue)
{
    // One slot per server, even if it offers several models. Queue entries have no server yet.
    public int Free => Servers.Count(s=>s.Available);
    public int ModelCount => Servers.SelectMany(s=>s.Models).Select(m=>m.Id).Distinct().Count();

    public void Validate()
    {
        if (Servers==null || Queue==null ||
            Servers.Any(s=>s is not { Id.Length:12, Engine.Length:>0, Models.Length:>0, QueueLimit:>=0 and <=8 }
                || s.Models.Any(m=>m is not { Id.Length:>0, Context:>=512 })
                || s.Active!=null && (s.Available || s.Active.ElapsedSeconds<0 || string.IsNullOrEmpty(s.Active.Model))) ||
            Queue.Any(q=>q is not { Model.Length:>0, ElapsedSeconds:>=0 }))
            throw new InvalidDataException("Шлюз прислал неполный список серверов.");
    }
}
