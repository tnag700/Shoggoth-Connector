using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Forms = System.Windows.Forms;
using Drawing = System.Drawing;

namespace ShoggothConnector;

public partial class ConnectorWindow : Window
{
    private readonly Forms.NotifyIcon _tray;
    private readonly Forms.ToolStripMenuItem _toggle;
    private readonly DispatcherTimer _timer = new() { Interval=TimeSpan.FromSeconds(4) };
    private readonly Queue<string> _lines = new();
    private readonly DispatcherTimer _copyFeedback = new() { Interval=TimeSpan.FromSeconds(1.7) };
    private Uri? _enginePage;
    private ServerInfo? _server;
    private ServerSuggestion? _suggestion;
    private DeviceState? _state;
    private bool _executing, _exiting, _canClose, _rejected;
    private Task _refresh = Task.CompletedTask;
    private readonly System.Threading.CancellationTokenSource _shutdown=new();
    private readonly bool _preview;
    private DateTime _nextPresence;
    private Task _presence=Task.CompletedTask;
    private readonly Drawing.Icon _icon;
    private readonly DesktopWatch _desktopWatch;

    internal ProcessStartInfo? RestartAfterClose { get; private set; }

    internal ConnectorWindow(bool preview,bool tray,Invitation? invitation=null,string[]? resume=null,int recoveryAttempts=0)
    {
        InitializeComponent();
        _copyFeedback.Tick+=(_,_)=>ResetCopyFeedback();
        _desktopWatch=new DesktopWatch(recoveryAttempts,Log);
        Closed+=(_,_)=>_desktopWatch.Dispose();
        LoadServers();
        _queuedInvite=invitation;
        ApplyTheme(_worker.Options.Theme);
        Microsoft.Win32.SystemEvents.UserPreferenceChanged+=PreferencesChanged;
        Closed+=(_,_)=>Microsoft.Win32.SystemEvents.UserPreferenceChanged-=PreferencesChanged;
        string version=Updates.Current.ToString(3);
        Title="Shoggoth Connector v"+version;
        AppVersion.Text="Версия "+version;
        _preview=preview;
        _icon=TrayIcon.Create();
        Icon=System.Windows.Interop.Imaging.CreateBitmapSourceFromHIcon(_icon.Handle,Int32Rect.Empty,BitmapSizeOptions.FromEmptyOptions());
        var menu=new Forms.ContextMenuStrip();
        menu.Items.Add("Открыть "+Title,null,(_,_)=>Restore());
        menu.Items.Add("Открыть приглашение…",null,(_,_)=>{ Restore(); ChooseInvitation(); });
        _toggle=new Forms.ToolStripMenuItem("Приостановить приём");
        _toggle.Click+=async (_,_)=>await Pause();
        menu.Items.Add(_toggle);
        var settings=menu.Items.Add("Настройки",null,(_,_)=>{ Restore(); ShowAppSettings(); });
        menu.Opening+=(_,_)=>settings.Visible=_toggle.Visible=Sidebar.Visibility==Visibility.Visible;
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("Отключить и выйти",null,async (_,_)=>await Quit());
        _tray=new Forms.NotifyIcon {Icon=_icon,Text=Title,ContextMenuStrip=menu,Visible=!preview};
        _tray.DoubleClick+=(_,_)=>Restore();
        _tray.BalloonTipClicked+=OpenUpdateSettings;
        GatewayAddress.Text=Worker.Gateway;
        HarnessUrl.Text=Worker.HarnessUrl;
        bool hasDevice=_workers.Any(w=>w.Registered);
        SwitchPage(invitation!=null || (NeedsLogin && !preview) ? AccountPage :
            ServersPage);
        // A silent handover must not briefly take focus when WPF first creates the window.
        bool startInTray=!preview && invitation==null && (resume!=null ? tray :
            (tray || Primary.Options.StartHidden) && _workers.Any(w=>w.Registered));
        if (startInTray)
        {
            ShowActivated=false;
            ShowInTaskbar=false;
            Opacity=0;
        }
        Loaded+=async (_,_)=>{
            if (startInTray) Hide();
            _=ProbeGateway();
            await Execute(async ()=>{
                if (!preview && _account.HasSession)
                {
                    try { await RefreshAccount(); }
                    catch (Exception ex) { NotifyFailure(ex); }
                }
                // A new participant can register and use the pool without a local engine.
                if (preview || hasDevice || _worker.Options.Server.Length>0)
                {
                    try { await Inspect(); }
                    catch (Exception ex) { NotifyFailure(ex); }
                }
                await ResumeConnections(resume,recoveryAttempts>0);
                await Poll();
                await RefreshCards();
            });
            if (preview)
            {
                GatewayResponded(true);
                await Task.Delay(350);
                Capture("overview");
                SwitchPage(LogPage);
                PreviewDiagnostics();
                await Task.Delay(150);
                Capture("diagnostics");
                SwitchPage(AccountPage);
                Registration(false);
                await Task.Delay(150);
                Capture("account");
                OpenInvitation(Invitation.Decode(System.Text.Json.JsonSerializer.Serialize(new {
                    version=1,url=Worker.Gateway+"account/#join="+new string('a',43),code=new string('b',20),
                    until=DateTimeOffset.UtcNow.AddDays(1).ToUnixTimeMilliseconds()
                })));
                await Task.Delay(150);
                Capture("invite");
                Registration(false);
                SwitchPage(ServersPage);
                DrawServers();
                await Task.Delay(150);
                Capture("servers");
                SwitchPage(HarnessPage);
                await Task.Delay(150);
                Capture("harness");
                SwitchPage(OpenCodePage);
                await Task.Delay(150);
                Capture("opencode");
                await PreviewGateway();
                await PreviewRating();
                ShowConnection();
                await Task.Delay(180);
                Capture("connection");
                Advanced.IsExpanded=true;
                EditorScroll.ScrollToEnd();
                await Task.Delay(150);
                Capture("sharing");
                ShowAppSettings();
                await Task.Delay(180);
                Capture("settings");
                UpdateStatus.Text="Скачиваем обновление…";
                ShowDownload(new DownloadSample(47*1048576,80*1048576,6350000));
                ShowUpdates(true);
                UpdatesCard.BringIntoView();
                await Task.Delay(180);
                Capture("update-progress");
                DownloadDetails.Visibility=Visibility.Collapsed;
                _stagedVersion=Updates.Current.ToString(3);
                ShowReadyUpdate();
                ShowUpdates(true);
                UpdatesCard.BringIntoView();
                await Task.Delay(180);
                Capture("update-ready");
                _stagedVersion=null;
                RestartUpdate.Content="Перезапустить коннектор";
                UpdateStatus.Text="Проверка ещё не выполнялась.";
                ShowUpdates(false);
                ThemeDark.IsChecked=true;
                await Task.Delay(180);
                Capture("settings-dark");
                ThemeLight.IsChecked=true;
                await Task.Delay(180);
                Capture("settings-light");
                Hide();
                Restore();
                if(!IsVisible) throw new InvalidOperationException("Не удалось восстановить окно");
                _canClose=true;
                Close();
            }
            else if (!_exiting)
            {
                _timer.Start();
                _cacheCleanup=Task.Run(Updates.CleanAfterStartup);
                if (!await _cacheCleanup)
                    Log("Не удалось проверить кэш обновлений. Повторим при следующем запуске.");
            }
        };
        _timer.Tick+=(_,_)=>{
            _=ProbeGateway();
            if (GatewayPage.IsVisible && !_executing && !_exiting) RefreshGateway();
            if (EfficiencyPage.IsVisible && !_executing && DateTime.UtcNow>=_nextRating) RefreshRating();
            if(!_executing && !_exiting && _refresh.IsCompleted) _refresh=RefreshState();
            if (!_executing && !_exiting) CheckForUpdatesIfDue();
            // Report desktop presence even with no worker or when update checks are off.
            if (!_preview && !_exiting && _presence.IsCompleted && _account.SignedIn && DateTime.UtcNow>=_nextPresence)
            {
                _nextPresence=DateTime.UtcNow.AddSeconds(24);
                _presence=_account.SendPresence(_shutdown.Token);
            }
            if (!_executing && !_exiting && !_preview && _account.SignedIn &&
                _openCodeRefresh.IsCompleted && DateTime.UtcNow>=_nextOpenCodeRefresh)
                _openCodeRefresh=RefreshOpenCodeCapabilities();
        };
        StateChanged+=(_,_)=>{ if(WindowState==WindowState.Minimized) Hide(); };
        Closing+=ClosingWindow;
        Closed+=(_,_)=>{_timer.Stop();_copyFeedback.Stop();_tray.Visible=false;_tray.Dispose();menu.Dispose();_icon.Dispose();_account.Dispose();foreach(var w in _workers) w.Dispose();};
        RenderState();
    }

