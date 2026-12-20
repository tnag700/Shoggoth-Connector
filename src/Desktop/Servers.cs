using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private readonly List<Worker> _workers = [];
    private Worker _worker = null!;
    private Worker Primary => _workers[0];

    private void LoadServers()
    {
        AddWorker(new Worker());
        _worker=Primary;
        var folder=Path.Combine(Vault.Root,"servers");
        if (!Directory.Exists(folder)) return;
        foreach (var directory in Directory.EnumerateDirectories(folder))
        {
            string id=Path.GetFileName(directory);
            if (Guid.TryParseExact(id,"N",out _) && File.Exists(Path.Combine(directory,"ui.json")))
                AddWorker(new Worker(id));
        }
    }

    private void AddWorker(Worker worker)
    {
        _workers.Add(worker);
        worker.ConnectionChanged+=_desktopWatch.Track;
        worker.Log+=line=>Dispatcher.InvokeAsync(()=>LogServer(worker,line));
    }

    private void LogServer(Worker worker,string text)
    {
        string? device=StateOf(worker)?.Id;
        if (device==null)
        {
            try { device=worker.DeviceId; }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.Cryptography.CryptographicException)
            {
                // A missing local key must not hide an error or interrupt the UI.
            }
        }
        Log((device ?? (worker==Primary ? "Основной сервер" : worker.Profile[..6]))+" · "+text);
    }

    private static string CanonicalAddress(string address)
    {
        string value=address.Trim().TrimEnd('/');
        if (int.TryParse(value,out int port)) value="http://127.0.0.1:"+port;
        if (!value.Contains("://")) value="http://"+value;
        if (!Uri.TryCreate(value,UriKind.Absolute,out var uri)) return value;
        string host=uri.IsLoopback ? "127.0.0.1" : uri.IdnHost;
        string path=uri.AbsolutePath.TrimEnd('/');
        if (path.EndsWith("/v1",StringComparison.Ordinal)) path=path[..^3];
        return $"{uri.Scheme}://{host}:{uri.Port}{path}";
    }

    private static string? KnownAddress(Worker worker) =>
        worker.Options.Server.Length>0 ? worker.Options.Server : worker.ActiveAddress;

    private void EnsureUnique(Worker target,string address)
    {
        if (address.Length==0) return;
        var key=CanonicalAddress(address);
        foreach (var other in _workers.Where(w=>w!=target))
        {
            string? otherAddress=KnownAddress(other);
            if (!string.IsNullOrEmpty(otherAddress) && key==CanonicalAddress(otherAddress))
                throw new InvalidOperationException("Этот адрес уже добавлен. Выберите несколько моделей в одном подключении.");
        }
    }

    private async Task ResumeConnections(string[]? resume,bool recovered)
    {
        foreach (var worker in _workers)
        {
            if (_exiting || _preview) return;
            // An update must neither republish a manually stopped server nor drop a manual connection.
            bool connect=resume==null ? worker.Options.ConnectOnLaunch : resume.Contains(worker.Profile);
            if (!worker.Registered || !worker.Confirmed || worker.ConnectedOrRecovering || !connect) continue;
            try
            {
                var server=worker==_worker ? _server : await worker.Inspect();
                if (server==null || server.NeedsServer || string.IsNullOrEmpty(server.Origin)) continue;
                EnsureUnique(worker,server.Origin);
                if (!_exiting) worker.Start(server,recovered);
            }
            catch (Exception ex) { LogServer(worker,"Автоподключение пропущено · "+ex.GetType().Name); }
        }
    }

    private async Task SelectServer(Worker worker,bool configure)
    {
        FocusWorker(worker);
        ShowEngine("Ищем сервер…");
        _server=null;
        _suggestion=null;
        if (configure || worker.NeedsAddress) { ShowConnection(); return; }
        SwitchPage(Overview);
        await Poll();
        await Inspect();
    }

    private void CancelServerClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        Notify("");
        if (_worker!=Primary && !_worker.Registered && _worker.Options.Server.Length==0)
            RemoveDraft();
        SwitchPage(ServersPage);
    }

    private void RemoveDraft()
    {
        var removed=_worker;
        FocusWorker(Primary);
        _otherStates.Remove(removed);
        _denied.Remove(removed);
        _speeds.Remove(removed);
        _workers.Remove(removed);
        removed.Dispose();
    }

    private async void RemoveServerClick(object sender,RoutedEventArgs e) => await Execute(()=>{
        if (_worker!=Primary && !_worker.Registered && !_worker.ConnectedOrRecovering &&
            MessageBox.Show(this,"Удалить локальные настройки этого сервера?","Удаление",
                MessageBoxButton.YesNo,MessageBoxImage.Question)==MessageBoxResult.Yes)
        {
            _worker.RemoveLocal();
            RemoveDraft();
            SwitchPage(ServersPage);
        }
        return Task.CompletedTask;
    });

    private void ServersClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        SwitchPage(ServersPage);
    }

    private async void FindServersClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        Notify("Ищем локальные серверы без ключа API…");
        var found=await Primary.Scan();
        SearchResults.Children.Clear();
        int added=0;
        foreach (var server in found)
        {
            var key=CanonicalAddress(server.Address);
            if (_workers.Any(w=>KnownAddress(w) is string address && CanonicalAddress(address)==key)) continue;
            added++;
            SearchResults.Children.Add(AccountRow(server.Engine,server.Address+" · "+string.Join(", ",server.Models),
                "Настроить","Проверить найденный адрес и выбрать модели для общего доступа.",()=>{
                    AddServer(server);
                    return Task.CompletedTask;
                }));
        }
        Notify(added==0 ? "Новых серверов без ключа не найдено. Адрес и ключ можно ввести вручную." :
            "Найдено новых серверов — "+added+". Выберите нужный в конце списка.");
    });

    private async void AddServerClick(object sender,RoutedEventArgs e) => await Execute(()=>{
        AddServer(null);
        return Task.CompletedTask;
    });

    private void AddServer(ServerSuggestion? server)
    {
        if (!_account.SignedIn) { SwitchPage(AccountPage); Notify("Войдите, чтобы добавить сервер."); return; }
        var worker=_workers.FirstOrDefault(w=>w.Options.Server.Length==0 && !w.IsRunning);
        if (worker==null)
        {
            if (_workers.Count>=16) { Notify("Достигнут лимит в 16 серверов."); return; }
            worker=new Worker(Guid.NewGuid().ToString("N"));
            AddWorker(worker);
        }
        FocusWorker(worker);
        SearchResults.Children.Clear();
        ShowEngine("Ищем сервер…");
        _server=null;
        _suggestion=server;

        ShowConnection();
        ServerUrl.Focus();
    }
}
