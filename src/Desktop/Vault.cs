using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace ShoggothConnector;

internal static class Vault
{
    internal static readonly string Root=Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"ShoggothGateway","private");

    public static string Load(string name,string? directory=null)
    {
        var path=Path.Combine(directory ?? Root,name+".dpapi");
        if (!File.Exists(path)) return "";
        byte[] bytes=ProtectedData.Unprotect(File.ReadAllBytes(path),null,DataProtectionScope.CurrentUser);
        try { return Encoding.UTF8.GetString(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public static void Store(string name,string value,string? directory=null)
    {
        var path=Path.Combine(directory ?? Root,name+".dpapi");
        if (value.Length==0) { File.Delete(path); return; }
        byte[] bytes=Encoding.UTF8.GetBytes(value);
        try
        {
            var encrypted=ProtectedData.Protect(bytes,null,DataProtectionScope.CurrentUser);
            File.WriteAllBytes(path+".new",encrypted);
            File.Move(path+".new",path,true);
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    // Migrate only after a successful read-back. Keep mismatched legacy files
    // intact so two installations cannot silently replace each other's keys.
    public static void Migrate(string name)
    {
        var legacy=Path.Combine(Root,name+".txt");
        if (!File.Exists(legacy)) return;
        string value=File.ReadAllText(legacy).Trim();
        if (Load(name).Length==0) Store(name,value);
        if (Load(name)!=value) throw new IOException("Конфликт ключей. Проверьте прежнюю установку коннектора.");
        File.Delete(legacy);
    }
}
