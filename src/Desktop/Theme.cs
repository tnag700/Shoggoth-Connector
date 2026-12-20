using System;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private string _theme = "system";
    private bool? _dark;

    private static bool WindowsIsDark()
    {
        try
        {
            return Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                "AppsUseLightTheme", 1) is 0;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or System.IO.IOException or System.Security.SecurityException)
        {
            return false;
        }
    }

    private void PreferencesChanged(object sender, UserPreferenceChangedEventArgs e)
    {
        Dispatcher.InvokeAsync(() => {
            if (!_exiting && _theme=="system") ApplyTheme("system");
        });
    }

    private void ThemeChanged(object sender, RoutedEventArgs e)
    {
        if (sender is RadioButton { Tag:string theme }) ApplyTheme(theme);
    }

    private void ApplyTheme(string theme)
    {
        _theme=theme;
        bool dark=theme=="dark" || (theme=="system" && WindowsIsDark());
        if (_dark==dark) return;
        _dark=dark;
        ThemeShortcut.Content=dark ? "\uE706" : "\uE708";
        Set("Blue","#4265A8","#A2BEFF");
        Set("BlueSoft","#ECF1FF","#243454");
        Set("Violet","#8855BF","#D4A2FF");
        Set("VioletSoft","#F3ECFC","#382B50");
        // WPF's native controls and title bar follow this flag. The app ships with its own .NET 10 runtime.
#pragma warning disable WPF0001
        ThemeMode=dark ? ThemeMode.Dark : ThemeMode.Light;
#pragma warning restore WPF0001
        void Set(string key,string day,string night) => Resources[key]=Paint(dark ? night : day);
        Set("CanvasBrush","#F4F6F8","#101820");
        Set("SurfaceBrush","#FFFFFF","#19242E");
        Set("Field","#F6F9FA","#101B24");
        Set("Ink","#14253D","#E6F0F6");
        Set("Muted","#576C86","#A9BDCA");
        Set("Line","#DFE6EF","#354958");
        Set("Soft","#E1F4F0","#153D38");
        Set("DeclaredInk","#245D9A","#97C6FF");
        Set("Accent","#067568","#72DEBF");
        Set("Warn","#FFF0E0","#432E22");
        Set("WarnInk","#84451E","#FFCE9E");
        Set("Waiting","#FFF0D3","#403423");
        Set("WaitingInk","#855313","#FFD38F");
        Set("Offline","#E3ECEF","#273A48");
    }
}
