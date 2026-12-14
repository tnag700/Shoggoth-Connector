using System;
using System.IO;
using System.Linq;
using System.Windows;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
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
                int pinned=models.Count(m=>m.Id.Contains('~'));
                int owners=models.Where(m=>m.Id.Contains('~')).Select(m=>m.Id.Split('~')[1]).Distinct().Count();
                string details=includeOwners ? $"  ·  Владельцев — {owners}  ·  Персональных вариантов — {pinned}" : "";
                OpenCodeStatus.Text=$"Готово  ·  Моделей в пуле — {models.Length-pinned}"+details+". Перезапустите OpenCode.";
                OpenCodeModels.Text=string.Join("\n",models.Take(6).Select(m=>OpenCodeConfig.ModelName(m.Id,pinned>0)+"  ·  "+m.ContextLabel));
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