    private static Brush Paint(string hex) => (Brush)new BrushConverter().ConvertFromString(hex)!;
    private static Visibility VisibleIf(bool show) => show ? Visibility.Visible : Visibility.Collapsed;

    private void Capture(string name)
    {
        UpdateLayout();
        var bitmap=new RenderTargetBitmap((int)ActualWidth,(int)ActualHeight,96,96,PixelFormats.Pbgra32);
        bitmap.Render(this);
        var encoder=new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(bitmap));
        using var output=File.Create(Path.Combine(Path.GetTempPath(),"connector-"+name+".png"));
        encoder.Save(output);
    }

    public void Restore()
    {
        ShowActivated=true;
        ShowInTaskbar=true;
        Opacity=1;
        Show();
        WindowState=WindowState.Normal;
        Activate();
        _=ProbeGateway();
    }

    private void Log(string text)
    {
        if (_lines.Count>=120) _lines.Dequeue();
        _lines.Enqueue($"{DateTime.Now:HH:mm:ss}   {text}");
        Journal.Text=string.Join(Environment.NewLine,_lines);
        Journal.ScrollToEnd();
        if (_worker.ConnectedOrRecovering && _state?.Online!=true) Detail.Text=text;
    }

    private void NotifyFailure(Exception error)
    {
        if (error is System.Net.Http.HttpRequestException or OperationCanceledException or System.Text.Json.JsonException)
        {
            var (reason,code)=DiagnosticEvents.GatewayFailure(error);
            Notify(DiagnosticEvents.Describe(new DiagnosticEntry(0,reason,code,"unknown")));
            return;
        }
        // The user may need a local validation message. Do not copy exception text into the history.
        Notice.Visibility=Visibility.Visible;
        Message.Text=error is InvalidOperationException or ArgumentException or IOException or UnauthorizedAccessException
            ? error.Message : "Не удалось выполнить действие. Проверьте настройки и подключение.";
        LogServer(_worker,"Действие не выполнено · "+error.GetType().Name);
    }

    private void Notify(string text)
    {
        Notice.Visibility=VisibleIf(text.Length>0);
        Message.Text=text;
        if (text.Length>0 && (_lines.Count==0 || !Journal.Text.EndsWith(text))) Log(text);
    }

    private async Task RefreshState()
    {
        try
        {
            var update=_stagedVersion!=null ? "ready" : _checking!=null ?
                (DownloadDetails.Visibility==Visibility.Visible ? "downloading" : "checking") :
                Primary.Options.ChecksEnabled && Primary.Options.AutoUpdate ? "enabled" : "disabled";
            var now=DateTimeOffset.UtcNow;
            await Task.WhenAll(_workers.Select(w=>w.Supervise(now,update,Primary.Options.AutoDiagnostics)));
            await Poll();
            await RefreshCards();
            if (_account.HasSession && DateTime.UtcNow>=_nextAccountCheck) await RefreshAccount();
        }
        catch (Exception ex) { NotifyFailure(ex); }
        if (!_executing && !_exiting) RenderState();
    }

    private async Task Execute(Func<Task> action)
    {
        if(_executing || _exiting) return;
        _executing=true;
        AccountPage.IsEnabled=HarnessPage.IsEnabled=OpenCodePage.IsEnabled=ServerList.IsEnabled=BindButton.IsEnabled=false;
        Notify("");
        DiscoverButton.IsEnabled=SaveButton.IsEnabled=SaveAppButton.IsEnabled=false;
        ScanButton.IsEnabled=ConnectButton.IsEnabled=PairButton.IsEnabled=false;
        _toggle.Enabled=Available.IsEnabled=Queue.IsEnabled=false;
        try
        {
            // A user action takes precedence over the next poll. Finish a pending
            // poll first so its old state cannot overwrite the user's change.
            await _refresh;
            if (!_exiting) await action();
        }
        catch (Exception ex) { NotifyFailure(ex); }
        finally
        {
            _executing=false;
            AccountPage.IsEnabled=HarnessPage.IsEnabled=OpenCodePage.IsEnabled=ServerList.IsEnabled=BindButton.IsEnabled=true;
            SaveButton.IsEnabled=SaveAppButton.IsEnabled=true;
            DiscoverButton.IsEnabled=!string.IsNullOrWhiteSpace(ServerUrl.Text);
            if (!_exiting) RenderState();
            if (!_exiting && _queuedInvite!=null)
            {
                var file=_queuedInvite;
                _queuedInvite=null;
                OpenInvitation(file);
            }
        }
    }

    private void ResetCopyFeedback()
    {
        _copyFeedback.Stop();
        CopyIcon.Text="\uE8C8";
        Endpoint.Text=_enginePage?.OriginalString ?? "";
    }

    private void ShowEngine(string title,string? address=null)
    {
        EngineName.Text=title;
        // Only the validated local API base may go to the browser. Never append credentials.
        _enginePage=Uri.TryCreate(address,UriKind.Absolute,out var uri) && uri.Scheme is "http" or "https" &&
            uri.Host.Length>0 && uri.UserInfo.Length==0 && uri.Query.Length==0 && uri.Fragment.Length==0 ? uri : null;
        ResetCopyFeedback();
        CopyAddress.Visibility=OpenEngine.Visibility=VisibleIf(_enginePage!=null);
        CopyAddress.ToolTip="Скопировать адрес · "+Endpoint.Text;
        OpenEngine.ToolTip="Открыть в браузере · "+Endpoint.Text;
    }

    private void CopyAddressClick(object sender,RoutedEventArgs e)
    {
        if (_enginePage==null) return;
        try
        {
            Clipboard.SetText(_enginePage.OriginalString);
            CopyIcon.Text="\uE73E";
            Endpoint.Text="Скопировано";
            _copyFeedback.Stop();
            _copyFeedback.Start();
        }
        catch (ExternalException)
        {
            ResetCopyFeedback();
            Notify("Буфер обмена занят. Попробуйте скопировать адрес ещё раз.");
        }
    }

    private void OpenEngineClick(object sender,RoutedEventArgs e)
    {
        if (_enginePage==null) return;
        try
        {
            string url=_enginePage.AbsoluteUri.TrimEnd('/')+"/";
            using var browser=Process.Start(new ProcessStartInfo(url) { UseShellExecute=true });
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            Notify("Не удалось открыть браузер. Скопируйте адрес сервера и откройте его вручную.");
        }
    }

    private async Task Inspect()
    {
        _server=null;
        bool configured=_worker.Options.Server.Length>0;
        ShowEngine(configured ? "Сервер недоступен" : "Укажите адрес сервера");
        Model.Text=!configured ? "Запустите движок и нажмите «Настроить»." :
            "Проверьте, что движок запущен и доступен по сохранённому адресу.";
        ModelCount.Text=Context.Text="—";
        ServerNote.Text=_worker.Options.Description;
        ServerNote.Visibility=VisibleIf(ServerNote.Text.Length>0);
        _suggestion=null;
        var result=await _worker.Inspect();
        if (result.NeedsServer)
        {
            _suggestion=result.Suggestion;
            // An older worker can still be serving an automatically chosen endpoint.
            // A scan cannot tell which address that worker is actually using.
            if (_worker.ConnectedOrRecovering)
            {
                ShowEngine("Подключение прежней версии");
                Model.Text="После отключения выберите адрес и модели через «Настроить».";
            }
            else if (_suggestion!=null)
            {
                ShowEngine(_suggestion.Engine,_suggestion.Address);
                Model.Text="Проверьте адрес и выберите модели через «Настроить».";
                ModelCount.Text=_suggestion.Models.Length.ToString();
            }
            return;
        }
        _server=result;
        ShowEngine(result.Engine,result.Origin);
        Model.Text=string.Join(", ",result.Models);
        ModelCount.Text=result.Models.Length.ToString();
        Context.Text=result.Context.ToString("N0");
        LogServer(_worker,"Проверка движка прошла успешно");
    }

    private async Task Poll()
    {
        if (!_worker.Confirmed) { _state=null; return; }
        if (!_worker.Registered || _rejected) return;
        try
        {
            _state=await _worker.Control();
            _worker.ObserveConnection(_state.Online);
            GatewayResponded(true);
            if (Message.Text.StartsWith("Нет связи")) Notify("");
        }
        catch (UnauthorizedAccessException ex)
        {
            _worker.ObserveGatewayFailure(ex);
            _state=null;
            _rejected=true;
            GatewayResponded(true);
            if (!_preview && _worker.ConnectedOrRecovering) await _worker.Stop();
            throw;
        }
        catch (Exception ex)
        {
            _state=null;
            _worker.ObserveGatewayFailure(ex);
            GatewayResponded(false);
            Notify("Нет связи со шлюзом. Повторяем подключение.");
        }
    }

    private void RenderState()
    {
        RenderAccount();
        if (ServersPage.Visibility==Visibility.Visible) DrawServers();
        bool registered=_worker.Registered && !_rejected;
        bool running=_worker.ConnectedOrRecovering;
        bool online=running && _state?.Online==true;
        bool pending=_state?.Trust=="blocked";
        bool paused=_state is { LocalPaused:true } or { Paused:true };
        bool ready=_server is not null;
        string? loadState=_state?.LoadState ?? _worker.ModelLoadState;
        RenderConnection();
        PairBox.Visibility=VisibleIf(!registered);
        ControlBox.Visibility=VisibleIf(registered);
        StatusBox.Visibility=VisibleIf(registered);
        ConnectButton.IsEnabled=ready || running;
        ScanButton.IsEnabled=true;
        PairButton.IsEnabled=!running;
        Available.IsChecked=_state is { LocalPaused:false };
        Queue.IsChecked=_state is { NoQueue:false };
        _toggle.Enabled=Available.IsEnabled=Queue.IsEnabled=registered && _state!=null;
        _toggle.Text=_state?.LocalPaused==true ? "Возобновить приём" : "Приостановить приём";
        if (_workers.Count>1) _toggle.Text+=" · "+(_state?.Id ?? "выбранный сервер");
        Seats.Text=(_state?.Phantom ?? _server?.Queue ?? 0).ToString();
        PauseHint.Text=_state?.Paused==true?"Администратор приостановил выдачу задач.":
            _state?.LocalPaused==true?"Новые задачи не поступают. Настройка сохранена.":"На паузе текущий ответ завершится.";
        QueueHint.Text=_state?.NoQueue==true?"Ожидание отключено для этого сервера.":
            _server?.Queue==0?"Поддержка очереди не подтверждена.":"Ожидание на шлюзе. Одна генерация за раз.";
        ConnectButton.Content=running ? "Отключить от шлюза" : "Подключиться";
        ConnectButton.ToolTip=running ? "Отключить этот движок до ручного подключения, в том числе после перезапуска. Запрос может прерваться. Чтобы дождаться ответа, сначала выключите «Принимать задачи»." :
            ready ? "Разрешить шлюзу направлять запросы участников на выбранные модели. Если включена пауза, она сохранится." :
            "Запустите движок, проверьте адрес и модели через «Настроить», затем нажмите «Обновить».";
        Activity.Text=_worker.Recovering?"Восстанавливаем подключение…":!running?"Отключено от шлюза":!online?"Ожидаем подключения":pending?"Администратор должен разрешить генерацию для этого сервера.":paused?
            (_state!.InFlight?"Завершаем текущий ответ":"Новые запросы приостановлены"):
            _state is { } current && (current.InFlight || current.Busy || loadState is "loading" or "loadable" or "failed") ?
                ModelActivity.Label(loadState,current.InFlight,current.Busy) :
            loadState=="ready" ? "Готова" :
            _state!.Accepting ? "Готов принимать запросы участников шлюза" : "Ожидаем разрешения на приём запросов";
        Progress.Visibility=VisibleIf(running && !online);
        if (!running && !ready)
            Detail.Text=_worker.Options.Server.Length==0 ? "Нажмите «Настроить» и выберите адрес и модели." : "Проверьте адрес и ключ API.";
        else if (online || !running)
            Detail.Text=_state?.Id is string id ? "ID сервера · "+id : "Подключение через HTTPS";
    }

    private void Start()
    {
        if (_exiting || _server is null || _worker.ConnectedOrRecovering) return;
        EnsureUnique(_worker,_server.Origin);
        _worker.Start(_server);
        LogServer(_worker,"Запускаем коннектор…");
    }

    private async Task Pause()
    {
        if (_state is null) return;
        await Execute(async ()=>{
            if (_state is null) return;
            _state=await _worker.Control(new {localPaused=!_state.LocalPaused});
            LogServer(_worker,_state.LocalPaused?"Приём приостановлен":"Приём разрешён");
        });
    }

    private async void PauseClick(object sender,RoutedEventArgs e) => await Pause();
    private async void QueueClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        if (_state!=null) _state=await _worker.Control(new {noQueue=!_state.NoQueue});
    });
    private async void PairClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        var input=sender==DeviceEntryButton ? DeviceEntryCode : Code;
        await _worker.Pair(input.Password.Trim());
        input.Clear();
        _rejected=false;
        LogServer(_worker,"Устройство привязано");
        if (sender==DeviceEntryButton) SwitchPage(Overview);
        await Poll();
        Notify("Сервер привязан. Проверьте модели и нажмите «Подключиться».");
    });
    private async void ScanClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{await Inspect();await Poll();});
    private async void ConnectionClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        if (_worker.ConnectedOrRecovering)
        {
            if (!ConfirmStop()) return;
            await _worker.Disconnect();
            LogServer(_worker,"Подключение отключено до ручного запуска");
            if (_worker.Options.Server.Length==0) await Inspect();
        }
        else {await Inspect();Start();}
        await Poll();
    });

    private void IdleMinutesFocused(object sender,RoutedEventArgs e) =>
        IdleMinutesCard.BringIntoView();

    private void IdleMinutesEdited(object sender,TextChangedEventArgs e)
    {
        AppSaved.Text="";
        RefreshTimer();
    }

    private void ShowAppSettings()
    {
        AppSaved.Text="";
        var option=Primary.Options.Theme switch { "dark"=>ThemeDark, "light"=>ThemeLight, _=>ThemeSystem };
        option.IsChecked=true;
        ApplyTheme(Primary.Options.Theme);
        LoginStart.IsChecked=Primary.Options.LaunchAtLogin;
        HiddenStart.IsChecked=Primary.Options.StartHidden;
        CloseToTray.IsChecked=Primary.Options.HideOnClose;
        CheckForUpdates.IsChecked=Primary.Options.ChecksEnabled;
        AutoUpdate.IsChecked=Primary.Options.AutoUpdate;
        UpdateNotifications.IsChecked=Primary.Options.UpdateNotifications;
        AutoDiagnostics.IsChecked=Primary.Options.AutoDiagnostics;
        SwitchPage(AppPage);
    }

    private async void SaveAppClick(object sender,RoutedEventArgs e) => await Execute(()=>{
        var previous=Primary.Options;
        int minutes=previous.IdleMinutes;
        if (IdleMinutesCard.IsEnabled && !Settings.TryParseIdleMinutes(IdleMinutesBox.Text,out minutes))
        {
            ShowUpdates(false);
            IdleMinutesCard.BringIntoView();
            IdleMinutesBox.Focus();
            IdleMinutesBox.SelectAll();
            return Task.CompletedTask;
        }
        Primary.Configure(previous with {
            IdleMinutes=minutes,
            LaunchAtLogin=LoginStart.IsChecked==true, StartHidden=HiddenStart.IsChecked==true,
            HideOnClose=CloseToTray.IsChecked==true, AutoUpdate=AutoUpdate.IsChecked==true,
            CheckForUpdates=CheckForUpdates.IsChecked==true, Theme=_theme,
            UpdateNotifications=UpdateNotifications.IsChecked==true, AutoDiagnostics=AutoDiagnostics.IsChecked==true
        },"",false);
        if (previous.ChecksEnabled!=Primary.Options.ChecksEnabled || previous.AutoUpdate!=Primary.Options.AutoUpdate)
            UpdateScheduleChanged();
        IdleMinutesBox.Text=minutes.ToString();
        AppSaved.Text="Сохранено";
        return Task.CompletedTask;
    });

    private void ShowConnection()
    {
        var settings=_worker.Options;
        Protocol.SelectedItem=Protocol.Items.OfType<ComboBoxItem>().FirstOrDefault(i=>(string)i.Tag==settings.Protocol)
            ?? Protocol.Items[0];
        ServerUrl.Text=_suggestion?.Address ?? settings.Server;
        Description.Text=settings.Description;
        ShareHardware.IsChecked=ServerUrl.Text==settings.Server && settings.ShareHardware;
        ClearKey.IsChecked=false;
        ClearKey.Visibility=VisibleIf(_worker.HasEngineKey);
        ClearKey.IsEnabled=_worker.HasEngineKey;
        EngineKey.Clear();
        _modelNotes.Clear();
        if (settings.ModelDescriptions!=null && ServerUrl.Text==settings.Server)
            foreach (var (id,note) in settings.ModelDescriptions) _modelNotes[id]=note;
        ShowModels(_suggestion?.Models ?? settings.Models ?? [],settings.Models ?? [],
            _suggestion==null ? _worker.LoadingModel : null);
        DiscoverButton.IsEnabled=!_executing && ServerUrl.Text.Length>0;
        IdleUnload.IsChecked=IdleUnload.IsEnabled && ServerUrl.Text==settings.Server && settings.IdleUnload;
        EditorTitle.Text=settings.Server.Length==0 ? "Добавить сервер" : "Настроить сервер";
        EditorSummary.Text=_suggestion?.Engine ?? _worker.DetectedEngine;
        EditorSummary.Visibility=VisibleIf(EditorSummary.Text.Length>0);
        EditorWarning.Visibility=VisibleIf(_worker.ConnectedOrRecovering);
        RemoveServer.Visibility=VisibleIf(_worker!=Primary && !_worker.Registered && !_worker.ConnectedOrRecovering && settings.Server.Length>0);
        Advanced.IsExpanded=false;
        EditorScroll.ScrollToTop();
        Automatic.IsChecked=settings.ConnectOnLaunch;
        SwitchPage(SettingsPage);
        ServerUrl.Focus();
    }

    // Keep unsaved notes when refreshing the catalogue, never transfer them to a different address.
    private readonly Dictionary<string,string> _modelNotes=new(StringComparer.Ordinal);

    private string? _loadingModel;

    private void RefreshUnloadOption()
    {
        bool supported=ModelList.CanManage(_loadingModel,SelectedModels(),ApiMode);
        IdleUnload.IsEnabled=supported;
        if (!supported) IdleUnload.IsChecked=false;
        UnloadTip.Text=supported
            ? $"Через {Primary.Options.IdleMinutes} мин простоя. Следующий запрос загрузит модель."
            : "Выгрузка и запуск по запросу доступны только для Basalt с одной моделью и API управления. Обновите список для проверки.";
    }

    private void ShowModels(string[] ids,string[] selected,string? loadingModel=null)
    {
        _loadingModel=loadingModel;
        Choices.Children.Clear();
        foreach (var id in ids)
        {
            var row=new DockPanel { Margin=new Thickness(0,8,2,2) };
            var box=new CheckBox { Style=(Style)FindResource("Toggle"),
                ToolTip="После подключения отмеченные модели будут доступны участникам шлюза. Можно выбрать от 1 до 16 моделей.",
                Tag=id, IsChecked=selected.Contains(id) || ids.Length==1 };
            System.Windows.Automation.AutomationProperties.SetName(box,id);
            DockPanel.SetDock(box,Dock.Right);
            row.Children.Add(box);
            row.Children.Add(new TextBlock { Text=id,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,0,10,0) });
            Choices.Children.Add(row);
            var note=new TextBox { MaxLength=200, Text=_modelNotes.GetValueOrDefault(id,""),
                ToolTip="Здесь укажите специализацию и ограничения только этой модели. До 200 знаков. Подсказку может увидеть внешняя модель директора.",
                Margin=new Thickness(0,4,4,6) };
            var description=new Expander { Header="Описание для участников",Content=note,FontSize=12,
                Visibility=VisibleIf(box.IsChecked==true) };
            description.SetResourceReference(ForegroundProperty,"Muted");
            System.Windows.Automation.AutomationProperties.SetName(note,"Описание модели "+id);
            note.TextChanged+=(_,_)=>_modelNotes[id]=note.Text;
            box.Checked+=(_,_)=>{ description.Visibility=Visibility.Visible; RefreshUnloadOption(); };
            box.Unchecked+=(_,_)=>{ description.Visibility=Visibility.Collapsed; RefreshUnloadOption(); };
            Choices.Children.Add(description);
        }
        RefreshUnloadOption();
        ModelHint.Text=ids.Length>0 ? "Отметьте модели для общего доступа. У них один слот и общая очередь." :
            "Укажите адрес и получите список доступных моделей.";
    }

    private string[] SelectedModels() => Choices.Children.OfType<DockPanel>().SelectMany(row=>row.Children.OfType<CheckBox>())
        .Where(box => box.IsChecked==true).Select(box => (string)box.Tag).ToArray();

    private void ServerChanged(object sender,RoutedEventArgs e)
    {
        if (!IsLoaded) return;
        if (sender==ServerUrl)
        {
            _modelNotes.Clear();
            if (ShareHardware!=null) ShareHardware.IsChecked=false;
            if (IdleUnload!=null) IdleUnload.IsChecked=false;
        }
        ShowModels([],[]);
        DiscoverButton.IsEnabled=!_executing && !string.IsNullOrWhiteSpace(ServerUrl.Text);
    }

    private string ApiMode => (Protocol.SelectedItem as ComboBoxItem)?.Tag as string ?? "auto";

    private async Task Discover()
    {
        var address=ServerUrl.Text.Trim();
        if (address.Length==0) throw new ArgumentException("Введите адрес сервера.");
        var selected=address==_worker.Options.Server ? _worker.Options.Models ?? [] : Array.Empty<string>();
        var draft=SelectedModels();
        if (draft.Length>0) selected=draft;
        ModelHint.Text="Запрашиваем список моделей…";
        Protocol.IsEnabled=ServerUrl.IsEnabled=EngineKey.IsEnabled=ClearKey.IsEnabled=false;
        try
        {
            var result=await _worker.Discover(address,EngineKey.Password.Trim(),ClearKey.IsChecked==true,ApiMode);
            ShowModels(result.Models,selected,result.LoadingModel);
            ModelHint.Text=result.Protocol+" · "+ModelHint.Text;
        }
        catch
        {
            ShowModels([],[]);
            throw;
        }
        finally
        {
            Protocol.IsEnabled=ServerUrl.IsEnabled=EngineKey.IsEnabled=true;
            ClearKey.IsEnabled=_worker.HasEngineKey;
        }
    }

    private async void DiscoverClick(object sender,RoutedEventArgs e) => await Execute(Discover);

    private async void SaveClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        string address=ServerUrl.Text.Trim();
        if (address.Length==0 && _worker!=Primary) throw new ArgumentException("Для дополнительного сервера укажите адрес.");
        EnsureUnique(_worker,address);
        if (address.Length>0 && Choices.Children.Count==0) await Discover();
        var ids=address.Length>0 ? SelectedModels() : Array.Empty<string>();
        if (address.Length>0 && ids.Length is <1 or >16)
            throw new ArgumentException("Выберите от 1 до 16 моделей для публикации.");
        var current=_worker.Options;
        string description=Description.Text.Trim();
        var notes=ids.Where(id=>!string.IsNullOrWhiteSpace(_modelNotes.GetValueOrDefault(id)))
            .ToDictionary(id=>id,id=>_modelNotes[id].Trim(),StringComparer.Ordinal);
        if (notes.Values.Append(description).Any(s=>s.Length>200 || s.Any(c=>char.IsControl(c) || c is '\u2028' or '\u2029')))
            throw new ArgumentException("Описания должны быть в одну строку, до 200 знаков.");
        bool idleUnload=IdleUnload.IsChecked==true && ModelList.CanManage(_loadingModel,ids,ApiMode);
        bool changed=idleUnload!=current.IdleUnload || ApiMode!=current.Protocol || address!=current.Server || !ids.SequenceEqual(current.Models ?? []) ||
            EngineKey.Password.Length>0 || ClearKey.IsChecked==true;
        if(changed && _worker.ConnectedOrRecovering) throw new InvalidOperationException("Сначала отключите сервер кнопкой питания в разделе «Мои серверы».");
        var next=current with { Port=0, Model="", ConnectOnLaunch=Automatic.IsChecked==true,
            Server=address, Models=ids, Description=description, Protocol=ApiMode,
            ShareHardware=ShareHardware.IsChecked==true, IdleUnload=idleUnload,
            ModelDescriptions=notes.Count==0 ? null : notes };
        string password=EngineKey.Password.Trim();
        bool clear=ClearKey.IsChecked==true;
        if (changed && idleUnload)
            await _worker.Discover(address,password,clear,next.Protocol,ids[0]);
        if (changed) _worker.RequireConfirmation();
        _worker.Configure(next,password,clear);
        ServerNote.Text=description;
        ServerNote.Visibility=VisibleIf(description.Length>0);
        EngineKey.Clear();
        SwitchPage(ServersPage);
        LogServer(_worker,"Настройки сохранены");
        if (changed || _server==null) await Inspect();
        if (address.Length>0 && !_worker.Registered && _account.SignedIn && !_rejected)
        {
            await _worker.Attach(_account);
            await Poll();
        }
    });
    private void SettingsClick(object sender,RoutedEventArgs e) => ShowAppSettings();
    private void EditConnectionClick(object sender,RoutedEventArgs e) => ShowConnection();
    private DiagnosticEntry[] _diagnostics=[];
    private string? _diagnosticDevice;

    private void LogClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        SwitchPage(LogPage);
        DiagnosticServer.Items.Clear();
        foreach (var worker in _workers)
            DiagnosticServer.Items.Add(new ComboBoxItem { Tag=worker, Content=KnownAddress(worker) ?? "Основной сервер" });
        DiagnosticServer.SelectedIndex=_workers.IndexOf(_worker);
        DiagnosticServer.Visibility=VisibleIf(_workers.Count>1);
    }

    private Worker ReportServer => (DiagnosticServer.SelectedItem as ComboBoxItem)?.Tag as Worker ?? _worker;

    private void DiagnosticServerChanged(object sender,SelectionChangedEventArgs e)
    {
        if (DiagnosticServer.SelectedItem!=null) PreviewDiagnostics();
    }

    private void ReloadLogClick(object sender,RoutedEventArgs e)
    {
        if (!_executing) PreviewDiagnostics();
    }

    private static string DescribeEvent(DiagnosticEntry entry)
    {
        string action=DiagnosticEvents.Describe(entry);
        string update=entry.Update switch
        {
            "enabled"=>"включено", "disabled"=>"выключено", "ready"=>"готово", "checking"=>"проверка",
            "downloading"=>"загрузка", "installing"=>"установка", _=>"нет данных"
        };
        var time=DateTimeOffset.FromUnixTimeMilliseconds(entry.Time).ToLocalTime();
        return $"{time:dd.MM HH:mm:ss} · {action} · обновление {update}";
    }

    private void PreviewDiagnostics()
    {
        AutoDiagnosticStatus.Text=Primary.Options.AutoDiagnostics
            ? "Автоотчёты после сбоя включены. Изменить можно в настройках приложения."
            : "Автоотчёты выключены. Журнал можно отправить вручную.";
        UploadLog.IsEnabled=false;
        DiagnosticPreview.Clear();
        DiagnosticStatus.Text="";
        try
        {
            _diagnosticDevice=ReportServer.DeviceId;
            DiagnosticTarget.Text=_diagnosticDevice==null ? "Привяжите сервер в разделе «Мои серверы»." :
                $"Подключение {_diagnosticDevice} · коннектор {Updates.Current.ToString(3)}";
            _diagnostics=ReportServer.DiagnosticEntries();
            DiagnosticPreview.Text=string.Join(Environment.NewLine,_diagnostics.Reverse().Select(DescribeEvent));
            DiagnosticStatus.Text=_diagnostics.Length==0 ? "Событий пока нет." : $"Событий для отправки — {_diagnostics.Length}.";
            UploadLog.IsEnabled=_diagnosticDevice!=null && _diagnostics.Length>0;
        }
        catch (Exception) { DiagnosticStatus.Text="Не удалось прочитать локальный журнал."; }
    }

    private async void UploadLogClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        if (_diagnosticDevice==null || _diagnosticDevice!=ReportServer.DeviceId)
        {
            PreviewDiagnostics();
            return;
        }
        DiagnosticServer.IsEnabled=UploadLog.IsEnabled=false;
        DiagnosticStatus.Text="Отправляем журнал…";
        try
        {
            await ReportServer.UploadDiagnostics(_diagnostics);
            DiagnosticStatus.Text=$"Передано событий — {_diagnostics.Length}. Администратор увидит их в карточке устройства.";
        }
        catch (Exception)
        {
            DiagnosticStatus.Text="Не удалось отправить журнал. Обновите список и проверьте соединение и привязку.";
            UploadLog.IsEnabled=true;
        }
        finally { DiagnosticServer.IsEnabled=true; }
    });
    private void TrayClick(object sender,RoutedEventArgs e) => Hide();
    private void ClosingWindow(object? sender,CancelEventArgs e)
    {
        if(_canClose || e.Cancel) return;
        e.Cancel=true;
        if(_exiting) return;
        if(Primary.Options.HideOnClose) Hide();
        else Dispatcher.InvokeAsync(async ()=>await Quit());
    }

    private async Task Quit()
    {
        if(_exiting) return;
        _exiting=true;
        _desktopWatch.Dispose();
        _poolRequest?.Cancel();
        _timer.Stop();
        _shutdown.Cancel();
        try
        {
            await _refresh;
            while (_executing) await Task.Delay(50);
            await Task.WhenAll(_workers.Select(w=>w.Stop()));
            _canClose=true;
            Close();
        }
        catch (Exception ex) { _exiting=false; Restore(); NotifyFailure(ex); _timer.Start(); }
    }
}
