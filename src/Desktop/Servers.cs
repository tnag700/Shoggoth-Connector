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
        worker.Log+=line=>Dispatcher.InvokeAsync(()=>Log((worker==Primary ? "" : worker.Profile[..6]+" · ")+line));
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
            catch (Exception ex) { Log("Автоподключение пропущено. "+ex.Message); }
        }
    }

    private async Task SelectServer(Worker worker,bool configure)
    {
        _worker=worker;
        ShowEngine("Ищем сервер…");
        _rejected=false;
        _server=null;
        _state=null;
        _suggestion=null;
        if (configure || worker.NeedsAddress) { ShowConnection(); return; }
        SwitchPage(Overview);
        await Poll();
        await Inspect();
    }

    private void DrawServers()
    {
        ServerList.Children.Clear();
        foreach (var worker in _workers)
        {
            var options=worker.Options;
            string address=KnownAddress(worker) ?? (worker==Primary ? "Основной сервер · адрес не выбран" : "Новый сервер");
            string state=worker.Recovering ? "Восстанавливаем подключение" : worker.ConnectedOrRecovering ? "Коннектор запущен" : worker.Registered ? "Отключён" : "Нужна привязка";
            var models=options.Models is {Length:>0} ? options.Models : worker.DetectedModels;
            var body=new StackPanel();
            body.Children.Add(AccountRow(address,state+(worker==_worker ? " · Выбран" : ""),"Открыть",
                "Перейти к этому подключению и его переключателям приёма задач и очереди.",()=>SelectServer(worker,false)));
            if (models.Length>0) body.Children.Add(Hint(string.Join(", ",models)));
            if (!string.IsNullOrWhiteSpace(options.Description)) body.Children.Add(Hint(options.Description));
            var buttons=new WrapPanel { Margin=new Thickness(0,12,0,0) };
            void Add(string label,string hint,Func<Task> action)
            {
                var button=new Button { Content=label, ToolTip=hint, Padding=new Thickness(12,6,12,6), Margin=new Thickness(0,0,8,4) };
                button.Click+=async (_,_)=>await Execute(action);
                buttons.Children.Add(button);
            }
            Add("Настроить","Изменить параметры и описания этого подключения.",()=>SelectServer(worker,true));
            if (worker.ConnectedOrRecovering)
                Add("Отключить от шлюза","Автоподключение приостановится до ручного запуска. Запрос на этом сервере может прерваться. Другие подключения продолжат работу.",
                    async ()=>{await worker.Disconnect(); if (worker==_worker) _state=null; DrawServers();});
            else
            {
                if (worker.Registered && options.Server.Length>0)
                    Add("Подключить","Предоставить выбранные модели участникам через шлюз.",
                        async ()=>{await SelectServer(worker,false); if (!_rejected) Start();});
                else if (!worker.Registered && worker!=Primary)
                    Add("Удалить","Удалить настройки подключения с этого ПК. Движок и файлы моделей останутся.",async ()=>{
                        if (MessageBox.Show(this,"Удалить локальные настройки этого сервера?","Удаление",
                            MessageBoxButton.YesNo,MessageBoxImage.Question)!=MessageBoxResult.Yes) return;
                        worker.RemoveLocal();
                        _workers.Remove(worker);
                        worker.Dispose();
                        if (_worker==worker) await SelectServer(Primary,false);
                        else DrawServers();
                    });
            }
            body.Children.Add(buttons);
            ServerList.Children.Add(new Border { Style=(Style)FindResource("Card"),Child=body });
        }
    }

    private void ServersClick(object sender,RoutedEventArgs e)
    {
        if (_executing) return;
        SwitchPage(ServersPage);
        DrawServers();
    }

    private async void FindServersClick(object sender,RoutedEventArgs e) => await Execute(async ()=>{
        Notify("Ищем локальные серверы без ключа API…");
        var found=await Primary.Scan();
        DrawServers();
        int added=0;
        foreach (var server in found)
        {
            var key=CanonicalAddress(server.Address);
            if (_workers.Any(w=>KnownAddress(w) is string address && CanonicalAddress(address)==key)) continue;
            added++;
            ServerList.Children.Add(AccountRow(server.Engine,server.Address+" · "+string.Join(", ",server.Models),
                "Настроить","Проверить найденный адрес и выбрать модели для общего доступа.",()=>{
                    AddServer(server);
                    return Task.CompletedTask;
                }));
        }
        Notify(added==0 ? "Новых серверов без ключа не найдено. Адрес и ключ можно ввести вручную." :
            "Найдено новых серверов — "+added+". Выберите нужный в конце списка.");
    });

    private void AddServerClick(object sender,RoutedEventArgs e)
    {
        if (!_executing) AddServer(null);
    }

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
        _worker=worker;
        ShowEngine("Ищем сервер…");
        _server=null;
        _suggestion=server;
        _rejected=false;
        _state=null;
        ShowConnection();
        ServerUrl.Focus();
    }
}
