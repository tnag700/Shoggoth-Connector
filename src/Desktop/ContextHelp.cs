using System.Windows;
using System.Windows.Automation;
using System.Windows.Input;

namespace ShoggothConnector;

public partial class ConnectorWindow
{
    private void HelpClick(object sender,RoutedEventArgs e) => ToggleHelp();

    private void HelpKeyDown(object sender,KeyEventArgs e)
    {
        if (Editor.IsVisible && (e.Key==Key.Escape || e.Key==Key.F1))
        {
            if (e.Key==Key.Escape) CancelServerClick(sender,e);
            else Notify(PageHelp());
            e.Handled=true;
            return;
        }
        bool close=e.Key==Key.Escape && HelpPanel.IsVisible;
        if (e.Key!=Key.F1 && !close) return;
        if (!e.IsRepeat) ToggleHelp();
        e.Handled=true;
    }

    private void ToggleHelp()
    {
        bool show=HelpPanel.Visibility!=Visibility.Visible;
        HelpPanel.Visibility=VisibleIf(show);
        HelpButton.Content=show ? "×" : "?";
        HelpButton.ToolTip=show ? "Скрыть подсказку · Esc" : "Подсказка для этого раздела · F1";
        AutomationProperties.SetName(HelpButton,show ? "Скрыть подсказку" : "Показать подсказку для раздела");
        RefreshHelp();
    }

    // Справка остаётся открытой при переходах и следует за состоянием выбранного подключения.
    private void RefreshHelp()
    {
        if (HelpPanel.Visibility!=Visibility.Visible) return;
        string text=PageHelp();
        if (HelpBody.Text!=text) HelpBody.Text=text;
    }

    private string PageHelp()
    {
        if (Overview.Visibility==Visibility.Visible)
        {
            var status=ServerConnection();
            return "«Шлюз» показывает связь с сервисом. Индикатор справа относится к выбранному подключению. "+status.Tip;
        }
        if (SettingsPage.Visibility==Visibility.Visible)
            return "Укажите адрес запущенного движка, нажмите «Получить модели» и отметьте нужные. Чтобы изменить подключение или разрешить выгрузку, сначала отключитесь в обзоре сервера. Общее время простоя задаётся в настройках приложения.";
        if (ServersPage.Visibility==Visibility.Visible)
            return "Добавляйте каждый адрес один раз. Если движок обслуживает несколько моделей, выберите их вместе через «Настроить». Нажмите название для управления очередью. «Пауза» даст завершить ответ. Кнопка питания разорвёт соединение.";
        if (GatewayPage.Visibility==Visibility.Visible)
            return "Здесь видны модели всех участников. Один сервер выполняет один запрос за раз, даже если у него несколько моделей. Остальные запросы могут ждать на шлюзе. Для подключения выберите «Интеграции».";
        if (EfficiencyPage.Visibility==Visibility.Visible)
            return "В рейтинге суммируются все ваши серверы и запросы с личным ключом. Плюс означает, что вы отдали больше токенов, чем получили. Данные за последние 72 часа обновляются с точностью до минуты.";
        if (OpenCodePage.Visibility==Visibility.Visible)
            return "Список содержит либо модели с никами, либо общий пул. Выбор по нику закрепляет запросы за участником даже в очереди. После смены режима обновите список, перезапустите OpenCode и выберите модель заново.";
        if (HarnessPage.Visibility==Visibility.Visible)
            return "Скопируйте адрес шлюза и личный ключ в настройки Shoggoth. Свой движок запускать не нужно. Запрос через шлюз увидит участник, который его обработает. Для приватных задач выберите «Напрямую».";
        if (AppPage.Visibility==Visibility.Visible)
            return "Выгрузка включается отдельно для каждого подключения. Укажите общий интервал от 15 до 1440 минут и нажмите «Сохранить». Уже прошедший простой учитывается. Новый запрос запускает отсчёт заново.\n\nОбновления устанавливаются в фоне после завершения ответов.";
        if (LogPage.Visibility==Visibility.Visible)
            return "Если подключение не работает, нажмите «Обновить» в обзоре сервера и вернитесь сюда. Последнее событие внизу. После перезапуска коннектора журнал начнётся заново.";
        if (Registering)
            return "Придумайте логин и пароль. Если файл уже содержит код, достаточно нажать «Создать аккаунт» после заполнения этих двух полей. Код устройства используется только для привязки сервера.";
        if (!_account.HasSession)
            return "Впервые здесь? Перетащите файл .shoggoth в окно. Если приглашение пришло двумя сообщениями, откройте «Другие способы». Если аккаунт уже есть, войдите с логином и паролем.";
        return "Выход завершает только сеанс аккаунта. Чтобы временно перестать делиться моделью, выключите «Принимать задачи» в обзоре сервера. «Отвязать» отзывает доступ устройства и прерывает его работу со шлюзом.";
    }
}
