using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Net.Sockets;
using System.Text.Json;

namespace ShoggothConnector;

// Only known event names, bounded numbers and the gateway's short request label can cross this boundary.
internal static class DiagnosticEvents
{
    private static readonly Dictionary<string,string> Labels = new(StringComparer.Ordinal)
    {
        ["gateway_timeout"]="Шлюз не ответил вовремя",
        ["gateway_dns"]="Не удалось определить адрес шлюза",
        ["gateway_tls"]="Ошибка TLS при подключении к шлюзу",
        ["gateway_refused"]="Шлюз отклонил соединение",
        ["gateway_network"]="Ошибка сети при подключении к шлюзу",
        ["gateway_http"]="Ответ шлюза с ошибкой",
        ["gateway_invalid"]="Некорректный ответ шлюза",
        ["load_start"]="Началась загрузка модели",
        ["load_ok"]="Модель загружена и проверена",
        ["load_timeout"]="Время загрузки истекло",
        ["load_cancelled"]="Ожидание загрузки отменено",
        ["load_failed"]="Не удалось загрузить модель",
        ["load_mismatch"]="После загрузки модель или контекст не совпали",
        ["unload_start"]="Началась выгрузка модели",
        ["unload_ok"]="Модель выгружена",
        ["unload_timeout"]="Время выгрузки истекло",
        ["unload_cancelled"]="Выгрузка отменена",
        ["unload_busy"]="Выгрузка пропущена из-за занятости",
        ["unload_failed"]="Выгрузка не подтверждена",
        ["model_missing"]="Модель исчезла из памяти",
        ["model_invalid"]="Изменилась модель или экземпляр движка",
        ["model_status"]="Движок не подтвердил состояние модели",
        ["model_unconfirmed"]="Штатная выгрузка не подтверждена",
        ["job_start"]="Принято задание",
        ["job_engine"]="Задание передано на обработку",
        ["job_upload"]="Началась передача результата",
        ["job_ok"]="Шлюз принял результат",
        ["job_engine_failed"]="Ошибка движка",
        ["job_download_failed"]="Ошибка получения задания",
        ["job_upload_failed"]="Не удалось передать результат",
        ["job_cancelled"]="Обработка отменена",
        ["job_timeout"]="Истекло время обработки",
        ["job_invalid"]="Задание отклонено коннектором",
    };

    internal static bool Known(string reason) => Labels.ContainsKey(reason);
    internal static bool ValidLabel(string value) =>
        value.Length==12 && value.AsSpan().IndexOfAnyExcept("0123456789abcdef")<0;

    internal static bool ValidDetails(string? requestId,int? durationMs) =>
        (durationMs is null or >=0 and <=86400000) &&
        (requestId==null || ValidLabel(requestId));

    internal static DiagnosticEntry? Parse(string line,string instance,string update)
    {
        if (line.Length>144 || line.Split(':') is not ["@event",var source,var reason,var code,var duration,var label] ||
            source!=instance || !Known(reason) || !int.TryParse(code,out int status) ||
            status is not (0 or >=100 and <=599)) return null;
        int? elapsed=null;
        if (duration.Length>0)
        {
            if (!int.TryParse(duration,out int value)) return null;
            elapsed=value;
        }
        string? request=label.Length==0 ? null : label;
        if (!ValidDetails(request,elapsed)) return null;
        return new(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),reason,status,update,request,elapsed);
    }

    internal static (string Reason,int Code) GatewayFailure(Exception error) => error switch
    {
        UnauthorizedAccessException => ("gateway_http",401),
        HttpRequestException { StatusCode: { } status } => ("gateway_http",(int)status),
        OperationCanceledException or TimeoutException => ("gateway_timeout",0),
        HttpRequestException { HttpRequestError: HttpRequestError.NameResolutionError } => ("gateway_dns",0),
        HttpRequestException { HttpRequestError: HttpRequestError.SecureConnectionError } => ("gateway_tls",0),
        HttpRequestException { InnerException: SocketException { SocketErrorCode:SocketError.ConnectionRefused } } => ("gateway_refused",0),
        HttpRequestException { InnerException: SocketException { SocketErrorCode:SocketError.TimedOut } } => ("gateway_timeout",0),
        JsonException or System.IO.InvalidDataException => ("gateway_invalid",0),
        _ => ("gateway_network",0)
    };

    internal static string Describe(DiagnosticEntry entry)
    {
        string action=Labels.GetValueOrDefault(entry.Reason) ?? (entry.Reason switch {
            "start"=>"Запуск", "stop"=>"Остановка", "retry"=>"Новая попытка", "retry_limit"=>"Попытки исчерпаны",
            "restart"=>"Перезапуск", "update"=>"Установка", "start_failed"=>"Ошибка запуска",
            "process_exit"=>"Сбой процесса", "desktop_error"=>"Ошибка приложения",
            "engine_unavailable"=>"Движок не прошёл три проверки", "online"=>"В пуле", "offline"=>"Вне пула",
            "gateway_error"=>"Нет связи со шлюзом", _=>"Неизвестное событие"
        });
        if (entry.RequestId!=null) action="ID "+entry.RequestId+" · "+action;
        if (entry.DurationMs!=null) action+=" · "+entry.DurationMs+" мс";
        if (entry.Code!=0) action+=(Known(entry.Reason) ? " · HTTP " : " · код ")+entry.Code;
        return action;
    }

    // Only relay fixed instructions from the catalogue tool. Runtime errors may contain arbitrary text.
    internal static string DiscoveryError(string stderr) => stderr.Trim() switch
    {
        "Сервер отклонил ключ API. Проверьте ключ и протокол." => "Проверьте ключ API и протокол сервера.",
        "Выбранных моделей нет на сервере. Обновите список в настройках." => "Обновите список моделей в настройках сервера.",
        "Нужен Basalt с одной моделью, /v1/status, /v1/load и /v1/unload." => "Нужен Basalt с одной моделью, /v1/status, /v1/load и /v1/unload.",
        "Для внешнего сервера укажите адрес с HTTPS." => "Для внешнего сервера укажите адрес с HTTPS.",
        "Укажите адрес API без логина, пароля, параметров и фрагмента, например http://127.0.0.1:8080/v1." =>
            "Укажите адрес API без логина, пароля, параметров и фрагмента.",
        _ => "Не удалось получить модели. Проверьте доступность движка, адрес и формат API."
    };
}
