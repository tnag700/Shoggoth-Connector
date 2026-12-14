using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private readonly Account _account = new();
    private DateTime _nextAccountCheck;
    private Invitation? _invitation, _queuedInvite;
    private bool Registering => InvitePanel.Visibility==Visibility.Visible;

    private void Registration(bool register,Invitation? file=null)
    {
        _invitation=file;
        InvitePanel.Visibility=VisibleIf(register);
        OtherWays.IsExpanded=false;
        DeviceEntryCode.Clear();
        RenderNavigation();
        PageScroll.ScrollToTop();
        InviteStart.Visibility=VisibleIf(!register && !_account.HasSession);
        ChangeLogin.Visibility=VisibleIf(register);
        PendingInvite.Visibility=Visibility.Collapsed;
        LoginHeading.Text=register ? "Регистрация на шлюзе" : "Войти в аккаунт";
        LoginLabel.Text=register ? "Логин · 3–32 знака, латиница, цифры, дефис или подчёркивание" : "Логин";
        SubmitAccount.Content=register ? "Создать аккаунт" : "Войти";
        MemberPassword.Clear();
        InviteCode.Clear();
        InviteLink.Clear();
        if (!register) return;

        LinkEntry.Visibility=VisibleIf(file==null);
        CodeEntry.Visibility=VisibleIf(file?.Code==null);
        ReplaceInvite.Content=file==null ? "Открыть файл" : "Другой файл";
        ReplaceInvite.Visibility=VisibleIf(file?.Code==null || file.Until<=DateTimeOffset.UtcNow);
        if (file==null)
        {
            InviteStatus.Text="Приглашение из двух сообщений";
            InviteHint.Text="Вставьте обе части, полученные от администратора.";
            InviteLink.Focus();
        }
        else if (file.Code==null)
        {
            InviteStatus.Text="Ссылка загружена из старого файла";
            InviteHint.Text="Введите код из отдельного сообщения или попросите новый файл со встроенным кодом.";
            InviteCode.Focus();
        }
        else
        {
            bool expired=file.Until<=DateTimeOffset.UtcNow;
            InviteStatus.Text=expired ? "По часам компьютера срок приглашения истёк" : "Приглашение загружено";
            InviteHint.Text=expired ? "Проверьте время на компьютере или попросите новый файл." :
                "Ссылка и код в файле · до "+file.Until?.LocalDateTime.ToString("g");
            MemberName.Focus();
        }
    }

    private void ManualClick(object sender,RoutedEventArgs e)
    {
        Notify("");
        Registration(true);
    }

    private void BackToLoginClick(object sender,RoutedEventArgs e)
    {
        Notify("");
        Registration(false);
        PageScroll.ScrollToTop();
    }

    public void ActivateInvitation()
    {
        Restore();
        try
        {
            string pending=Vault.Load("incoming-invite");
            if (pending.Length==0) return;
            Vault.Store("incoming-invite","");
            OpenInvitation(Invitation.Decode(pending));
        }
        catch (Exception) { Notify("Приглашение не открыто. Выберите файл в разделе «Аккаунт»."); }
    }

    private void OpenInvitation(Invitation file)
    {
        // A second instance can deliver a file while a login or startup check is in flight.
        if (_executing) { _queuedInvite=file; return; }
        Notify("");
        SwitchPage(AccountPage);
        Welcome.Visibility=Visibility.Collapsed;
        if (_account.HasSession)
        {
            _invitation=file;
            PendingInvite.Visibility=Visibility.Visible;
            return;
        }
        Registration(true,file);
    }

    private void OpenInviteClick(object sender,RoutedEventArgs e) => ChooseInvitation();

    private void ChooseInvitation()
    {
        var dialog=new Microsoft.Win32.OpenFileDialog { Filter="Приглашение Shoggoth|*.shoggoth" };
        if (dialog.ShowDialog(this)==true) ImportInvitation(dialog.FileName);
    }

    private void ImportInvitation(string path)
    {
        try { OpenInvitation(Invitation.Read(path)); }
        catch (Exception ex)
        {
            Notify(ex is ArgumentException or InvalidDataException ? ex.Message :
                "Не удалось открыть приглашение. Сохраните файл .shoggoth на этом компьютере.");
        }
    }

    private static string? DroppedInvite(DragEventArgs e) =>
        e.Data.GetData(DataFormats.FileDrop) is string[] { Length:1 } files &&
        files[0].EndsWith(".shoggoth",StringComparison.OrdinalIgnoreCase) ? files[0] : null;

    private void InviteDragOver(object sender,DragEventArgs e)
    {
        if (!e.Data.GetDataPresent(DataFormats.FileDrop)) return;
        e.Handled=true;
        e.Effects=DroppedInvite(e)==null ? DragDropEffects.None : DragDropEffects.Copy;
    }

    private void InviteDrop(object sender,DragEventArgs e)
    {
        if (!e.Data.GetDataPresent(DataFormats.FileDrop)) return;
        e.Handled=true;
        if (DroppedInvite(e) is string path) ImportInvitation(path);
        else Notify("Выберите один файл .shoggoth.");
    }

    private void RenderAccount()
    {
        if (!_preview && NeedsLogin && AccountPage.Visibility!=Visibility.Visible) SwitchPage(AccountPage);
        else RenderNavigation();
        RenderHarness();
        RenderOpenCode();
        InviteStart.Visibility=VisibleIf(!_account.HasSession && !Registering);
        if (!_account.HasSession) Welcome.Visibility=Visibility.Collapsed;
        LoginPanel.Visibility=VisibleIf(!_account.HasSession);
        MemberPanel.Visibility=VisibleIf(_account.HasSession);
        Identity.Text=_account.SignedIn ? _account.Name : "Проверяем вход…";
        BindButton.Content=_account.SignedIn ? "Привязать к "+_account.Name : "Войти в аккаунт";
        BindTitle.Text=_rejected ? "Доступ отозван. Привяжите сервер заново." : "Привязать этот сервер";
    }

    private TextBlock Hint(string text) => new() {Text=text, Style=(Style)FindResource("Hint")};

    private DockPanel AccountRow(string title,string subtitle,string? action=null,string? hint=null,Func<Task>? click=null)
    {
        var row=new DockPanel { Margin=new Thickness(0,14,0,2) };
        if (click!=null)
        {
            var button=new Button { Content=action, ToolTip=hint, Margin=new Thickness(10,0,0,0),
                Padding=new Thickness(10,6,10,6), VerticalAlignment=VerticalAlignment.Center };
            DockPanel.SetDock(button,Dock.Right);
            button.Click+=async (_,_)=>await Execute(click);
            row.Children.Add(button);
        }
        var body=new StackPanel();
        body.Children.Add(new TextBlock { Text=title,TextWrapping=TextWrapping.Wrap,FontWeight=FontWeights.SemiBold });
        if (subtitle.Length>0) body.Children.Add(Hint(subtitle));
        row.Children.Add(body);
        return row;
    }

    private async Task RefreshAccount()
    {
        _nextAccountCheck=DateTime.UtcNow.AddMinutes(2);
        if (!_account.HasSession) return;
        var snapshot=await _account.Refresh();
        GatewayResponded(true);
        _nextAccountCheck=DateTime.UtcNow.AddHours(12);
        MemberDevices.Children.Clear();
        MemberSessions.Children.Clear();
        if (snapshot.Devices.Length==0) MemberDevices.Children.Add(Hint("Серверов пока нет."));
        foreach (var device in snapshot.Devices)
        {
            var local=_workers.FirstOrDefault(w=>w.DeviceId==device.Id);
            string state=!device.Online ? "Офлайн" : device.Trust=="blocked" ? "Ждёт допуска" :
                !device.Accepting ? "Пауза" : device.Busy ? "Занят" : "Свободен";
            string title=device.Alias.Length>0 ? device.Alias : device.Info?.Model ?? device.Id;
            string description=state+" · "+device.Id+(local!=null ? " · Этот ПК" : "");
            MemberDevices.Children.Add(AccountRow(title,description,"Отвязать",
                "Отвязка прервёт активную генерацию. Для перерыва выключите «Принимать задачи» в «Обзоре».",async ()=>{
                if (MessageBox.Show(this,"Отозвать доступ сервера "+device.Id+"? Активная генерация прервётся.",
                    "Отвязать сервер",MessageBoxButton.YesNo,MessageBoxImage.Warning)!=MessageBoxResult.Yes) return;
                await _account.Revoke(device.Id);
                if (local!=null)
                {
                    if (local.ConnectedOrRecovering) await local.Stop();
                    local.ForgetDevice();
                    if (local==_worker) { _state=null; _rejected=false; }
                }
                await RefreshAccount();
            }));
        }
        foreach (var session in snapshot.Sessions ?? [])
        {
            string date=DateTimeOffset.FromUnixTimeMilliseconds(session.Created).LocalDateTime.ToString("g");
            string until=DateTimeOffset.FromUnixTimeMilliseconds(session.Until).LocalDateTime.ToString("g");
            string title=(session.Current ? "Этот сеанс" : "Вход "+session.Id[..6])+" · "+date;
            MemberSessions.Children.Add(session.Current ? AccountRow(title,"До "+until) :
                AccountRow(title,"До "+until,"Завершить",
                    "На том устройстве потребуется снова войти в аккаунт. Привязанные движки продолжат работу.",async ()=>{
                    await _account.EndSession(session.Id);
                    await RefreshAccount();
                }));
        }
        if (MemberSessions.Children.Count==0) MemberSessions.Children.Add(Hint("Нет сохранённых сеансов."));
        RenderAccount();
    }

    private async void AccountClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        SwitchPage(AccountPage);
        await Execute(RefreshAccount);
    }

    private void PasswordKey(object sender,KeyEventArgs e)
    {
        if (e.Key==Key.Enter) SignInClick(sender,e);
    }

    private async void SignInClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        bool creating=Registering;
        string? link=creating ? _invitation?.Link ?? Invitation.Parse(InviteLink.Text) : null;
        string? code=creating ? _invitation?.Code ?? InviteCode.Password.Trim().ToLowerInvariant() : null;
        SubmitAccount.Content=creating ? "Создаём аккаунт…" : "Входим…";
        try { await _account.SignIn(MemberName.Text,MemberPassword.Password,Remember.IsChecked==true,link,code); }
        finally
        {
            SubmitAccount.Content=creating ? "Создать аккаунт" : "Войти";
            if (!creating || _account.HasSession) MemberPassword.Clear();
        }
        GatewayResponded(true);
        Registration(false);
        RenderAccount();
        if (creating)
        {
            SwitchPage(AccountPage);
            WelcomeTitle.Text="Аккаунт создан. Вы вошли как "+_account.Name;
            Welcome.Visibility=Visibility.Visible;
            await RefreshAccount();
            return;
        }
        await RefreshAccount();
        if (_returnToGateway) { SwitchPage(GatewayPage); return; }
        if (_returnToHarness) { SwitchPage(HarnessPage); return; }
        if (_returnToOpenCode) { SwitchPage(OpenCodePage); return; }
        if (!_worker.Registered && _worker.Options.Server.Length==0) { SwitchPage(GatewayPage); return; }
        if (!_worker.Registered) await _worker.Attach(_account);
        SwitchPage(Overview);
        await Poll();
        if (_server==null || _server.Origin.Length==0) ShowConnection();
    });

    private async void BindClick(object sender,RoutedEventArgs e)
    {
        if (!_account.SignedIn) { AccountClick(sender,e); return; }
        await Execute(async ()=>{
            if (_rejected && !_worker.ConnectedOrRecovering) _worker.ForgetDevice();
            await _worker.Attach(_account);
            _rejected=false;
            await Poll();
        });
    }

    private async void LogOutClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        try { await _account.Logout(); }
        catch (Exception) { Notify("Вход удалён на компьютере. Подтвердить завершение сеанса на шлюзе не удалось."); }
        MemberDevices.Children.Clear();
        MemberSessions.Children.Clear();
        MemberName.Clear();
        MemberPassword.Clear();
        RenderAccount();
        if (_invitation!=null) OpenInvitation(_invitation);
    });
}
