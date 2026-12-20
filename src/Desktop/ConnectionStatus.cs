using System;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private bool? _gatewayOnline;
    private bool _probing;
    private DateTime _nextProbe;
    private int _connectionRevision;

    // A previously paired device can run without a saved member session.
    private bool NeedsLogin => !_account.HasSession && !_workers.Any(w=>w.Registered);

    private void RenderNavigation()
    {
        bool welcome=Registering || (NeedsLogin && (!_preview || AccountPage.Visibility==Visibility.Visible));
        Sidebar.Visibility=Heading.Visibility=VisibleIf(!welcome);
        LoginBrand.Visibility=VisibleIf(welcome);
        EfficiencyNav.Visibility=VisibleIf(_preview || _account.HasSession);
        Workspace.MaxWidth=welcome ? 510 : double.PositiveInfinity;
        OtherWays.Visibility=VisibleIf(!_account.HasSession && !Registering);
        DeviceEntry.Visibility=VisibleIf(NeedsLogin);
        Pill.Visibility=VisibleIf(!welcome && (_worker.Registered || _worker.Options.Server.Length>0 ||
            Overview.Visibility==Visibility.Visible || ServersPage.Visibility==Visibility.Visible));
        RefreshHelp();
    }

    private void GatewayResponded(bool online)
    {
        _connectionRevision++;
        _gatewayOnline=online;
        _nextProbe=DateTime.UtcNow.AddSeconds(online ? 20 : 4);
        RenderConnection();
    }

    // Active devices already poll /worker/control. Only probe when the visible window lacks that signal.
    private async Task ProbeGateway()
    {
        if (_preview || _exiting || _probing || !IsVisible || DateTime.UtcNow<_nextProbe ||
            (_worker.Registered && !_rejected)) return;
        _probing=true;
        int revision=_connectionRevision;
        bool online;
        try { online=await Primary.IsGatewayOnline(_shutdown.Token); }
        catch (Exception ex) when (ex is HttpRequestException or JsonException or OperationCanceledException)
        {
            online=false;
        }
        finally { _probing=false; }
        // A login, pool update or device poll may have finished while the health check was pending.
        if (!_exiting && revision==_connectionRevision) GatewayResponded(online);
    }

    private static void Badge(Border container,TextBlock text,string label,string background,string ink)
    {
        container.SetResourceReference(Border.BackgroundProperty,background);
        container.SetResourceReference(TextElement.ForegroundProperty,ink);
        text.Text="●  "+label;
    }

    private void RenderConnection()
    {
        var (gateway,hint)=_gatewayOnline switch {
            true=>("На связи","Шлюз отвечает. Чтобы использовать модели участников, достаточно войти в аккаунт. Предоставлять собственную модель необязательно."),
            false=>("Нет связи","Шлюз не ответил. Проверьте подключение к интернету. Коннектор повторит проверку сам."),
            null=>("Проверка…","Проверяем связь со шлюзом. Запускать свой движок для этого не нужно.")
        };
        GatewayBadge.ToolTip=hint;
        Badge(GatewayBadge,GatewayStatus,gateway,
            _gatewayOnline switch { true=>"Green",false=>"Disconnected",null=>"Offline" },
            _gatewayOnline.HasValue ? "StatusInk" : "Muted");

        var (label,background,ink,tip)=ServerConnection();
        Pill.ToolTip=tip;
        Badge(Pill,StateText,label,background,ink);
        RefreshHelp();
        string trayStatus=_worker.Registered && _gatewayOnline!=false ? label : "Шлюз · "+gateway;
        _tray.Text=Title+" · "+trayStatus;
    }

    private (string Label,string Background,string Ink,string Tip) ServerConnection()
    {
        if (_rejected) return ("Нет доступа","Warn","WarnInk",
            "Шлюз отклонил ключ устройства. В «Обзоре» привяжите подключение заново.");
        if (!_worker.Registered) return ("Не подключён","Offline","Muted",
            "Чтобы делиться моделями, привяжите подключение в «Обзоре». Для работы с чужими моделями достаточно войти в аккаунт.");
        if (_worker.Recovering) return ("Восстановление","Warn","WarnInk",
            "Рабочий процесс завершился. Следующую попытку можно отменить кнопкой «Отключить от шлюза».");
        if (!_worker.IsRunning) return ("Отключён","Offline","Muted",
            "Шлюз не отправляет сюда запросы. Запустите движок и нажмите «Подключиться» в «Обзоре».");
        if (_gatewayOnline==false) return ("Нет связи","Warn","WarnInk",
            "Пока нет ответа шлюза, нельзя проверить доступность вашего сервера для участников.");
        if (_state?.Online!=true) return ("Подключение…","Waiting","WaitingInk",
            "Ждём подтверждения от шлюза. Если статус не меняется, проверьте журнал в разделе «События».");
        if (_state.Trust=="blocked") return ("Ждёт допуска","Waiting","WaitingInk",
            "Администратор шлюза должен разрешить этому серверу принимать запросы. ID сервера указан в «Обзоре».");
        if (_state.Paused) return ("На паузе","Waiting","WaitingInk",
            "Администратор приостановил выдачу задач. Обратитесь к нему, чтобы снять ограничение.");
        if (_state.LocalPaused) return ("На паузе","Waiting","WaitingInk",
            "Шлюз не выдаёт новых задач. Чтобы снова получать запросы участников, включите «Принимать задачи» в «Обзоре».");
        if (_worker.ModelStatus is string status && status is "Выгружена" or "Загружается")
            return (status,"Waiting","WaitingInk","Задание будет передано только после проверки готовности модели.");
        if (_worker.ModelStatus is string problem && problem.StartsWith("Ошибка",StringComparison.Ordinal))
            return ("Ошибка модели","Warn","WarnInk",problem);
        if (_state.Busy || _state.InFlight) return ("Генерация","Soft","Accent",
            "Сервер обрабатывает запрос. Чтобы закончить ответ и не получать новых задач, выключите «Принимать задачи».");
        if (!_state.Accepting) return ("Не принимает","Waiting","WaitingInk",
            "Подключение установлено, но шлюз пока не выдаёт задач. Проверьте «Обзор» и последние события.");
        return ("В пуле","Soft","Accent",
            "Ваш сервер свободен. Шлюз может направить запросы других участников на выбранные вами модели.");
    }
}
