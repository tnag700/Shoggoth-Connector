using System;
using System.IO;
using System.Linq;

namespace ShoggothConnector;

internal sealed record EfficiencyRow(int Rank,string Name,long Given,long Received,long Balance)
{
    public bool IsMe { get; init; }
    public string Label => IsMe ? Name+" · вы" : Name;
    public string GivenText => Given.ToString("N0");
    public string ReceivedText => Received.ToString("N0");
    public string BalanceText => Balance.ToString("+#,0;−#,0;0");
}

internal sealed record EfficiencyBoard(int Hours,string Me,EfficiencyRow[] Rows,long Missing,bool Incomplete)
{
    public EfficiencyRow[] ValidatedRows()
    {
        if (Hours!=72 || string.IsNullOrEmpty(Me) || Missing<0 || Rows==null ||
            Rows.Any(r=>r is not {Name.Length:>0 and <=32, Rank:>0, Given:>=0, Received:>=0} ||
                r.Balance!=r.Given-r.Received))
            throw new InvalidDataException("Некорректная статистика шлюза.");
        return Rows.Select(row=>row with { IsMe=row.Name==Me }).ToArray();
    }
}

internal sealed record ModelCapabilities(bool? Vision=null,bool? Tools=null,bool? Reasoning=null,
    int? MaxOutputTokens=null,string[]? ReasoningEfforts=null,bool? ParallelToolCalls=null,bool? StructuredOutputs=null);

internal sealed record PoolModel(string Id,int Context,string? Description=null,ModelCapabilities? Capabilities=null)
{
    public string ContextLabel => Context.ToString("N0")+" ток."
        +(Capabilities?.Vision==true ? " · Зрение" : "")
        +(Capabilities?.Tools==true ? " · Инструменты" : "")
        +(Capabilities?.Reasoning==true ? " · Рассуждение" : "");
}

internal sealed record PoolRequest(string Model,int ElapsedSeconds)
{
    public string Duration => TimeSpan.FromSeconds(ElapsedSeconds).ToString(ElapsedSeconds>=3600 ? @"h\:mm\:ss" : @"mm\:ss");
}

internal sealed record OnlineMember(string Name,string[] Versions)
{
    internal static bool ValidVersion(string? value) => value is {Length:>=5 and <=17} &&
        System.Text.RegularExpressions.Regex.IsMatch(value,@"\A[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z");
    public string Login => "@"+Name;
    public string VersionLabel => Versions.Length==0 ? "версия неизвестна" : "v"+string.Join(" · v",Versions);
}

internal sealed record PoolServer(string Id,string? Owner,string Engine,string Description,
    PoolModel[] Models,bool Available,int QueueLimit,PoolRequest? Active)
{
    public string? OpenCodeRoute { get; init; }
    public string? ConnectorVersion { get; init; }
    public string ConnectorLabel => OnlineMember.ValidVersion(ConnectorVersion)
        ? "Коннектор v"+ConnectorVersion : "Версия неизвестна";
    internal bool IsLocal { get; init; }
    public string OwnerLabel => (Owner==null ? "Без аккаунта" : "@"+Owner)+(IsLocal ? "  ·  этот ПК" : "");
    public string ServerLabel => (Engine=="OpenAI" ? "OpenAI API" : Engine)+"  ·  "+Id[..6];
    public string Status => Available ? "Свободен" : Active==null ? "Занят" : "Запрос  "+Active.Duration;
    public string QueueLabel => QueueLimit==0 ? "Без очереди" : "Лимит очереди · "+QueueLimit;
    public string? ActiveLabel => Active==null ? null : "Сейчас   "+Active.Model;
}

internal sealed record GatewayOverview(PoolServer[] Servers,PoolRequest[] Queue)
{
    public bool OpenCodeOwners { get; init; }
    public OnlineMember[]? OnlineMembers { get; init; }

    // Legacy gateways cannot see clients without a server. Keep their cards usable.
    public OnlineMember[] VisibleMembers => OnlineMembers?.Where(m=>
        m is {Name.Length:>=3 and <=32, Versions:not null} &&
        System.Text.RegularExpressions.Regex.IsMatch(m.Name,@"\A[a-z0-9][a-z0-9_-]+\z") &&
        m.Versions.All(OnlineMember.ValidVersion)).ToArray() ?? [];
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
