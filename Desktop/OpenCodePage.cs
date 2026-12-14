using System;
using System.IO;
using System.Linq;
using System.Windows;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private DateTime _nextOpenCodeRefresh;
    private System.Threading.Tasks.Task _openCodeRefresh=System.Threading.Tasks.Task.CompletedTask;

    private async System.Threading.Tasks.Task RefreshOpenCodeCapabilities()
    {
        _nextOpenCodeRefresh=DateTime.UtcNow.AddMinutes(1);
        try
        {
            bool changed=await OpenCodeConfig.ForUser().RefreshCapabilities(_account,Primary.Options.OpenCodeOwners,_shutdown.Token);
            if (changed && !_executing)
                OpenCodeStatus.Text="Возможности подключённых моделей обновлены. Перезапустите OpenCode.";
        }
        catch (OperationCanceledException) { }
        catch (Exception)
        {
            if (!_executing && OpenCodePage.IsVisible)
                OpenCodeStatus.Text="Не удалось обновить возможности автоматически. Повторим через минуту.";
        }
    }

    private bool _returnToOpenCode;
    private bool? _openCodeSignedIn;

    private void OpenCodeClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        SwitchPage(OpenCodePage);
        RenderOpenCode();
    }

    private void RenderOpenCode()
    {
        bool signedIn=_account.SignedIn || _preview;
        if (_openCodeSignedIn==signedIn && signedIn) return;
        _openCodeSignedIn=signedIn;
        OpenCodeOwners.Visibility=VisibleIf(signedIn);
        OpenCodeOwners.IsChecked=Primary.Options.OpenCodeOwners;
        if (signedIn)
        {
            OpenCodeConnect.Content="Подключить Киберколхоз к OpenCode";
            OpenCodeStatus.Text="";
            return;
        }
        OpenCodeStatus.Text="Войдите в аккаунт шлюза, чтобы подключить модели.";
        OpenCodeConnect.Content=_account.HasSession ? "Проверить вход" : "Войти в аккаунт";
        OpenCodeModels.Text="";
    }

    private async void OpenCodeConnectClick(object sender,RoutedEventArgs e)
    {
        if (_executing || _preview) return;
        if (!_account.HasSession)
        {
            SwitchPage(AccountPage);
            _returnToOpenCode=true;
            MemberName.Focus();
            return;
        }
        await Execute(async ()=>{
            if (!_account.SignedIn)
            {
                await RefreshAccount();
                return;
            }
            OpenCodeStatus.Text="Получаем список моделей…";
            OpenCodeModels.Text="";
            try
            {
                bool includeOwners=OpenCodeOwners.IsChecked==true;
                var models=await OpenCodeConfig.ForUser().Connect(_account,_shutdown.Token,includeOwners);
                OpenCodeConnect.Content="Обновить модели и ключ";
                string summary=includeOwners
                    ? $"Моделей с ником — {models.Length}  ·  Владельцев — {models.Select(m=>m.Id.Split('~')[1]).Distinct().Count()}"
                    : $"Моделей общего пула — {models.Length}";
                OpenCodeStatus.Text=$"Готово  ·  {summary}. Перезапустите OpenCode.";
                OpenCodeModels.Text=string.Join("\n",models.Take(6).Select(m=>OpenCodeConfig.ModelName(m.Id)+"  ·  "+m.ContextLabel));
                if (models.Length>6) OpenCodeModels.Text+="\nЕщё "+(models.Length-6)+" в списке OpenCode";
                if (includeOwners!=Primary.Options.OpenCodeOwners)
                {
                    try { Primary.Configure(Primary.Options with {OpenCodeOwners=includeOwners},"",false); }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        OpenCodeStatus.Text+=" Список обновлён, но запомнить флажок не удалось.";
                    }
                }
            }
            catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException or InvalidOperationException)
            {
                OpenCodeStatus.Text=ex.Message;
            }
            catch
            {
                OpenCodeStatus.Text="Не удалось подключиться. Проверьте связь со шлюзом и повторите.";
                throw;
            }
        });
    }
}
