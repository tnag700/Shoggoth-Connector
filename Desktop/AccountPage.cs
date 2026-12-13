using System;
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
    private string? _invitation;
    private bool Registering => InvitePanel.Visibility==Visibility.Visible;

    private void Registration(bool register)
    {
        InvitePanel.Visibility=VisibleIf(register);
        LoginHeading.Text=register ? "Создать аккаунт" : "Войти в Shoggoth";
        LoginHint.Text=register ? "Вставьте ссылку или выберите файл .shoggoth и введите код из отдельного сообщения."
            : "Войдите, чтобы привязать этот компьютер и управлять своими серверами.";
        ChangeLogin.Content=register ? "Уже есть аккаунт" : "У меня есть приглашение";
        SubmitAccount.Content=register ? "Создать аккаунт" : "Войти";
        MemberPassword.Clear();
        InviteCode.Clear();
        if (!register) { InviteLink.Clear(); _invitation=null; }
    }

    private void ToggleRegistration(object sender,RoutedEventArgs e) => Registration(!Registering);

    public void ActivateInvitation()
    {
        Restore();
        try
        {
            string pending=Vault.Load("incoming-invite");
            if (pending.Length==0) return;
            Vault.Store("incoming-invite","");
            _invitation=pending;
            OpenInvitation();
        }
        catch (Exception) { Notify("Приглашение не открыто. Выберите файл в разделе «Аккаунт»."); }
    }

    private void OpenInvitation()
    {
        if (_invitation==null) return;
        SwitchPage(AccountPage);
        if (_account.HasSession)
        {
            Notify("Вы уже вошли. Для регистрации другого аккаунта сначала выйдите.");
            return;
        }
        Registration(true);
        InviteLink.Text=_invitation;
        InviteCode.Focus();
    }

    private void OpenInviteClick(object sender,RoutedEventArgs e)
    {
        var dialog=new Microsoft.Win32.OpenFileDialog { Filter="Приглашение Shoggoth|*.shoggoth" };
        if (dialog.ShowDialog(this)!=true) return;
        try { _invitation=Invitation.Read(dialog.FileName); OpenInvitation(); Notify(""); }
        catch (Exception) { Notify("Проверьте файл приглашения. Можно также вставить ссылку."); }
    }

    private void AssociateClick(object sender,RoutedEventArgs e)
    {
        try { Invitation.Register(); Notify("Файлы .shoggoth открываются в коннекторе для текущего пользователя Windows."); }
        catch (Exception ex) { Notify(ex.Message); }
    }

    private void RenderAccount()
    {
        RenderHarness();
        LoginPanel.Visibility=VisibleIf(!_account.HasSession);
        MemberPanel.Visibility=VisibleIf(_account.HasSession);
        Identity.Text=_account.SignedIn ? _account.Name : "Проверяем вход…";
        BindButton.Content=_account.SignedIn ? "Привязать к "+_account.Name : "Войти в аккаунт";
        BindTitle.Text=_rejected ? "Доступ отозван. Привяжите сервер заново." : "Привязать этот сервер";
    }

    private TextBlock Hint(string text) => new() {Text=text, Style=(Style)FindResource("Hint")};

    private DockPanel AccountRow(string title,string subtitle,string? action=null,Func<Task>? click=null)
    {
        var row=new DockPanel { Margin=new Thickness(0,14,0,2) };
        if (click!=null)
        {
            var button=new Button { Content=action, Margin=new Thickness(10,0,0,0),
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
            MemberDevices.Children.Add(AccountRow(title,description,"Отвязать",async ()=>{
                if (MessageBox.Show(this,"Отозвать доступ сервера "+device.Id+"? Активная генерация прервётся.",
                    "Отвязать сервер",MessageBoxButton.YesNo,MessageBoxImage.Warning)!=MessageBoxResult.Yes) return;
                await _account.Revoke(device.Id);
                if (local!=null)
                {
                    if (local.IsRunning) await local.Stop();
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
                AccountRow(title,"До "+until,"Завершить",async ()=>{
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
        string? link=Registering ? Invitation.Parse(InviteLink.Text) : null;
        string? code=Registering ? InviteCode.Password.Trim().ToLowerInvariant() : null;
        try { await _account.SignIn(MemberName.Text,MemberPassword.Password,Remember.IsChecked==true,link,code); }
        finally { MemberPassword.Clear(); }
        Registration(false);
        await RefreshAccount();
        if (_returnToGateway) { SwitchPage(GatewayPage); return; }
        if (_returnToHarness) { SwitchPage(HarnessPage); return; }
        if (_worker.NeedsAddress) { ShowSettings(); return; }
        if (!_worker.Registered) await _worker.Attach(_account);
        SwitchPage(Overview);
        await Poll();
        if (_server==null || _server.Origin.Length==0) ShowSettings();
    });

    private async void BindClick(object sender,RoutedEventArgs e)
    {
        if (!_account.SignedIn) { AccountClick(sender,e); return; }
        await Execute(async ()=>{
            if (_rejected && !_worker.IsRunning) _worker.ForgetDevice();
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
        MemberPassword.Clear();
        RenderAccount();
        if (_invitation!=null) OpenInvitation();
    });
}
