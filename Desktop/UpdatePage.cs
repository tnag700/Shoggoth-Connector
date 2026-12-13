using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using Forms = System.Windows.Forms;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private readonly UpdateNotice _updateNotice=new(Path.Combine(Vault.Root,"updates"));
    private DateTime _nextCheck;
    private CancellationTokenSource? _checking;
    private string? _stagedVersion;

    private Worker? UpdateDevice => _workers.FirstOrDefault(w=>w.Registered && (w!=_worker || !_rejected));

    private void CheckForUpdatesIfDue()
    {
        if (_checking!=null || !Primary.Options.ChecksEnabled || DateTime.UtcNow<_nextCheck) return;
        if (_account.HasSession || UpdateDevice!=null) _=CheckUpdates();
    }

    private void UpdateScheduleChanged()
    {
        _nextCheck=DateTime.MinValue;
        _checking?.Cancel();
    }

    private async void CheckClick(object sender,RoutedEventArgs e) => await CheckUpdates();
    private async void DownloadUpdateClick(object sender,RoutedEventArgs e) => await CheckUpdates(downloadNow:true);

    private async Task CheckUpdates(bool downloadNow=false)
    {
        if (_checking!=null || _preview || _exiting) return;
        using var check=CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token);
        _checking=check;
        CheckUpdate.IsEnabled=DownloadUpdate.IsEnabled=false;
        UpdateStatus.Text="Проверяем обновления…";
        string? available=null;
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
            _nextCheck=DateTime.UtcNow.AddHours(12);
            if (release==null)
            {
                UpdateStatus.Text=$"Установлена последняя версия {Updates.Current.ToString(3)}. Проверено в {DateTime.Now:t}.";
                return;
            }

            var options=Primary.Options;
            if (options.ChecksEnabled) NotifyUpdate(release.Version);
            if (_stagedVersion!=release.Version)
            {
                available=release.Version;
                bool autoDownload=options.ChecksEnabled && options.AutoUpdate;
                if (!downloadNow && !autoDownload)
                {
                    UpdateStatus.Text=$"Доступна версия {available} · {release.Size/1048576d:N1} МБ.";
                    return;
                }
                if (!downloadNow && _state is { Busy:true } or { InFlight:true })
                {
                    UpdateStatus.Text=$"Версия {available} доступна. Загрузим после завершения генерации.";
                    _nextCheck=DateTime.UtcNow.AddMinutes(1);
                    return;
                }
                UpdateStatus.Text=$"Загружаем версию {available}…";
                await Updates.StageAsync(http,release,check.Token);
                _stagedVersion=release.Version;
                available=null;
            }
            UpdateStatus.Text=$"Версия {_stagedVersion} готова. Установится при следующем запуске.";
        }
        catch (OperationCanceledException) when (check.IsCancellationRequested)
        {
            UpdateStatus.Text="Проверка или загрузка остановлена.";
        }
        catch (Exception)
        {
            UpdateStatus.Text=available==null ? "Не удалось проверить версию. Проверьте соединение со шлюзом." :
                $"Не удалось загрузить или проверить пакет {available}. Попробуйте ещё раз.";
            _nextCheck=DateTime.UtcNow.AddMinutes(30);
        }
        finally
        {
            _checking=null;
            DownloadUpdate.Visibility=VisibleIf(available!=null);
            CheckUpdate.IsEnabled=DownloadUpdate.IsEnabled=true;
            if (!_exiting) Log(UpdateStatus.Text);
        }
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
        UpdatesCard.BringIntoView();
    }
}
