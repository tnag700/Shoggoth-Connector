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
        Workspace.MaxWidth=welcome ? 510 : double.PositiveInfinity;
        OtherWays.Visibility=VisibleIf(!_account.HasSession && !Registering);
        DeviceEntry.Visibility=VisibleIf(NeedsLogin);
        Pill.Visibility=VisibleIf(!welcome && (_worker.Registered || _worker.Options.Server.Length>0 ||
            Overview.Visibility==Visibility.Visible || ServersPage.Visibility==Visibility.Visible));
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
        string gateway=_gatewayOnline switch { true=>"На связи",false=>"Нет связи",null=>"Проверка…" };
        Badge(GatewayBadge,GatewayStatus,gateway,
            _gatewayOnline switch { true=>"Green",false=>"Disconnected",null=>"Offline" },
            _gatewayOnline.HasValue ? "StatusInk" : "Muted");

        var (label,background,ink)=ServerConnection();
        Badge(Pill,StateText,label,background,ink);
        string trayStatus=_worker.Registered && _gatewayOnline!=false ? label : "Шлюз · "+gateway;
        _tray.Text=Title+" · "+trayStatus;
    }

    private (string Label,string Background,string Ink) ServerConnection()
    {
        if (_rejected) return ("Нет доступа","Warn","WarnInk");
        if (!_worker.Registered) return ("Не подключён","Offline","Muted");
        if (!_worker.IsRunning) return ("Отключён","Offline","Muted");
        if (_gatewayOnline==false) return ("Нет связи","Warn","WarnInk");
        if (_state?.Online!=true) return ("Подключение…","Waiting","WaitingInk");
        if (_state.Trust=="blocked") return ("Ждёт допуска","Waiting","WaitingInk");
        if (_state.Paused || _state.LocalPaused) return ("На паузе","Waiting","WaitingInk");
        if (_state.Busy || _state.InFlight) return ("Генерация","Soft","Accent");
        if (!_state.Accepting) return ("Не принимает","Waiting","WaitingInk");
        return ("В пуле","Soft","Accent");
    }
}
