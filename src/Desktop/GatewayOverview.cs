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

internal sealed record CapabilityConfidence(string? Vision=null,string? Tools=null,string? Reasoning=null,
    string? ParallelToolCalls=null,string? StructuredOutputs=null);

internal sealed record ModelFeature(string Name,bool? Enabled,string? Source)
{
    public string? Level => Enabled==true ? Source : null;
    public string Label => Name+" · "+(Enabled switch {
        false=>"нет", null=>"неизвестно",
        true=>Level switch { "confirmed"=>"подтверждено", "declared"=>"заявлено", "inferred"=>"предполагается", _=>"да" }
    });
    public string Hint => Level switch {
        "confirmed"=>"Шлюз подтвердил поддержку по успешному ответу этой модели на этом сервере.",
        "declared"=>"Движок сообщил о поддержке. Шлюз пока не получил подтверждающий ответ.",
        "inferred"=>"Предположение по движку и семейству модели. Реальная поддержка зависит от настроек сервера.",
        _=>Enabled switch { false=>"Движок или способ подключения исключает эту возможность.",
            true=>"Шлюз сообщил о поддержке без указания источника.", null=>"Данных пока недостаточно. Проверочные генерации не запускаются." }
    };
}

internal sealed record ModelCapabilities(bool? Vision=null,bool? Tools=null,bool? Reasoning=null,
    int? MaxOutputTokens=null,string[]? ReasoningEfforts=null,bool? ParallelToolCalls=null,bool? StructuredOutputs=null,
    CapabilityConfidence? Confidence=null,string? LoadState=null);

internal sealed record ModelStats(string Model,long Requests,long? OutputTokens=null,long CountedOutputs=0,
    double? DecodeTps=null,double? PrefillTps=null,double? TtftMs=null,double? QueueMs=null,
    double? CachePercent=null,double? DraftPercent=null)
{
    internal static string Rate(double? rate) => rate is >=0 ? rate.Value.ToString("N1")+" ток/с" : "—";
    internal static string Delay(double? ms) => ms is >=1000 ? (ms.Value/1000).ToString("N2")+" с"
        : ms is >=0 ? ms.Value.ToString("N0")+" мс" : "—";
    internal static string Percent(double? value) => value is >=0 and <=100 ? value.Value.ToString("0.#")+"%" : "—";
    public string Summary => $"72 ч   ·   {Requests:N0} отв.   ·   {Rate(DecodeTps)}   ·   первый токен {Delay(TtftMs)}";
    public string Details => $"Ввод {Rate(PrefillTps)}   ·   очередь {Delay(QueueMs)}   ·   кэш {Percent(CachePercent)}   ·   черновик {Percent(DraftPercent)}";
    public string Output => OutputTokens==null ? "Объём ответа неизвестен"
        : $"{OutputTokens:N0} токенов на выходе"+(CountedOutputs<Requests ? $"  ·  учтено {CountedOutputs} из {Requests} ответов" : "");
}

internal sealed record LiveStats(double? DecodeTps,double? Generated,double? TtftMs,double? ContextUsed,
    double? ContextLimit,double? PrefillTps,double? DraftPercent,double? CachePercent)
{
    public string Speed => ModelStats.Rate(DecodeTps);
    public string First => ModelStats.Delay(TtftMs);
    public string Tokens => Generated?.ToString("N0") ?? "—";
    public bool HasContext => ContextUsed>=0 && ContextLimit>0;
    public double Occupancy => HasContext ? Math.Clamp(100*ContextUsed!.Value/ContextLimit!.Value,0,100) : 0;
    public string Context => $"Контекст   {ContextUsed:N0} из {ContextLimit:N0}   ·   {Occupancy:0.#}%";
    public string Details => $"Ввод {ModelStats.Rate(PrefillTps)}   ·   кэш {ModelStats.Percent(CachePercent)}   ·   черновик {ModelStats.Percent(DraftPercent)}";
}

internal sealed record HardwareStats(double? GpuPercent,double? TemperatureC,double? PowerW,double? VramMiB,
    double? VramTotalMiB,double? RamMiB,double? RamTotalMiB)
{
    private static string? Memory(string label,double? used,double? total) => used>=0 && total>0
        ? $"{label} {used/1024:0.#} / {total/1024:0.#} ГиБ" : null;
    public string Summary => string.Join("   ·   ",new[] {
        GpuPercent==null ? null : "GPU "+ModelStats.Percent(GpuPercent),
        TemperatureC==null ? null : $"{TemperatureC:0} °C",PowerW==null ? null : $"{PowerW:0} Вт",
        Memory("VRAM",VramMiB,VramTotalMiB),Memory("RAM",RamMiB,RamTotalMiB)
    }.Where(value=>value!=null));
}

internal sealed record ServerPerformance(int Hours,ModelStats[]? Models,LiveStats? Live=null,HardwareStats? Hardware=null);

