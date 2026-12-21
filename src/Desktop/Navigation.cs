using System;
using System.Linq;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Threading.Tasks;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private void SwitchPage(StackPanel page)
    {
        if (page!=AccountPage) _returnToHarness=_returnToGateway=_returnToOpenCode=false;
        if (page!=HarnessPage) HarnessFeedback.Text="";
        if (page!=AppPage) ApplyTheme(Primary.Options.Theme);
        bool edit=page==SettingsPage;
        if (!edit && Editor.IsVisible) EngineKey.Clear();
        Shell.IsEnabled=!edit;
        Editor.Visibility=SettingsPage.Visibility=VisibleIf(edit);
        if (edit) page=ServersPage;
        else PageScroll.ScrollToTop();

        foreach (var panel in new[]{Overview,ServersPage,GatewayPage,EfficiencyPage,HarnessPage,OpenCodePage,AccountPage,LogPage,AppPage})
            panel.Visibility=VisibleIf(page==panel);

        bool gateway=page==GatewayPage || page==EfficiencyPage;
        bool integrations=page==HarnessPage || page==OpenCodePage;
        bool settings=page==AppPage;
        var section=gateway ? GatewayNav : integrations ? HarnessNav : settings ? SettingsNav :
            page==AccountPage ? AccountNav : page==LogPage ? LogNav : ServersNav;
        foreach (var button in new[]{ServersNav,GatewayNav,HarnessNav,LogNav,SettingsNav,AccountNav})
        {
            button.SetResourceReference(BackgroundProperty,button==section ? "Soft" : "SurfaceBrush");
            button.SetResourceReference(ForegroundProperty,button==section ? "Accent" : "Muted");
        }

        Heading.Text=page==Overview ? "Обзор сервера" : section==ServersNav ? "Мои серверы" :
            gateway ? "Шлюз" : integrations ? "Интеграции" : settings ? "Настройки" :
            page==AccountPage ? "Аккаунт" : "События";
        Subtitle.Text=gateway ? "Модели участников и статистика обмена" :
            integrations ? "Подключите приложения к моделям шлюза" : settings ? "Параметры приложения" :
            page==LogPage ? "Журнал этого запуска и отчёты о подключениях" : "";
        Subtitle.Visibility=VisibleIf(page==ServersPage || Subtitle.Text.Length>0);
        AddActions.Visibility=VisibleIf(page==ServersPage);
        Tabs.Visibility=VisibleIf(gateway || integrations || settings);
        ModelsTab.Visibility=QueueTab.Visibility=VisibleIf(gateway);
        HarnessTab.Visibility=OpenCodeNav.Visibility=VisibleIf(integrations);
        GeneralTab.Visibility=UpdatesTab.Visibility=VisibleIf(settings);
        if (page==GatewayPage) SetQueueTab(false);
        if (page==EfficiencyPage) HighlightTab(EfficiencyNav);
        if (integrations) HighlightTab(page==HarnessPage ? HarnessTab : OpenCodeNav);
        if (settings) ShowUpdates(false);
        if (page==ServersPage || settings)
        {
            var host=settings ? SettingsTimer : HomeTimer;
            if (host.Content==null)
            {
                (settings ? HomeTimer : SettingsTimer).Content=null;
                host.Content=IdleMinutesCard;
            }
            if (!edit && !SaveTimer.IsVisible) IdleMinutesBox.Text=Primary.Options.IdleMinutes.ToString();
            RefreshTimer();
        }
        if (page==ServersPage) DrawServers();
        RenderNavigation();
    }

    private void HighlightTab(Button selected)
    {
        foreach (var button in new[]{ModelsTab,QueueTab,EfficiencyNav,HarnessTab,OpenCodeNav,GeneralTab,UpdatesTab})
        {
            button.SetResourceReference(ForegroundProperty,button==selected ? "Accent" : "Muted");
            button.SetResourceReference(BorderBrushProperty,button==selected ? "Accent" : "CanvasBrush");
        }
        PageScroll.ScrollToTop();
    }

    private void ShowUpdates(bool updates)
    {
        GeneralSettings.Visibility=VisibleIf(!updates);
        UpdatesCard.Visibility=VisibleIf(updates);
        HighlightTab(updates ? UpdatesTab : GeneralTab);
    }

    private void GeneralTabClick(object sender,RoutedEventArgs e) => ShowUpdates(false);
    private void UpdatesTabClick(object sender,RoutedEventArgs e) => ShowUpdates(true);

    private void SetQueueTab(bool queue)
    {
        ModelsPanel.Visibility=PoolDetails.Visibility=VisibleIf(!queue);
        QueuePanel.Visibility=VisibleIf(queue);
        HighlightTab(queue ? QueueTab : ModelsTab);
    }

    private void ShowGateway(bool queue)
    {
        SwitchPage(GatewayPage);
        SetQueueTab(queue);
    }

    private void QueueTabClick(object sender,RoutedEventArgs e)
    {
        if (!_executing) ShowGateway(true);
    }

    private PoolServer[] _poolServers=[];

    private void PoolDetailsClick(object sender,RoutedEventArgs e) => FilterPool();
    private void SearchChanged(object sender,TextChangedEventArgs e) => FilterPool();

    private void FilterPool()
    {
        bool details=PoolDetails.IsChecked==true;
        string search=ModelSearch.Text.Trim();
        bool Match(string value) => value.Contains(search,StringComparison.OrdinalIgnoreCase);
        var localStates=_workers.Where(w=>w.IsRunning && StateOf(w)!=null)
            .ToDictionary(w=>StateOf(w)!.Id,w=>w.ModelLoadState);
        var servers=_poolServers.Where(s=>Match(s.OwnerLabel) || s.Models.Any(m=>Match(m.Id)))
            .Select(s=>s.IsLocal ? s with {LocalLoadState=localStates.GetValueOrDefault(s.Id)} : s).ToArray();
        PoolServers.ItemsSource=details ? servers : null;
        ModelRows.ItemsSource=servers.SelectMany(s=>s.Models.Where(m=>Match(s.OwnerLabel) || Match(m.Id))
            .Select(m=>new { Model=m, Server=s, Owner=s.IsLocal ? "Вы" : s.OwnerLabel })).ToArray();
        CompactPool.Visibility=VisibleIf(!details && servers.Length>0);
        PoolServers.Visibility=PoolExtras.Visibility=VisibleIf(details);
        PoolEmpty.Visibility=VisibleIf(servers.Length==0);
        PoolEmpty.Text=_poolServers.Length==0 ? "Сейчас никто не делится моделями." : "Ничего не найдено. Измените запрос.";
    }

    private async void ToggleThemeClick(object sender,RoutedEventArgs e)
    {
        string theme=_dark==true ? "light" : "dark";
        if (AppPage.IsVisible || _preview)
        {
            (theme=="dark" ? ThemeDark : ThemeLight).IsChecked=true;
            ApplyTheme(theme);
            return;
        }
        await Execute(()=>{
            Primary.Configure(Primary.Options with {Theme=theme},"",false);
            ApplyTheme(theme);
            return Task.CompletedTask;
        });
    }

    private void RefreshTimer()
    {
        int supported=_workers.Count(w=>w.CanManageModel);
        IdleMinutesCard.IsEnabled=supported>0;
        if (supported==0)
        {
            SaveTimer.Visibility=IdleMinutesError.Visibility=Visibility.Collapsed;
            IdleMinutesHint.Visibility=Visibility.Visible;
            IdleMinutesHint.Text="Таймер доступен только для Basalt с поддержкой выгрузки и запуска по запросу.";
            return;
        }
        bool valid=Settings.TryParseIdleMinutes(IdleMinutesBox.Text,out int minutes);
        IdleMinutesHint.Visibility=VisibleIf(valid);
        IdleMinutesError.Visibility=VisibleIf(!valid);
        SaveTimer.Visibility=VisibleIf(ServersPage.Visibility==Visibility.Visible && valid && Primary.Options.IdleMinutes!=minutes);
        int enabled=_workers.Count(w=>w.CanManageModel && w.Options.IdleUnload);
        IdleMinutesHint.Text=enabled==0 ? "Общий таймер · включите выгрузку в настройках сервера" :
            $"Общий таймер · включена на {enabled} из {supported} серверов Basalt";
    }

    private void TimerKeyDown(object sender,KeyEventArgs e)
    {
        if (e.Key!=Key.Enter || !SaveTimer.IsVisible) return;
        SaveTimerClick(sender,e);
        e.Handled=true;
    }

    private async void SaveTimerClick(object sender,RoutedEventArgs e) => await Execute(()=>{
        if (IdleMinutesCard.IsEnabled && Settings.TryParseIdleMinutes(IdleMinutesBox.Text,out int minutes))
        {
            Primary.Configure(Primary.Options with {IdleMinutes=minutes},"",false);
            RefreshTimer();
            Log("Общий таймер простоя · "+minutes+" мин");
        }
        return Task.CompletedTask;
    });
}
