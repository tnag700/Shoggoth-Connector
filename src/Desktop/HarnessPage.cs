using System.Runtime.InteropServices;
using System.Windows;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private bool _returnToHarness;

    private void RenderHarness()
    {
        bool signedIn=_account.SignedIn;
        HarnessLogin.Visibility=VisibleIf(!signedIn);
        HarnessLogin.Content=_account.HasSession ? "Проверить вход" : "Войти в аккаунт";
        CopyHarnessKey.Visibility=VisibleIf(signedIn);
        RevokeHarnessKey.Visibility=VisibleIf(signedIn && _account.HasHarnessKey);
        HarnessIdentity.Text=signedIn
            ? "Аккаунт "+_account.Name+" · Один личный ключ для всех ваших ПК. Не передавайте его другим."
            : "Войдите в аккаунт шлюза. Для получения ключа не нужно подключать свой сервер.";
    }

    private async void HarnessClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        SwitchPage(HarnessPage);
        HarnessFeedback.Text="";
        if (_account.HasSession) await Execute(RefreshAccount);
    }

    private async void HarnessLoginClick(object sender,RoutedEventArgs e)
    {
        if (_account.HasSession)
        {
            await Execute(RefreshAccount);
            return;
        }
        SwitchPage(AccountPage);
        _returnToHarness=true;
        MemberName.Focus();
    }

    private async void CopyHarnessKeyClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        HarnessFeedback.Text="";
        var key=await _account.GetHarnessKey();
        if (!_exiting) CopyHarnessValue(key,"Ключ скопирован. Вставьте его в поле «Ключ харнеса».");
    });

    private async void RevokeHarnessKeyClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        if (MessageBox.Show(this,"Shoggoth и OpenCode на всех ваших ПК потеряют доступ к новым запросам через шлюз. "+
            "Чтобы вернуть доступ, замените ключ в Shoggoth и заново подключите OpenCode.",
            "Отозвать ключ харнеса?",MessageBoxButton.YesNo,MessageBoxImage.Warning,MessageBoxResult.No)!=MessageBoxResult.Yes) return;
        HarnessFeedback.Text="";
        await _account.RevokeHarnessKey();
        OpenCodeStatus.Text="Ключ отозван. Подключите OpenCode заново.";
        OpenCodeModels.Text="";
        HarnessFeedback.Text="Ключ отозван. При копировании вы получите новый.";
    });

    private void CopyHarnessUrlClick(object sender,RoutedEventArgs e) =>
        CopyHarnessValue(Worker.HarnessUrl,"URL скопирован");

    private void CopyHarnessValue(string value,string confirmation)
    {
        try
        {
            Clipboard.SetText(value);
            HarnessFeedback.Text=confirmation;
        }
        catch (ExternalException)
        {
            HarnessFeedback.Text="Буфер обмена занят. Повторите копирование.";
        }
    }
}
