using Shoggoth.Core.Chat;
using Shoggoth.Core.Llm;
using Shoggoth.Infrastructure.Llm;
using System.Text;
using System.Text.Json;

const string root = "https://cyberkolkhoz.2-26-19-137.sslip.io/gpu/";
var key = File.ReadAllText(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
    "ShoggothGateway", "private", "consumer.txt")).Trim();
using var http = new HttpClient();
http.DefaultRequestHeaders.Authorization = new("Bearer", key);
using var state = JsonDocument.Parse(await http.GetStringAsync(root + "v1/capacity"));
var model = state.RootElement.GetProperty("models").EnumerateArray()
    .Single(m => m.GetProperty("id").GetString() == "qwen4-35b-a3b-nvfp4");
var url = root + model.GetProperty("path").GetString();
var probe = await LlmProbe.ProbeAsync(url, apiKey: key);
Console.WriteLine($"{probe.ModelName}, ctx={probe.ContextTokens}, slots={probe.ParallelSlots}, vision={probe.Vision}");
if (probe.ModelName != model.GetProperty("id").GetString() ||
    probe.ContextTokens != model.GetProperty("n_ctx").GetInt32() ||
    probe.ParallelSlots != model.GetProperty("admission_slots").GetInt32())
    throw new Exception("Параметры диагностики отличаются от списка слотов.");

using var client = new OpenAiLlmClient(url, apiKey: key, timeout: TimeSpan.FromMinutes(3));
var request = new LlmRequest {
    Model = probe.ModelName, MaxTokens = 96, Temperature = 0, ReasoningEffort = "none",
    Messages = [new ChatMessage { Role = ChatRole.User, Content = "Call record_color with color ORANGE. Do not write a text answer." }],
    Tools = [new ToolDefinition { Name = "record_color", Description = "Record the specified color.",
        ParametersJsonSchema = """{"type":"object","properties":{"color":{"type":"string"}},"required":["color"]}""" }]
};
var arguments = new StringBuilder();
var called = false;
var final = false;
await foreach (var chunk in client.StreamAsync(request)) {
    if (chunk.Kind == LlmChunkKind.ToolCallStart) called = chunk.ToolCallName == "record_color";
    if (chunk.Kind == LlmChunkKind.ToolCallArguments) arguments.Append(chunk.ArgumentsDelta);
    if (chunk.Kind == LlmChunkKind.Final) final = true;
}
Console.WriteLine($"SSE final={final}, tool={called}, args={arguments}");
if (!called || !final || JsonDocument.Parse(arguments.ToString()).RootElement.GetProperty("color").GetString() != "ORANGE")
    throw new Exception("Не получен ожидаемый вызов инструмента.");
