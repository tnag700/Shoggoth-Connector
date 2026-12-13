using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private CancellationTokenSource? _ratingRequest;
    private DateTime _nextRating;

    private void EfficiencyClick(object sender,RoutedEventArgs e)
    {
        if (!_executing && _account.HasSession) SwitchPage(EfficiencyPage);
    }

    private void RefreshEfficiencyClick(object sender,RoutedEventArgs e) => RefreshRating();

    private void EfficiencyVisibilityChanged(object sender,DependencyPropertyChangedEventArgs e)
    {
        if (_preview || _exiting) return;
        if (EfficiencyPage.IsVisible)
        {
            RefreshRating();
            return;
        }
        // Never show a previous session's response after leaving the page.
        _ratingRequest?.Cancel();
        _ratingRequest=null;
        ClearRating();
    }

    private void ClearRating()
    {
        EfficiencyRows.ItemsSource=null;
        MyRank.Text=MyGiven.Text=MyReceived.Text=MyBalance.Text=EfficiencyWarning.Text="";
        EfficiencyContent.Visibility=Visibility.Collapsed;
    }

    private async void RefreshRating()
    {
        if (_ratingRequest!=null || _exiting || !EfficiencyPage.IsVisible || _preview) return;
        if (!_account.HasSession)
        {
            ClearRating();
            EfficiencyStatus.Text="Войдите в аккаунт для просмотра рейтинга.";
            return;
        }

        using var request=CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
        _ratingRequest=request;
        RefreshEfficiency.IsEnabled=false;
        if (!EfficiencyContent.IsVisible) EfficiencyStatus.Text="Загружаем рейтинг…";
        try
        {
            var board=await _account.Efficiency(request.Token);
            if (!request.IsCancellationRequested && _account.HasSession) ShowRating(board);
        }
        catch (Exception ex)
        {
            if (request.IsCancellationRequested) return;
            ClearRating();
            EfficiencyStatus.Text=ex is InvalidOperationException or UnauthorizedAccessException or InvalidDataException
                ? ex.Message : "Не удалось получить рейтинг. Повторим через 30 секунд.";
            if (ex is UnauthorizedAccessException) RenderAccount();
        }
        finally
        {
            if (_ratingRequest==request)
            {
                _ratingRequest=null;
                _nextRating=DateTime.UtcNow.AddSeconds(30);
                RefreshEfficiency.IsEnabled=true;
            }
        }
    }

    private void ShowRating(EfficiencyBoard board)
    {
        var rows=board.ValidatedRows();
        var mine=rows.FirstOrDefault(row=>row.IsMe);
        MyRank.Text=mine==null ? "Пока без места" : $"Место {mine.Rank} из {rows.Length}";
        MyGiven.Text=mine?.GivenText ?? "0";
        MyReceived.Text=mine?.ReceivedText ?? "0";
        MyBalance.Text=mine?.BalanceText ?? "0";
        EfficiencyRows.ItemsSource=rows;
        EfficiencyEmpty.Visibility=VisibleIf(rows.Length==0);
        string warning=board.Incomplete ? "Часть статистики не удалось сохранить. " : "";
        if (board.Missing>0) warning+=$"Ответов без корректного счётчика токенов за 72 часа — {board.Missing:N0}. Они исключены из рейтинга.";
        EfficiencyWarning.Text=warning;
        EfficiencyWarning.Visibility=VisibleIf(warning.Length>0);
        EfficiencyContent.Visibility=Visibility.Visible;
        EfficiencyStatus.Text=$"Обновлено в {DateTime.Now:HH:mm:ss}  ·  каждые 30 с";
    }

    private async Task PreviewRating()
    {
        SwitchPage(EfficiencyPage);
        ShowRating(new EfficiencyBoard(72,"river",[
            new(1,"north",147600,51200,96400),
            new(2,"river",98500,66400,32100),
            new(3,"echo",14800,35300,-20500),
            new(4,"orbit",0,108000,-108000)
        ],2,false));
        foreach (var theme in new[]{"light","dark"})
        {
            ApplyTheme(theme);
            await Task.Delay(150);
            Capture("efficiency-"+theme);
        }
    }
}
