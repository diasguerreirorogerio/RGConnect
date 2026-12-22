using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace RGConnectTray
{
    /// <summary>Script aprovado pelo administrador que o painel mandou rodar nesta máquina (app 1.22+).</summary>
    public class ScriptOrder
    {
        public long Id;
        public string Name = "";
        public string Body = "";
        public bool Admin;        // precisa de administrador: abre o UAC na loja
        public bool Confirm;      // a rede pede a autorização da loja antes
        public string By = "";
        public int TimeoutSec = 300;
        public string Problem;    // o texto chegou diferente do SHA-256: não roda
    }

    public class ScriptResult
    {
        public string Status = "falhou";   // feito, falhou, negou, sem_resposta, sem_uac, tempo_esgotado (como o painel espera)
        public int? ExitCode;
        public string Output = "";
    }

    /// <summary>
    /// Roda o script aprovado: sem parâmetro nenhum, o texto como veio (conferido pelo SHA-256). Sem administrador, como o usuário da
    /// máquina e sem janela; com administrador, pelo UAC (alguém na loja aceita). O texto vai codificado na linha de comando do
    /// PowerShell (-EncodedCommand), sem arquivo no disco que outro programa pudesse trocar antes da execução.
    /// </summary>
    public static class ScriptRunner
    {
        public const int MaxBody = 8000;
        public const int MaxOutput = 64 * 1024;

        public static string Sha256(string s)
        {
            using (var h = SHA256.Create())
                return string.Concat(h.ComputeHash(Encoding.UTF8.GetBytes(s ?? "")).Select(b => b.ToString("x2")));
        }

        public static ScriptOrder Parse(Dictionary<string, object> d)
        {
            var o = Json.Obj(d, "script");
            if (o == null) return null;
            var r = new ScriptOrder
            {
                Id = Json.Long(o, "id"), Name = Consent.Clean(Json.Str(o, "name"), 60), Body = Json.Str(o, "body") ?? "",
                Admin = Json.Bool(o, "admin"), Confirm = Json.Bool(o, "confirm"), By = Consent.Clean(Json.Str(o, "by"), 80),
            };
            var t = Json.Long(o, "timeoutSec");
            r.TimeoutSec = t >= 10 && t <= 600 ? (int)t : 300;
            if (r.Id <= 0) return null;
            if (r.Body.Trim().Length == 0 || r.Body.Length > MaxBody) r.Problem = "o texto do script chegou vazio ou grande demais";
            else if (!string.Equals(Sha256(r.Body), (Json.Str(o, "sha256") ?? "").Trim(), StringComparison.OrdinalIgnoreCase)) r.Problem = "o texto do script chegou diferente do que o painel mandou";
            return r;
        }

        /// <summary>Texto para o PowerShell -EncodedCommand (UTF-16 em base64).</summary>
        public static string Encode(string script) { return Convert.ToBase64String(Encoding.Unicode.GetBytes(script)); }

        /// <summary>Sem administrador: a saída vem pelo console, em UTF-8.</summary>
        public static string UserScript(string body)
        {
            return "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$ProgressPreference = 'SilentlyContinue'\n" + body;
        }

        /// <summary>
        /// Com administrador (UAC), o Windows não deixa ler o console do processo elevado: o script grava toda a saída num arquivo da pasta
        /// temporária deste usuário e termina com o código de saída do script.
        /// </summary>
        public static string ElevatedScript(string body, string outPath)
        {
            var p = outPath.Replace("'", "''");
            return "$ProgressPreference = 'SilentlyContinue'\n$code = 0\n"
                + "try { & {\n" + body + "\n} *>&1 | Out-String -Width 200 | Set-Content -LiteralPath '" + p + "' -Encoding UTF8; if ($LASTEXITCODE) { $code = $LASTEXITCODE } }\n"
                + "catch { ($_ | Out-String) | Add-Content -LiteralPath '" + p + "' -Encoding UTF8; $code = 1 }\n"
                + "exit $code\n";
        }

        public static string Cut(string s)
        {
            var t = s ?? "";
            if (Encoding.UTF8.GetByteCount(t) <= MaxOutput) return t;
            int n = Math.Min(t.Length, MaxOutput);
            var cut = t.Substring(0, n);
            while (n > 0 && Encoding.UTF8.GetByteCount(cut) > MaxOutput - 64) { n = n * 3 / 4; cut = t.Substring(0, n); }
            return cut + "\n[saída cortada em 64 KB]";
        }

        const string Args = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ";

        /// <summary>Roda e espera até o tempo máximo. Nunca lança.</summary>
        public static ScriptResult Run(ScriptOrder o)
        {
            if (o.Problem != null) return new ScriptResult { Status = "falhou", Output = o.Problem };
            try { return o.Admin ? RunElevated(o) : RunAsUser(o); }
            catch (Exception e) { return new ScriptResult { Status = "falhou", Output = "não deu para rodar o PowerShell: " + e.Message }; }
        }

        static ScriptResult RunAsUser(ScriptOrder o)
        {
            var psi = new ProcessStartInfo("powershell.exe", Args + Encode(UserScript(o.Body)))
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
            };
            var output = new StringBuilder();
            using (var p = new Process { StartInfo = psi })
            {
                DataReceivedEventHandler add = (s, e) => { if (e.Data != null) lock (output) { if (output.Length < MaxOutput * 2) output.AppendLine(e.Data); } };
                p.OutputDataReceived += add;
                p.ErrorDataReceived += add;
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                if (!p.WaitForExit(o.TimeoutSec * 1000))
                {
                    try { p.Kill(); } catch (Exception) { }
                    lock (output) return new ScriptResult { Status = "tempo_esgotado", Output = Cut(output.ToString()) };
                }
                p.WaitForExit();
                lock (output) return new ScriptResult { Status = p.ExitCode == 0 ? "feito" : "falhou", ExitCode = p.ExitCode, Output = Cut(output.ToString()) };
            }
        }

        static ScriptResult RunElevated(ScriptOrder o)
        {
            var dir = Path.Combine(Path.GetTempPath(), "RGConnect");
            Directory.CreateDirectory(dir);
            var outPath = Path.Combine(dir, "script-" + o.Id + "-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".txt");
            var psi = new ProcessStartInfo("powershell.exe", Args + Encode(ElevatedScript(o.Body, outPath)))
            {
                UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden,
            };
            Process p;
            try { p = Process.Start(psi); }
            catch (Win32Exception e) when (e.NativeErrorCode == 1223) { return new ScriptResult { Status = "sem_uac", Output = "a pessoa na loja não aceitou o aviso de administrador do Windows" }; }
            using (p)
            {
                var done = p.WaitForExit(o.TimeoutSec * 1000);
                string text = "";
                try { if (File.Exists(outPath)) text = File.ReadAllText(outPath, Encoding.UTF8); } catch (Exception) { }
                try { File.Delete(outPath); } catch (Exception) { }
                if (!done)
                {
                    try { p.Kill(); } catch (Exception) { }
                    return new ScriptResult { Status = "tempo_esgotado", Output = Cut(text) };
                }
                return new ScriptResult { Status = p.ExitCode == 0 ? "feito" : "falhou", ExitCode = p.ExitCode, Output = Cut(text) };
            }
        }
    }
}