internal sealed record PoolModel(string Id,int Context,string? Description=null,ModelCapabilities? Capabilities=null)
{
    public ModelStats? History { get; init; }
    public string ContextLabel => Context.ToString("N0")+" ток.";
    public ModelFeature[] Features
    {
        get
        {
            var c=Capabilities;
            var confidence=c?.Confidence;
            var features=new System.Collections.Generic.List<ModelFeature> {
                new("Зрение",c?.Vision,confidence?.Vision),
                new("Инструменты",c?.Tools,confidence?.Tools)
            };
            if (c?.Reasoning==true) features.Add(new("Рассуждение",true,confidence?.Reasoning));
            return features.ToArray();
        }
    }
}

internal sealed record PoolRequest(string Model,int ElapsedSeconds,int? Position=null,int? Ahead=null)
{
    // Старый шлюз возвращает только модель и время. Из порядка строк нельзя
    // восстановить позицию, поскольку разные модели могут делить один слот.
    public string QueueLabel => Position is >=1 and <=32 && Ahead==Position-1
        ? $"{Model}  ·  место {Position}  ·  впереди {Ahead}" : Model;
    public string Duration => TimeSpan.FromSeconds(ElapsedSeconds).ToString(ElapsedSeconds>=3600 ? @"h\:mm\:ss" : @"mm\:ss");
}

internal sealed record OnlineMember(string Name,string[] Versions)
{
    internal static bool ValidVersion(string? value) => value is {Length:>=5 and <=17} &&
        System.Text.RegularExpressions.Regex.IsMatch(value,@"\A[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z");
    public string Login => "@"+Name;
    public string VersionLabel => Versions.Length==0 ? "версия неизвестна" : "v"+string.Join(" · v",Versions);
}

internal static class ModelActivity
{
    internal const string StartHint="Модель выгружена из памяти. Для запуска нужен запрос на генерацию от совместимого клиента. Ожидание слота само по себе её не загружает.";
    internal const string LoadingHint="Шлюз ждёт готовности модели. Генерация ещё не началась.";
    internal const string FailedHint="Не удалось загрузить модель. Владельцу сервера стоит проверить раздел «События».";

    // Управляемую загрузку шлюз разрешает только для одной модели на сервер.
    internal static string? State(System.Collections.Generic.Dictionary<string,ModelCapabilities>? reports)
        => reports?.Count==1 ? reports.Values.First()?.LoadState : null;

    internal static string Label(string? loadState,bool active,bool busy) => loadState switch {
        "loading"=>"Загружается",
        "loadable"=>"Выгружена · запуск по запросу",
        "failed"=>"Ошибка загрузки",
        "paused"=>"Приостановлен",
        _ when active=>"Генерация",
        _=>busy ? "Занят" : "Свободен"
    };
}

internal sealed record PoolServer(string Id,string? Owner,string Engine,string Description,
    PoolModel[] Models,bool Available,int QueueLimit,PoolRequest? Active)
{
    public ServerPerformance? Performance { get; init; }
    public LiveStats? Current => Active==null ? null : Performance?.Live;
    public PoolModel[] DisplayModels => Models.Select(model=>model with {
        History=Performance?.Hours==72 ? Performance.Models?.FirstOrDefault(row=>row?.Model==model.Id && row.Requests>0) : null
    }).ToArray();
    public string? OpenCodeRoute { get; init; }
    public string? ConnectorVersion { get; init; }
    public string ConnectorLabel => OnlineMember.ValidVersion(ConnectorVersion)
        ? "Коннектор v"+ConnectorVersion : "Версия неизвестна";
    internal bool IsLocal { get; init; }
    public string OwnerLabel => (Owner==null ? "Без аккаунта" : "@"+Owner)+(IsLocal ? "  ·  этот ПК" : "");
    public string ServerLabel => (Engine=="OpenAI" ? "OpenAI API" : Engine)+"  ·  "+Id[..6];
    internal string? LocalLoadState { get; init; }
    private string? LoadState => Models is [var model] ? model.Capabilities?.LoadState ??
        (!Available && Active==null ? LocalLoadState : null) : null;
    public string Status => ModelActivity.Label(LoadState,Active!=null,!Available)
        +(Active==null ? "" : " · "+Active.Duration);
    public string StatusHint => LoadState switch {
        "loadable"=>ModelActivity.StartHint,
        "loading"=>ModelActivity.LoadingHint+" Таймер идёт с момента назначения запроса.",
        "failed"=>ModelActivity.FailedHint,
        "paused"=>"Сервер временно не принимает новые запросы.",
        _ when Active!=null=>"Сервер обрабатывает запрос. Время с момента назначения включает загрузку модели.",
        _ when Available=>"Сервер готов принять запрос.",
        _=>"Сервер пока недоступен. Шлюз не назначал ему запрос."
    };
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
