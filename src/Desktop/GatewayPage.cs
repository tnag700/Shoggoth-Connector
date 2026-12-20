using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private bool _returnToGateway;
    private CancellationTokenSource? _poolRequest;

    private void GatewayClick(object sender,RoutedEventArgs e)
    {
        if (!_executing) ShowGateway(false);
    }

    private void PoolLoginClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        SwitchPage(AccountPage);
        _returnToGateway=true;
        MemberName.Focus();
    }

    private void RefreshPoolClick(object sender,RoutedEventArgs e) => RefreshGateway();

    private void GatewayVisibilityChanged(object sender,DependencyPropertyChangedEventArgs e)
    {
        if (_preview || _exiting) return;
        if (GatewayPage.IsVisible)
        {
            RefreshGateway();
            return;
        }
        // A response from a previous visit must not repopulate the view after logout or a profile change.
        _poolRequest?.Cancel();
        _poolRequest=null;
        _poolServers=[];
        ModelRows.ItemsSource=OnlineList.ItemsSource=PoolServers.ItemsSource=PoolQueue.ItemsSource=null;
        QueueTab.Content="Очередь";
        PoolContent.Visibility=PoolMessage.Visibility=Visibility.Collapsed;
    }

    private void ShowPoolMessage(string text,bool signIn=false)
    {
        PoolFreshness.Text=signIn ? "Доступ к шлюзу" : "Нет актуальных данных · повторяем каждые 4 с";
        PoolContent.Visibility=Visibility.Collapsed;
        _poolServers=[];
        ModelRows.ItemsSource=OnlineList.ItemsSource=PoolServers.ItemsSource=PoolQueue.ItemsSource=null;
        QueueTab.Content="Очередь";
        PoolReason.Text=text;
        PoolLogin.Visibility=VisibleIf(signIn);
        PoolMessage.Visibility=Visibility.Visible;
    }

    private async void RefreshGateway()
    {
        if (_poolRequest!=null || _exiting || !GatewayPage.IsVisible) return;
        if (!_account.HasSession && (!_worker.Registered || !_worker.Confirmed))
        {
            ShowPoolMessage("Войдите, чтобы видеть серверы и очередь. Подключать свой сервер не требуется.",true);
            return;
        }
        using var request=new CancellationTokenSource();
        _poolRequest=request;
        RefreshPool.IsEnabled=false;
        if (PoolContent.Visibility!=Visibility.Visible) PoolFreshness.Text="Получаем данные шлюза…";
        try
        {
            var snapshot=_account.HasSession
                ? await _account.Overview(request.Token)
                : await _worker.Overview(request.Token);
            if (!request.IsCancellationRequested)
            {
                ShowPool(snapshot);
                GatewayResponded(true);
            }
        }
        catch (Exception ex)
        {
            if (request.IsCancellationRequested) return;
            if (ex is OperationCanceledException or HttpRequestException {StatusCode:null})
                GatewayResponded(false);
            if (ex is UnauthorizedAccessException or HttpRequestException { StatusCode:HttpStatusCode.Forbidden })
            {
                RenderAccount();
                ShowPoolMessage("Для просмотра нужен вход в аккаунт или допущенный администратором сервер.",true);
            }
            else if (ex is InvalidOperationException or InvalidDataException)
                ShowPoolMessage(ex.Message);
            else if (ex is HttpRequestException {StatusCode:HttpStatusCode.NotFound})
                ShowPoolMessage("Этот шлюз ещё не поддерживает обзор. Нужна версия 1.6 или новее.");
            else ShowPoolMessage("Не удалось получить состояние шлюза. Проверьте подключение к сети.");
        }
        finally
        {
            if (_poolRequest==request)
            {
                _poolRequest=null;
                RefreshPool.IsEnabled=true;
            }
        }
    }

    private void ShowPool(GatewayOverview snapshot)
    {
        snapshot.Validate();
        PoolFreshness.Text="Обновлено в "+DateTime.Now.ToString("HH:mm:ss")+"  ·  каждые 4 с";
        PoolMessage.Visibility=Visibility.Collapsed;
        PoolContent.Visibility=Visibility.Visible;
        var online=snapshot.VisibleMembers;
        OnlineCard.Visibility=VisibleIf(snapshot.OnlineMembers!=null);
        OnlineTitle.Text="Сейчас онлайн · "+online.Length;
        OnlineList.ItemsSource=online;
        OnlineEmpty.Visibility=VisibleIf(online.Length==0);
        PoolFree.Text=$"{snapshot.Free} из {snapshot.Servers.Length}";
        PoolModels.Text=snapshot.ModelCount.ToString();
        PoolWaiting.Text=snapshot.Queue.Length.ToString();
        PoolEmpty.Visibility=VisibleIf(snapshot.Servers.Length==0);
        QueueCard.Visibility=VisibleIf(snapshot.Queue.Length>0);
        QueueEmpty.Visibility=VisibleIf(snapshot.Queue.Length==0);
        QueueTab.Content="Очередь · "+snapshot.Queue.Length;
        PoolQueue.ItemsSource=snapshot.Queue;
        var localIds=_workers.Where(w=>w.Registered).Select(w=>w.DeviceId).ToHashSet();
        _poolServers=snapshot.Servers.Select(s=>localIds.Contains(s.Id) ? s with {IsLocal=true} : s).ToArray();
        FilterPool();
    }

    private async Task PreviewGateway()
    {
        SwitchPage(GatewayPage);
        ShowPool(new GatewayOverview([
            new("0123456789ab","north","Basalt","Для задач с длинным контекстом.",
                [new("qwen4-35b-a3b-nvfp4",450000,Capabilities:new(true,true,true,
                    Confidence:new("declared","confirmed","declared")))],false,2,new("qwen4-35b-a3b-nvfp4",18)) {
                    ConnectorVersion=Updates.Current.ToString(3),
                    Performance=new(72,[new("qwen4-35b-a3b-nvfp4",56,117800,55,94.2,1650,1520,312,71,68)],
                        new(105.4,1842,940,116384,450000,1560,64,78),new(86,64,225,14000,16384,31920,65536))
                },
            new("abcdef123456","river","Ollama","",
                [new("qwen4:35b",65536,Capabilities:new(false,true,Confidence:new(Tools:"inferred"))),
                    new("inkling-2-mini",32768)],true,1,null)
        ],[new("qwen4-35b-a3b-nvfp4",22,1,0),new("qwen4-35b-a3b-nvfp4",9,2,1)]) {
            OnlineMembers=[new("north",[Updates.Current.ToString(3)]),new("river",[]),new("sunset",["1.13.0","1.12.0"])]
        });
        foreach (var theme in new[]{"light","dark"})
        {
            ApplyTheme(theme);
            await Task.Delay(150);
            Capture("gateway-"+theme);
            PoolDetails.IsChecked=true;
            FilterPool();
            await Task.Delay(100);
            PageScroll.ScrollToVerticalOffset(PoolServers.TranslatePoint(new Point(),PageScroll).Y);
            await Task.Delay(150);
            Capture("performance-"+theme);
            PoolDetails.IsChecked=false;
            FilterPool();
            PageScroll.ScrollToHome();
        }
    }
}
