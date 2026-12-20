using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private readonly Dictionary<Worker,DeviceState> _otherStates=[];
    private readonly Dictionary<Worker,Queue<double>> _speeds=[];
    private GatewayOverview? _metrics;
    private readonly HashSet<Worker> _denied=[];

    private DeviceState? StateOf(Worker worker) =>
        worker==_worker ? _state : _otherStates.GetValueOrDefault(worker);

    private bool Denied(Worker worker) => worker==_worker ? _rejected : _denied.Contains(worker);

    private void FocusWorker(Worker worker)
    {
        if (worker==_worker) return;
        if (_state!=null) _otherStates[_worker]=_state;
        else _otherStates.Remove(_worker);
        if (_rejected) _denied.Add(_worker);
        else _denied.Remove(_worker);
        _worker=worker;
        _state=_otherStates.GetValueOrDefault(worker);
        _rejected=_denied.Contains(worker);
        _server=null;
        _suggestion=null;
    }

    private async Task RefreshOther(Worker worker)
    {
        if (!worker.Registered || !worker.Confirmed || !worker.ConnectedOrRecovering)
        {
            _otherStates.Remove(worker);
            return;
        }
        try
        {
            var state=await worker.Control();
            _otherStates[worker]=state;
            _denied.Remove(worker);
            worker.ObserveConnection(state.Online);
        }
        catch (UnauthorizedAccessException ex)
        {
            worker.ObserveGatewayFailure(ex);
            _otherStates.Remove(worker);
            _denied.Add(worker);
            await worker.Stop();
        }
        catch (Exception ex)
        {
            _otherStates.Remove(worker);
            worker.ObserveGatewayFailure(ex);
        }
    }

    private async Task RefreshCards()
    {
        if (!ServersPage.IsVisible || _preview || _exiting)
        {
            _metrics=null;
            _speeds.Clear();
            return;
        }
        await Task.WhenAll(_workers.Where(w=>w!=_worker).Select(RefreshOther));
        _metrics=null;
        var active=_workers.FirstOrDefault(w=>w.IsRunning && StateOf(w) is { Online:true, InFlight:true });
        if (active==null)
        {
            _speeds.Clear();
            return;
        }
        // Only fetch the pool during generation. Missing telemetry must never prevent a control action.
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
        timeout.CancelAfter(TimeSpan.FromSeconds(2));
        try
        {
            var snapshot=_account.HasSession ? await _account.Overview(timeout.Token) : await active.Overview(timeout.Token);
            snapshot.Validate();
            _metrics=snapshot;
            foreach (var worker in _workers)
            {
                var speed=PoolEntry(worker)?.Current?.DecodeTps;
                if (speed is not >=0)
                {
                    _speeds.Remove(worker);
                    continue;
                }
                if (!_speeds.TryGetValue(worker,out var samples)) _speeds[worker]=samples=new();
                samples.Enqueue(speed.Value);
                if (samples.Count>20) samples.Dequeue();
            }
        }
        catch (Exception ex) when (ex is System.Net.Http.HttpRequestException or UnauthorizedAccessException or
            OperationCanceledException or System.IO.IOException or System.IO.InvalidDataException or System.Text.Json.JsonException or InvalidOperationException)
        {
            _speeds.Clear();
        }
    }

    private PoolServer? PoolEntry(Worker worker)
    {
        var id=StateOf(worker)?.Id;
        return id==null ? null : _metrics?.Servers.FirstOrDefault(server=>server.Id==id);
    }

    private PointCollection HistoryFor(Worker worker)
    {
        var points=new PointCollection();
        if (!_speeds.TryGetValue(worker,out var samples) || samples.Count<2) return points;
        double max=Math.Max(samples.Max(),1);
        int i=0;
        foreach (var speed in samples)
            points.Add(new Point(58.0*i++/(samples.Count-1),19-18*speed/max));
        return points;
    }

    private void DrawServers()
    {
        int online=_workers.Count(w=>w.ConnectedOrRecovering && StateOf(w)?.Online==true);
        Subtitle.Text=$"Подключено к шлюзу · {online} из {_workers.Count}";
        RefreshTimer();
        while (ServerList.Children.Count>_workers.Count)
            ServerList.Children.RemoveAt(ServerList.Children.Count-1);
        for (int i=0;i<_workers.Count;i++)
        {
            if (i==ServerList.Children.Count)
                ServerList.Children.Add(new ContentControl {
                    ContentTemplate=(DataTemplate)FindResource("ServerTemplate"),
                    HorizontalContentAlignment=HorizontalAlignment.Stretch
                });
            var card=(ContentControl)ServerList.Children[i];
            card.Content=ServerCard(_workers[i],i);
        }
    }

    private object ServerCard(Worker worker,int index)
    {
        Brush Color(string key) => (Brush)FindResource(key);
        var state=StateOf(worker);
        var status=ServerConnection(worker,state,Denied(worker));
        bool running=worker.ConnectedOrRecovering;
        bool edit=worker.Options.Server.Length==0;
        bool bind=!worker.Registered || Denied(worker);
        var server=PoolEntry(worker);
        var live=server?.Current;
        var models=worker.Options.Models is {Length:>0} saved ? saved : worker.DetectedModels;
        string address=KnownAddress(worker) ?? "Адрес не указан";
        string engine=server?.Engine ?? worker.DetectedEngine;
        string title=models.Length>0 ? string.Join(", ",models) : edit ? "Настройте свой сервер" : "Сервер "+(index+1);
        bool showMetrics=status.Label=="Генерация";
        string info=status.Label switch {
            "Выгружена"=>"Модель загрузится при первом запросе.",
            "Загружается"=>"Загружаем модель в память. Запрос ждёт готовности.",
            "Ошибка модели" or "Нет доступа" or "Ждёт допуска" or "Восстановление" =>status.Tip,
            "На паузе"=>state?.InFlight==true ? "Завершаем текущий ответ." : status.Tip,
            _=>edit ? "Укажите адрес запущенного движка и выберите модели." : ""
        };
        bool cold=status.Label=="Выгружена";
        var mark=(index%3) switch { 1=>("Blue","BlueSoft"),2=>("Violet","VioletSoft"),_=>("Accent","Soft") };
        return new {
            Target=worker, Title=title, Endpoint=engine.Length==0 ? address : engine+"  ·  "+address,
            DetailsHint=title+"\n"+address+"\nОткрыть обзор, приём задач и очередь",
            Mark=Color(mark.Item1), MarkBackground=Color(mark.Item2),
            Background=Color(cold ? "BlueSoft" : status.Background), Ink=Color(cold ? "Blue" : status.Ink),
            Status="●  "+status.Label, Hint=status.Tip,
            StartText=edit ? "Настроить" : bind ? "Привязать" : "Подключить",
            StartHint=edit ? "Выбрать адрес и модели" : bind ? "Привязать сервер к шлюзу" : "Предоставить модели участникам шлюза",
            StartVisibility=VisibleIf(!running), StopVisibility=VisibleIf(running),
            PauseVisibility=VisibleIf(running && state!=null && !state.Paused && state.Trust!="blocked"),
            PauseText=state?.LocalPaused==true ? "▷  Продолжить" : "Ⅱ   Пауза",
            FooterVisibility=VisibleIf(info.Length>0 || showMetrics), Info=info, InfoVisibility=VisibleIf(info.Length>0),
            MetricsVisibility=VisibleIf(showMetrics), Speed=live?.Speed ?? "—", History=HistoryFor(worker),
            Context=live?.HasContext==true ? $"{live.ContextUsed:N0} / {live.ContextLimit:N0}" : "—",
            ContextVisibility=VisibleIf(live?.HasContext==true), Occupancy=live?.Occupancy ?? 0,
            Waiting=_metrics?.Queue.Count(q=>models.Contains(q.Model)).ToString() ?? "—"
        };
    }

    private static Worker CardWorker(object sender) => (Worker)((Button)sender).Tag;

    private async void DetailsCardClick(object sender,RoutedEventArgs e) =>
        await Execute(()=>SelectServer(CardWorker(sender),false));

    private async void EditCardClick(object sender,RoutedEventArgs e) =>
        await Execute(()=>SelectServer(CardWorker(sender),true));

    private async void StartCardClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        var worker=CardWorker(sender);
        if (worker.ConnectedOrRecovering) return;
        if (worker.Options.Server.Length==0 || !worker.Registered || Denied(worker))
        {
            await SelectServer(worker,worker.Options.Server.Length==0);
            return;
        }
        FocusWorker(worker);
        await Inspect();
        Start();
        await Poll();
    });

    private async void PauseCardClick(object sender,RoutedEventArgs e)
    {
        var worker=CardWorker(sender);
        if (StateOf(worker) is not { } state) return;
        await Execute(async ()=>{
            if (!worker.ConnectedOrRecovering) return;
            var result=await worker.Control(new {localPaused=!state.LocalPaused});
            if (worker==_worker) _state=result;
            else _otherStates[worker]=result;
            LogServer(worker,result.LocalPaused ? "Приём приостановлен" : "Приём разрешён");
        });
    }

    private bool ConfirmStop() => MessageBox.Show(this,
        "Текущий ответ может прерваться. Автоподключение приостановится до ручного запуска. Отключить сервер?",
        "Отключение от шлюза",MessageBoxButton.YesNo,MessageBoxImage.Warning,MessageBoxResult.No)==MessageBoxResult.Yes;

    private async void StopCardClick(object sender,RoutedEventArgs e)
    {
        var worker=CardWorker(sender);
        if (!ConfirmStop()) return;
        await Execute(async ()=>{
            await worker.Disconnect();
            if (worker==_worker) _state=null;
            _otherStates.Remove(worker);
            LogServer(worker,"Сервер отключён до ручного запуска");
        });
    }
}
