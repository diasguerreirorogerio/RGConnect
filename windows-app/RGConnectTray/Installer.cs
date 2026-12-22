using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace RGConnectTray
{
    /// <summary>Programa cadastrado pelo administrador que o painel mandou instalar nesta máquina (app 1.23+).</summary>
    public class InstallOrder
    {
        public long Id;
        public string Name = "";
        public string Kind = "";       // msi ou exe
        public string Args = "";       // parâmetros da instalação silenciosa, cadastrados pelo administrador
        public string FileName = "";
        public long Bytes;
        public string Sha256 = "";
        public string Url = "";        // link de download deste pedido (vale 45 minutos)
        public string By = "";
        public int TimeoutSec = 1800;
        public string Problem;         // pedido estranho: não instala
    }

    public class InstallResult
    {
        public string Status = "falhou";   // feito, reiniciar, falhou, negou, sem_resposta, sem_uac, tempo_esgotado (como o painel espera)
        public int? ExitCode;
        public string Detail = "";
    }

    /// <summary>
    /// Baixa o instalador só do próprio painel, confere o tamanho e o SHA-256 enquanto grava, e instala pelo aviso de administrador do
    /// Windows (UAC): alguém na loja aceita. O arquivo fica aberto só para leitura enquanto instala, para que nenhum outro programa o
    /// troque entre a conferência e a instalação, e é apagado no fim.
    /// </summary>
    public static class Installer
    {
        public const long MaxBytes = 300L * 1024 * 1024;
        static readonly Regex ArgsRe = new Regex("^[\\p{L}\\p{N} _\\-/=:.,\"'\\\\@+%{}()\\[\\]]{0,300}$");
        static readonly Regex ShaRe = new Regex("^[0-9a-f]{64}$");

        public static InstallOrder Parse(Dictionary<string, object> d)
        {
            var o = Json.Obj(d, "install");
            if (o == null) return null;
            var r = new InstallOrder
            {
                Id = Json.Long(o, "id"), Name = Consent.Clean(Json.Str(o, "name"), 60), Kind = (Json.Str(o, "kind") ?? "").Trim(),
                Args = Json.Str(o, "args") ?? "", FileName = Consent.Clean(Json.Str(o, "fileName"), 120), Bytes = Json.Long(o, "bytes"),
                Sha256 = (Json.Str(o, "sha256") ?? "").Trim().ToLowerInvariant(), Url = (Json.Str(o, "url") ?? "").Trim(),
                By = Consent.Clean(Json.Str(o, "by"), 80),
            };
            var t = Json.Long(o, "timeoutSec");
            r.TimeoutSec = t >= 60 && t <= 3600 ? (int)t : 1800;
            if (r.Id <= 0) return null;
            if (r.Kind != "msi" && r.Kind != "exe") r.Problem = "tipo de instalador desconhecido";
            else if (!ArgsRe.IsMatch(r.Args)) r.Problem = "os parâmetros da instalação chegaram com caracteres não permitidos";
            else if (!ShaRe.IsMatch(r.Sha256)) r.Problem = "o pedido veio sem o SHA-256 do instalador";
            else if (r.Bytes <= 0 || r.Bytes > MaxBytes) r.Problem = "tamanho do instalador inválido";
            return r;
        }

        /// <summary>O link precisa ser do próprio painel configurado neste app, no caminho dos instaladores.</summary>
        public static bool UrlFromPanel(string url, string panelUrl)
        {
            Uri u, p;
            if (!Uri.TryCreate(url ?? "", UriKind.Absolute, out u) || !Uri.TryCreate((panelUrl ?? "").TrimEnd('/') + "/", UriKind.Absolute, out p)) return false;
            if (u.Scheme != p.Scheme || !string.Equals(u.Host, p.Host, StringComparison.OrdinalIgnoreCase) || u.Port != p.Port) return false;
            if (!string.IsNullOrEmpty(u.UserInfo)) return false;
            return u.AbsolutePath.StartsWith(p.AbsolutePath.TrimEnd('/') + "/api/app/installer/", StringComparison.Ordinal);
        }

        /// <summary>Programa e linha de comando: .msi pelo msiexec, sem janela e sem reiniciar; .exe com os parâmetros cadastrados.</summary>
        public static KeyValuePair<string, string> Command(InstallOrder o, string path)
        {
            if (o.Kind == "msi")
            {
                var sys = Environment.GetFolderPath(Environment.SpecialFolder.System);
                var msiexec = string.IsNullOrEmpty(sys) ? "msiexec.exe" : Path.Combine(sys, "msiexec.exe");
                return new KeyValuePair<string, string>(msiexec, ("/i \"" + path + "\" /qn /norestart " + o.Args).TrimEnd());
            }
            return new KeyValuePair<string, string>(path, o.Args);
        }

        /// <summary>Código de saída do instalador (padrão do Windows Installer, que a maioria dos .exe também segue) para a situação.</summary>
        public static InstallResult FromExitCode(int code)
        {
            var r = new InstallResult { ExitCode = code };
            switch (code)
            {
                case 0: r.Status = "feito"; break;
                case 3010: case 1641: r.Status = "reiniciar"; r.Detail = "instalado; o Windows pede para reiniciar"; break;
                case 1602: r.Status = "falhou"; r.Detail = "a instalação foi cancelada na loja"; break;
                case 1618: r.Status = "falhou"; r.Detail = "outra instalação estava em andamento no Windows; tente de novo mais tarde"; break;
                case 1603: r.Status = "falhou"; r.Detail = "erro durante a instalação"; break;
                case 1638: r.Status = "falhou"; r.Detail = "já existe outra versão deste programa instalada"; break;
                case 1639: r.Status = "falhou"; r.Detail = "parâmetros inválidos para o instalador"; break;
                default: r.Status = "falhou"; r.Detail = "o instalador terminou com o código " + code; break;
            }
            return r;
        }

        /// <summary>
        /// Copia o download para o arquivo conferindo o tamanho (no máximo o do pedido) e o SHA-256. Devolve null quando confere, ou o
        /// motivo. Separado para os testes.
        /// </summary>
        public static string CopyChecked(Stream from, Stream to, long expectedBytes, string expectedSha)
        {
            using (var h = SHA256.Create())
            {
                var buf = new byte[81920];
                long total = 0;
                int n;
                while ((n = from.Read(buf, 0, buf.Length)) > 0)
                {
                    total += n;
                    if (total > expectedBytes) return "o arquivo baixado é maior que o cadastrado";
                    h.TransformBlock(buf, 0, n, null, 0);
                    to.Write(buf, 0, n);
                }
                h.TransformFinalBlock(buf, 0, 0);
                if (total != expectedBytes) return "o download veio incompleto";
                var got = string.Concat(h.Hash.Select(b => b.ToString("x2")));
                return got == expectedSha ? null : "o arquivo baixado não confere com o SHA-256 do painel";
            }
        }

        /// <summary>Baixa, confere e instala. Nunca lança.</summary>
        public static InstallResult Run(InstallOrder o, string panelUrl)
        {
            if (o.Problem != null) return new InstallResult { Status = "falhou", Detail = o.Problem };
            if (!UrlFromPanel(o.Url, panelUrl)) return new InstallResult { Status = "falhou", Detail = "o link do instalador não é do painel deste app" };
            string path = null;
            FileStream held = null;
            try
            {
                var dir = Path.Combine(Path.GetTempPath(), "RGConnect");
                Directory.CreateDirectory(dir);
                path = Path.Combine(dir, "instalador-" + o.Id + "-" + Guid.NewGuid().ToString("N").Substring(0, 8) + "." + o.Kind);
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
                var req = (HttpWebRequest)WebRequest.Create(o.Url);
                req.UserAgent = "RGConnect-Windows/" + AppInfo.Version;
                req.Timeout = 60000;
                req.ReadWriteTimeout = 120000;
                req.AllowAutoRedirect = false;
                string problem;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var body = resp.GetResponseStream())
                using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    problem = CopyChecked(body, file, o.Bytes, o.Sha256);
                if (problem != null) return new InstallResult { Status = "falhou", Detail = problem };
                // aberto só para leitura até o fim: ninguém troca o arquivo conferido
                held = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
                var cmd = Command(o, path);
                var psi = new ProcessStartInfo(cmd.Key, cmd.Value) { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden };
                Process p;
                try { p = Process.Start(psi); }
                catch (Win32Exception e) when (e.NativeErrorCode == 1223) { return new InstallResult { Status = "sem_uac", Detail = "a pessoa na loja não aceitou o aviso de administrador do Windows" }; }
                if (p == null) return new InstallResult { Status = "falhou", Detail = "o Windows não abriu o instalador" };
                using (p)
                {
                    if (!p.WaitForExit(o.TimeoutSec * 1000)) return new InstallResult { Status = "tempo_esgotado", Detail = "a instalação passou de " + (o.TimeoutSec / 60) + " minutos e continua rodando" };
                    return FromExitCode(p.ExitCode);
                }
            }
            catch (WebException e)
            {
                var code = e.Response is HttpWebResponse ? (int)((HttpWebResponse)e.Response).StatusCode : 0;
                return new InstallResult { Status = "falhou", Detail = code == 404 ? "o link do instalador venceu ou o instalador foi apagado" : "não deu para baixar o instalador: " + e.Message };
            }
            catch (Exception e) { return new InstallResult { Status = "falhou", Detail = "não deu para instalar: " + e.Message }; }
            finally
            {
                if (held != null) held.Dispose();
                try { if (path != null && File.Exists(path)) File.Delete(path); } catch (Exception) { }
            }
        }
    }
}
