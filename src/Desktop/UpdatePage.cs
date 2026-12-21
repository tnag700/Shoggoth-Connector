using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private readonly UpdateNotice _updateNotice=new(Path.Combine(Vault.Root,"updates"));
    private DateTime _nextCheck;
    private Task<bool> _cacheCleanup=Task.FromResult(true);
    private CancellationTokenSource? _checking;
    private string? _stagedVersion;
    private DateTime _restartAfter;

    private Worker? UpdateDevice => _workers.FirstOrDefault(w=>w.Registered && (w!=_worker || !_rejected));

    private void CheckForUpdatesIfDue()
    {
        if (_checking!=null || !Primary.Options.ChecksEnabled) return;
        if (_stagedVersion!=null && DateTime.UtcNow>=_restartAfter && CanRestartInBackground())
        {
            _=RestartConnector(automatic:true);
            return;
        }
        if (DateTime.UtcNow<_nextCheck) return;
        if (_account.HasSession || UpdateDevice!=null) _=CheckUpdates();
    }

    private void UpdateScheduleChanged()
    {
        _nextCheck=DateTime.MinValue;
        _checking?.Cancel();
        if (_stagedVersion!=null) ShowReadyUpdate();
    }

    private async void CheckClick(object sender,RoutedEventArgs e) => await CheckUpdates(manual:true);
    private async void DownloadUpdateClick(object sender,RoutedEventArgs e) => await CheckUpdates(downloadNow:true);

    private async Task CheckUpdates(bool downloadNow=false,bool manual=false)
    {
        if (_checking!=null || _preview || _exiting) return;
        using var check=CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
        _checking=check;
        // Count from the start of this check, including failed attempts. Never overlap transfers.
        _nextCheck=DateTime.UtcNow+Updates.CheckInterval;
        RestartUpdate.IsEnabled=CheckUpdate.IsEnabled=DownloadUpdate.IsEnabled=false;
        UpdateStatus.Text="Проверяем обновления…";
        string? available=null;
        bool logResult=true;
        try
        {
            string? key=_account.HasSession ? _account.UpdateKey : UpdateDevice?.DeviceKey;
            if (string.IsNullOrEmpty(key))
            {
                UpdateStatus.Text="Для проверки войдите в аккаунт или привяжите устройство.";
                return;
            }
            using var http=Updates.Client(key);
            var release=await Updates.CheckAsync(http,check.Token);
            check.Token.ThrowIfCancellationRequested();
            if (release==null)
            {
                logResult=manual || downloadNow;
                UpdateStatus.Text=$"Установлена последняя версия {Updates.Current.ToString(3)}. Проверено в {DateTime.Now:t}.";
                return;
            }

            var options=Primary.Options;
            if (options.ShouldNotifyUpdates) NotifyUpdate(release.Version);
            if (_stagedVersion!=release.Version)
            {
                available=release.Version;
                bool autoDownload=options.ChecksEnabled && options.AutoUpdate;
                if (!downloadNow && !autoDownload)
                {
                    UpdateStatus.Text=$"Доступна версия {available} · {release.Size/1048576d:N1} МБ.";
                    return;
                }
                if (!downloadNow && _state is ({ Busy:true } or { InFlight:true }))
                {
                    UpdateStatus.Text=$"Версия {available} доступна. Загрузим после завершения генерации.";
                    return;
                }
                await DownloadRelease(http,release,check.Token);
                _stagedVersion=release.Version;
                _restartAfter=DateTime.UtcNow.AddMinutes(1);
                available=null;
            }
            ShowReadyUpdate();
        }
        catch (OperationCanceledException) when (check.IsCancellationRequested)
        {
            UpdateStatus.Text="Проверка или загрузка остановлена.";
        }
        catch (Exception)
        {
            UpdateStatus.Text=available==null ? "Не удалось проверить версию. Проверьте соединение со шлюзом." :
                $"Не удалось загрузить или проверить пакет {available}. Попробуйте ещё раз.";
        }
        finally
        {
            _checking=null;
            DownloadUpdate.Visibility=VisibleIf(available!=null);
            RestartUpdate.IsEnabled=CheckUpdate.IsEnabled=DownloadUpdate.IsEnabled=true;
            if (!_exiting && logResult) Log(UpdateStatus.Text);
        }
    }

    private void ShowReadyUpdate()
    {
        RestartUpdate.Content="Перезапустить и обновить";
        var options=Primary.Options;
        string action=_account.TemporarySession ? "После перезапуска потребуется войти заново." :
            options.ChecksEnabled && options.AutoUpdate
                ? "Перезапустите сейчас или оставьте коннектор в фоне. Дождёмся текущих ответов."
                : "Перезапустите коннектор для установки.";
        UpdateStatus.Text=$"Версия {_stagedVersion} проверена. {action}";
    }

    private bool UnsavedOptions()
    {
        var current=Primary.Options;
        if ((ServersPage.Visibility==Visibility.Visible || AppPage.Visibility==Visibility.Visible) &&
            IdleMinutesCard.IsEnabled && IdleMinutesBox.Text!=current.IdleMinutes.ToString()) return true;
        return AppPage.Visibility==Visibility.Visible &&
            (current.Theme!=_theme || current.LaunchAtLogin!=LoginStart.IsChecked ||
             current.StartHidden!=HiddenStart.IsChecked || current.HideOnClose!=CloseToTray.IsChecked ||
             current.UpdateNotifications!=UpdateNotifications.IsChecked ||
             current.AutoDiagnostics!=AutoDiagnostics.IsChecked ||
             current.AutoUpdate!=AutoUpdate.IsChecked || current.ChecksEnabled!=CheckForUpdates.IsChecked);
    }

    private bool CanRestartInBackground()
    {
        // IsVisible also goes false when the window is hidden. Retain drafts in the tray.
        bool editing=SettingsPage.Visibility==Visibility.Visible || AccountPage.Visibility==Visibility.Visible ||
            _queuedInvite!=null || UnsavedOptions();
        return Updates.CanRestartAutomatically(Primary.Options,editing,_account.TemporarySession,IsActive && IsVisible);
    }

    private async void RestartUpdateClick(object sender,RoutedEventArgs e)
    {
        if (UnsavedOptions())
        {
            UpdateStatus.Text="Сначала сохраните изменения в настройках.";
            return;
        }
        await RestartConnector(automatic:false);
    }

    private async Task RestartConnector(bool automatic)
    {
        if (_checking!=null || _preview || _exiting || _executing) return;
        _exiting=true;
        _timer.Stop();
        try
        {
            await Task.WhenAll(_refresh,_openCodeRefresh);
            var next=await Task.Run(Updates.NextExecutable);
            if (next==null && _stagedVersion!=null) throw new InvalidDataException();
            if (automatic && !CanRestartInBackground()) return;
            var executable=next ?? Environment.ProcessPath ?? throw new IOException();
            var start=new ProcessStartInfo(executable) { WorkingDirectory=Path.GetDirectoryName(executable)!,UseShellExecute=false };
            start.ArgumentList.Add("--restart");
            var connected=_workers.Where(w=>w.ConnectedOrRecovering).ToArray();
            foreach (var worker in connected) start.ArgumentList.Add("--resume="+worker.Profile);

            UpdateStatus.Text="Завершаем текущие ответы перед перезапуском…";
            IsEnabled=false;
            _poolRequest?.Cancel();
            // The normal Quit path can kill a slow worker. An update must always wait for the full response.
            _desktopWatch.Dispose();
            await Task.WhenAll(connected.Select(worker=>worker.DrainForUpdate(next!=null)));
            if (!IsVisible || WindowState==WindowState.Minimized || (automatic && !Primary.Options.UpdateNotifications))
                start.ArgumentList.Add("--tray");
            RestartAfterClose=start;
            _shutdown.Cancel();
            _canClose=true;
            Close();
        }
        catch (Exception)
        {
            _restartAfter=DateTime.UtcNow+Updates.CheckInterval;
            _stagedVersion=null;
            RestartUpdate.Content="Перезапустить коннектор";
            UpdateStatus.Text="Не удалось подготовить перезапуск. Проверьте обновления ещё раз.";
            _nextCheck=_restartAfter;
            Log(UpdateStatus.Text);
        }
        finally
        {
            if (!_canClose)
            {
                IsEnabled=true;
                _exiting=false;
                _timer.Start();
            }
        }
    }

    private async Task DownloadRelease(System.Net.Http.HttpClient http,Updates.Release release,CancellationToken ct)
    {
        UpdateDownload? transfer=null;
        var clock=Stopwatch.StartNew();
        var timer=new DispatcherTimer {Interval=TimeSpan.FromMilliseconds(500)};
        timer.Tick+=(_,_)=>{ if (transfer!=null) ShowDownload(transfer.Measure(clock.Elapsed)); };
        UpdateStatus.Text=$"Сравниваем файлы с версией {release.Version}…";
        void BeginTransfer(UpdateDownload current,bool partial)
        {
            transfer=current;
            clock.Restart();
            UpdateStatus.Text=partial ? $"Загружаем изменения {release.Version}…" : $"Загружаем полный архив {release.Version}…";
            ShowDownload(current.Measure(TimeSpan.Zero));
            timer.Start();
        }
        try
        {
            // Cleanup holds the current manifest open until it has finished checking old packages.
            await _cacheCleanup.WaitAsync(ct);
            await Updates.StageAsync(http,release,BeginTransfer,()=>
            {
                timer.Stop();
                DownloadDetails.Visibility=Visibility.Collapsed;
                UpdateStatus.Text=$"Проверяем целостность архива {release.Version}…";
            },ct);
        }
        finally
        {
            timer.Stop();
            DownloadDetails.Visibility=Visibility.Collapsed;
        }
    }

    private void ShowDownload(DownloadSample sample)
    {
        const double mb=1024*1024;
        string rate=sample.BytesPerSecond is >0 and <1048576
            ? $"{sample.BytesPerSecond/1024:N1} КБ/с" : $"{sample.BytesPerSecond/mb:N1} МБ/с";
        DownloadDetails.Visibility=Visibility.Visible;
        DownloadBar.Value=sample.Percent;
        DownloadCount.Text=$"{Math.Floor(sample.Percent)}% · {sample.Received/mb:N1} из {sample.Size/mb:N1} МБ";
        DownloadRate.Text=rate;
    }

    private void NotifyUpdate(string version)
    {
        try
        {
            _updateNotice.ShowOnce(version,()=>_tray.ShowBalloonTip(10000,
                "Shoggoth Connector · доступна версия "+version,
                "Нажмите, чтобы открыть настройки обновлений.",Forms.ToolTipIcon.Info));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            // Уведомления Windows и их история не должны блокировать загрузку пакета.
            Log("Не удалось показать или сохранить уведомление об обновлении.");
        }
    }

    private void OpenUpdateSettings(object? sender,EventArgs e)
    {
        if (_exiting) return;
        Restore();
        // Не сбрасываем черновик подключения, вход или несохранённые настройки.
        if (_executing || SettingsPage.IsVisible || (AccountPage.IsVisible && LoginPanel.IsVisible))
        {
            Notify("Доступно обновление. Откройте «Настройки» после завершения текущего действия.");
            return;
        }
        if (!AppPage.IsVisible) ShowAppSettings();
        ShowUpdates(true);
        UpdatesCard.BringIntoView();
    }
}
