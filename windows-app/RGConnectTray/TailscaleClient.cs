using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;

namespace RGConnectTray
{
    public class Peer
    {
        public string Id;
        public string Name;        // nome curto (primeira parte do nome DNS)
        public string DnsName;     // ex.: caixa01.rgconnect.internal
        public string IPv4;
        public string OS;
        public bool Online;
        public DateTime? LastSeen;
        public string UserId;
        public bool Direct;        // há caminho direto (sem passar pelo servidor retransmissor)
        public string Relay = "";  // região do retransmissor em uso, se houver
        public List<string> Routes = new List<string>();   // sub-redes servidas por esta máquina
        public bool Active;        // há tráfego com esta máquina agora (o Tailscale marca nos últimos ~2 minutos)
        public long RxBytes;
        public long TxBytes;
        public int LatencyMs = -1; // medida pelo app com "tailscale ping" (-1 = ainda não medida)
        public bool LatencyDirect;
        public bool ExitNodeOption; // oferece saída para a internet (aprovada no servidor) e este computador pode usar
        public bool ExitNode;       // este computador está usando esta máquina como saída para a internet
    }

    public class Status
    {
        public bool Installed;
        public bool ServiceOk;
        public string BackendState = "";     // Running, Stopped, NeedsLogin, NoState, Starting
        public string SelfName = "";
        public string SelfHost = "";
        public string SelfDns = "";
        public string SelfIPv4 = "";
        public string NetworkName = "";
        public string NetworkDisplay = "";
        public string SelfUserId = "";                      // rede (usuário do Headscale) desta máquina
        public string Error = "";
        public string ClientVersion = "";                  // versão do cliente Tailscale
        public List<string> Health = new List<string>();   // avisos do próprio Tailscale
        public List<Peer> Peers = new List<Peer>();
        public string ExitNodeId = "";                  // saída para a internet em uso (ID da máquina), se houver
        public string ExitNodeIPv4 = "";

        public bool Connected { get { return BackendState == "Running"; } }
        public bool LoggedIn { get { return BackendState == "Running" || BackendState == "Stopped" || BackendState == "Starting"; } }
    }

    public class CommandResult
    {
        public int ExitCode;
        public string Output = "";
        public bool Cancelled;
        public bool Ok { get { return !Cancelled && ExitCode == 0; } }
    }

    /// <summary>Conversa com o cliente Tailscale instalado no Windows (tailscale.exe).</summary>
    public static class TailscaleClient
    {
        public static string ExePath
        {
            get
            {
                var candidates = new[]
                {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe"),
                    Path.Combine(Environment.GetEnvironmentVariable("ProgramW6432") ?? "C:\\Program Files", "Tailscale", "tailscale.exe"),
                    @"C:\Program Files\Tailscale\tailscale.exe",
                };
                foreach (var c in candidates) if (File.Exists(c)) return c;
                return null;
            }
        }

        public static bool IsInstalled { get { return ExePath != null; } }

        /// <summary>Lê o status (não precisa de administrador).</summary>
        public static Status GetStatus()
        {
            var st = new Status();
            var exe = ExePath;
            if (exe == null) return st;
            st.Installed = true;

            var r = Run(exe, "status --json --peers=true", 8000);
            return ParseStatus(r.Output);
        }

        /// <summary>Servidor de controle em que o Tailscale desta máquina está conectado ("" se não deu para ler).</summary>
        public static string GetControlUrl()
        {
            var exe = ExePath;
            if (exe == null) return "";
            return ParseControlUrl(Run(exe, "debug prefs", 8000).Output);
        }

        /// <summary>Lê o campo ControlURL da saída de "tailscale debug prefs".</summary>
        public static string ParseControlUrl(string text)
        {
            text = text ?? "";
            int brace = text.IndexOf('{');
            if (brace < 0) return "";
            try { return Json.Str(Json.Parse(text.Substring(brace)), "ControlURL").TrimEnd('/'); }
            catch (Exception) { return ""; }
        }

        /// <summary>Interpreta a saída de "tailscale status --json".</summary>
        public static Status ParseStatus(string text)
        {
            var st = new Status { Installed = true };
            text = text ?? "";
            int brace = text.IndexOf('{');
            if (brace < 0)
            {
                st.Error = text.Trim();
                return st;
            }
            st.ServiceOk = true;

            Dictionary<string, object> d;
            try { d = Json.Parse(text.Substring(brace)); }
            catch (Exception e) { st.Error = e.Message; return st; }

            st.BackendState = Json.Str(d, "BackendState");
            st.ClientVersion = Json.Str(d, "Version");
            st.Health = Json.StrList(d, "Health");
            var self = Json.Obj(d, "Self");
            string selfUserId = "";
            if (self != null)
            {
                st.SelfHost = Json.Str(self, "HostName");
                st.SelfDns = Json.Str(self, "DNSName").TrimEnd('.');
                st.SelfName = ShortName(st.SelfDns, st.SelfHost);
                st.SelfIPv4 = Json.StrList(self, "TailscaleIPs").FirstOrDefault(ip => ip.Contains(".")) ?? "";
                selfUserId = Json.Str(self, "UserID");
                st.SelfUserId = selfUserId;
            }

            var users = Json.Obj(d, "User");
            if (users != null && selfUserId.Length > 0)
            {
                var u = Json.Obj(users, selfUserId);
                if (u != null)
                {
                    st.NetworkName = Json.Str(u, "LoginName");
                    st.NetworkDisplay = Json.Str(u, "DisplayName");
                    if (st.NetworkDisplay.Length == 0) st.NetworkDisplay = st.NetworkName;
                }
            }

            var exitSt = Json.Obj(d, "ExitNodeStatus");
            if (exitSt != null)
            {
                st.ExitNodeId = Json.Str(exitSt, "ID");
                st.ExitNodeIPv4 = Json.StrList(exitSt, "TailscaleIPs").Select(ip => ip.Split('/')[0]).FirstOrDefault(ip => ip.Contains(".")) ?? "";
            }

            var peers = Json.Obj(d, "Peer");
            if (peers != null)
            {
                foreach (var kv in peers)
                {
                    var p = kv.Value as Dictionary<string, object>;
                    if (p == null) continue;
                    var dns = Json.Str(p, "DNSName").TrimEnd('.');
                    var peer = new Peer
                    {
                        Id = Json.Str(p, "ID").Length > 0 ? Json.Str(p, "ID") : kv.Key,
                        DnsName = dns,
                        Name = ShortName(dns, Json.Str(p, "HostName")),
                        IPv4 = Json.StrList(p, "TailscaleIPs").FirstOrDefault(ip => ip.Contains(".")) ?? "",
                        OS = Json.Str(p, "OS"),
                        Online = Json.Bool(p, "Online"),
                        UserId = Json.Str(p, "UserID"),
                        Direct = Json.Str(p, "CurAddr").Length > 0,
                        Relay = Json.Str(p, "Relay"),
                        Active = Json.Bool(p, "Active"),
                        RxBytes = Json.Long(p, "RxBytes"),
                        TxBytes = Json.Long(p, "TxBytes"),
                        ExitNodeOption = Json.Bool(p, "ExitNodeOption"),
                        ExitNode = Json.Bool(p, "ExitNode"),
                    };
                    foreach (var r in Json.StrList(p, "PrimaryRoutes"))
                        if (r != "0.0.0.0/0" && r != "::/0") peer.Routes.Add(r);
                    DateTime ls;
                    if (DateTime.TryParse(Json.Str(p, "LastSeen"), CultureInfo.InvariantCulture,
                        DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out ls) && ls.Year > 2000)
                        peer.LastSeen = ls;
                    st.Peers.Add(peer);
                }
            }
            st.Peers = st.Peers.OrderByDescending(p => p.Online).ThenBy(p => p.Name, StringComparer.OrdinalIgnoreCase).ToList();
            return st;
        }

        static string ShortName(string dns, string host)
        {
            if (!string.IsNullOrEmpty(dns))
            {
                int i = dns.IndexOf('.');
                return i > 0 ? dns.Substring(0, i) : dns;
            }
            return host ?? "";
        }

        /// <summary>Executa sem janela e captura a saída.</summary>
        public static CommandResult Run(string exe, string args, int timeoutMs)
        {
            var res = new CommandResult();
            try
            {
                var psi = new ProcessStartInfo(exe, args)
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8,
                };
                using (var p = Process.Start(psi))
                {
                    var outTask = p.StandardOutput.ReadToEndAsync();
                    var errTask = p.StandardError.ReadToEndAsync();
                    if (!p.WaitForExit(timeoutMs))
                    {
                        try { p.Kill(); } catch { }
                        res.ExitCode = -1;
                        res.Output = "Tempo esgotado.";
                        return res;
                    }
                    res.ExitCode = p.ExitCode;
                    res.Output = outTask.Result + errTask.Result;
                }
            }
            catch (Exception e)
            {
                res.ExitCode = -1;
                res.Output = e.Message;
            }
            return res;
        }

        /// <summary>
        /// Executa como administrador (o Windows mostra a confirmação do UAC).
        /// A saída vai para um arquivo temporário para podermos mostrar erros.
        /// </summary>
        public static CommandResult RunElevated(string exe, string args, int timeoutMs)
        {
            return RunElevatedCmd("/c \"\"" + exe + "\" " + args, timeoutMs);
        }

        /// <summary>Linha do cmd com a saída redirecionada para `log` (o cmd tira a primeira e a última aspas).</summary>
        public static string CmdLine(string prefix, string log)
        {
            return prefix + " > \"" + log + "\" 2>&1\"";
        }

        public static string ScriptPrefix(string script) { return "/c \"(" + script + ")"; }

        /// <summary>`prefix` é o começo da linha do cmd (até antes do redirecionamento); a saída vai para um arquivo temporário.</summary>
        static CommandResult RunElevatedCmd(string prefix, int timeoutMs)
        {
            var res = new CommandResult();
            var log = Path.Combine(Path.GetTempPath(), "rgconnect-" + Guid.NewGuid().ToString("N") + ".log");
            try
            {
                var cmdLine = CmdLine(prefix, log);
                var psi = new ProcessStartInfo("cmd.exe", cmdLine)
                {
                    UseShellExecute = true,
                    Verb = IsAdmin() ? "" : "runas",
                    WindowStyle = ProcessWindowStyle.Hidden,
                    CreateNoWindow = true,
                };
                using (var p = Process.Start(psi))
                {
                    if (!p.WaitForExit(timeoutMs))
                    {
                        res.ExitCode = -1;
                        res.Output = "Tempo esgotado.";
                        return res;
                    }
                    res.ExitCode = p.ExitCode;
                }
                if (File.Exists(log)) res.Output = File.ReadAllText(log);
            }
            catch (Win32Exception e) when (e.NativeErrorCode == 1223)
            {
                res.Cancelled = true;
                res.ExitCode = -1;
                res.Output = "Operação cancelada.";
            }
            catch (Exception e)
            {
                res.ExitCode = -1;
                res.Output = e.Message;
            }
            finally
            {
                try { if (File.Exists(log)) File.Delete(log); } catch { }
            }
            return res;
        }

        public static bool IsAdmin()
        {
            try
            {
                var id = System.Security.Principal.WindowsIdentity.GetCurrent();
                return new System.Security.Principal.WindowsPrincipal(id).IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
            }
            catch { return false; }
        }

        static string Q(string s) { return "\"" + (s ?? "").Replace("\"", "") + "\""; }

        /// <summary>
        /// Religa depois de um "down". O "tailscale up" sem parâmetros reaproveita a configuração atual
        /// (inclusive sub-redes anunciadas). Só se ele falhar tentamos com o servidor explícito.
        /// </summary>
        public static CommandResult Up(string loginServer, string hostname)
        {
            var r = RunElevated(ExePath, "up", 60000);
            if (r.Ok || r.Cancelled || string.IsNullOrEmpty(loginServer)) return r;
            var args = "up --login-server=" + Q(loginServer) + " --unattended --accept-dns=true --accept-routes=true";
            if (!string.IsNullOrEmpty(hostname)) args += " --hostname=" + Q(hostname);
            return RunElevated(ExePath, args, 60000);
        }

        public static CommandResult Join(string loginServer, string authKey, string hostname)
        {
            var args = "up --login-server=" + Q(loginServer) + " --authkey=" + Q(authKey) + " --hostname=" + Q(hostname) +
                       " --unattended --accept-dns=true --accept-routes=true --force-reauth --reset";
            return RunElevated(ExePath, args, 90000);
        }

        /// <summary>Define a lista completa de sub-redes anunciadas (vazia = parar de compartilhar).</summary>
        public static CommandResult AdvertiseRoutes(IEnumerable<string> routes)
        {
            return RunElevated(ExePath, "set --advertise-routes=" + string.Join(",", routes), 30000);
        }

        /// <summary>
        /// Liga ou desliga o anúncio de saída para a internet desta máquina. Tenta sem administrador (o painel liga e desliga sozinho,
        /// sem ninguém na frente da máquina); `elevated` pede o administrador do Windows (quando a pessoa clica no aviso).
        /// </summary>
        public static CommandResult AdvertiseExitNode(bool on, bool elevated)
        {
            var args = "set --advertise-exit-node=" + (on ? "true" : "false");
            return elevated ? RunElevated(ExePath, args, 30000) : Run(ExePath, args, 30000);
        }

        /// <summary>Faz a internet deste computador sair pela máquina `ip` (a rede local continua direta). Vazio = parar.</summary>
        public static CommandResult UseExitNode(string ip, bool elevated)
        {
            var args = string.IsNullOrEmpty(ip) ? "set --exit-node=" : "set --exit-node=" + Q(ip) + " --exit-node-allow-lan-access=true";
            return elevated ? RunElevated(ExePath, args, 30000) : Run(ExePath, args, 30000);
        }

        /// <summary>Religa sem pedir administrador (funciona quando o Windows deixa este usuário controlar o Tailscale).</summary>
        public static CommandResult UpQuiet()
        {
            return Run(ExePath, "up", 30000);
        }

        /// <summary>Testa o caminho até os servidores retransmissores (não precisa de administrador; leva alguns segundos).</summary>
        public static NetQuality Netcheck()
        {
            if (ExePath == null) return null;
            var r = Run(ExePath, "netcheck --format=json", 20000);
            return NetQuality.ParseNetcheck(r.Output);
        }

        /// <summary>Mede a latência até uma máquina da rede (não precisa de administrador).</summary>
        public static PingResult Ping(string ip)
        {
            if (ExePath == null || string.IsNullOrEmpty(ip)) return new PingResult();
            return Latency.Parse(Run(ExePath, "ping -c 1 --timeout=3s " + Q(ip), 6000).Output);
        }

        /// <summary>
        /// Executa vários comandos do cmd como administrador numa única confirmação do UAC.
        /// `script` é fixo no código (nunca vem de fora).
        /// </summary>
        public static CommandResult RunElevatedScript(string script, int timeoutMs)
        {
            return RunElevatedCmd(ScriptPrefix(script), timeoutMs);
        }

        public static CommandResult Down() { return RunElevated(ExePath, "down", 30000); }

        public static CommandResult Logout() { return RunElevated(ExePath, "logout", 30000); }

        /// <summary>
        /// O certificado que assina o instalador do Tailscale precisa ter este nome como CN ou O.
        /// (Não basta conter o texto: "OU=Tailscale Inc." ou "O=Nao Tailscale Inc." não valem.)
        /// </summary>
        static readonly System.Text.RegularExpressions.Regex TrustedPublisher =
            new System.Text.RegularExpressions.Regex(@"(^|,\s*)(CN|O)=""?Tailscale Inc\.""?(,|$)");

        public static bool IsTrustedPublisher(string subject)
        {
            return !string.IsNullOrEmpty(subject) && TrustedPublisher.IsMatch(subject);
        }

        /// <summary>
        /// Confere a assinatura digital (Authenticode) do instalador baixado: a assinatura precisa ser válida
        /// no Windows (cadeia confiável, arquivo íntegro) e o editor precisa ser a Tailscale Inc.
        /// Usa o PowerShell, que já vem no Windows, para não depender de chamadas nativas.
        /// </summary>
        public static bool VerifyInstaller(string path, out string reason)
        {
            reason = "";
            try
            {
                var script =
                    "$s = Get-AuthenticodeSignature -LiteralPath '" + path.Replace("'", "''") + "'; " +
                    "if ($s.Status -ne 'Valid') { [Console]::Error.Write('assinatura ' + $s.Status); exit 2 }; " +
                    "[Console]::Out.Write($s.SignerCertificate.Subject)";
                var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
                var psi = new ProcessStartInfo("powershell.exe", "-NoProfile -NonInteractive -EncodedCommand " + encoded)
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                using (var p = Process.Start(psi))
                {
                    var stdout = p.StandardOutput.ReadToEndAsync();
                    var stderr = p.StandardError.ReadToEndAsync();
                    if (!p.WaitForExit(60000))
                    {
                        try { p.Kill(); } catch { }
                        reason = "a conferência demorou demais";
                        return false;
                    }
                    var subject = stdout.Result.Trim();
                    if (p.ExitCode != 0)
                    {
                        var err = stderr.Result.Trim();
                        reason = err.Length > 0 ? err : "não foi possível ler a assinatura";
                        return false;
                    }
                    if (!IsTrustedPublisher(subject))
                    {
                        reason = "editor inesperado: " + subject;
                        return false;
                    }
                    return true;
                }
            }
            catch (Exception e)
            {
                reason = e.Message;
                return false;
            }
        }

        /// <summary>Baixa e instala o Tailscale (MSI oficial) em modo silencioso.</summary>
        public static CommandResult Install(Action<string> progress)
        {
            var res = new CommandResult();
            try
            {
                string arch = Environment.Is64BitOperatingSystem ? "amd64" : "x86";
                var pa = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "";
                var paw = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITEW6432") ?? "";
                if (pa.Equals("ARM64", StringComparison.OrdinalIgnoreCase) || paw.Equals("ARM64", StringComparison.OrdinalIgnoreCase)) arch = "arm64";
                var url = "https://pkgs.tailscale.com/stable/tailscale-setup-latest-" + arch + ".msi";
                var msi = Path.Combine(Path.GetTempPath(), "tailscale-setup-" + arch + ".msi");
                if (progress != null) progress("Baixando o cliente Tailscale...");
                try { System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12; } catch (Exception) { }
                using (var wc = new System.Net.WebClient()) wc.DownloadFile(url, msi);
                if (progress != null) progress("Conferindo a assinatura do instalador...");
                string why;
                if (!VerifyInstaller(msi, out why))
                {
                    try { File.Delete(msi); } catch { }
                    res.ExitCode = -1;
                    res.Output = "O instalador baixado não passou na verificação de assinatura (" + why + "). Nada foi instalado. " +
                                 "Instale o Tailscale manualmente em tailscale.com/download e abra o RGConnect de novo.";
                    return res;
                }
                if (progress != null) progress("Instalando (confirme a janela do Windows)...");
                var psi = new ProcessStartInfo("msiexec.exe", "/i \"" + msi + "\" /quiet /norestart")
                {
                    UseShellExecute = true,
                    Verb = IsAdmin() ? "" : "runas",
                };
                using (var p = Process.Start(psi))
                {
                    p.WaitForExit(10 * 60 * 1000);
                    res.ExitCode = p.ExitCode == 3010 ? 0 : p.ExitCode;
                }
                try { File.Delete(msi); } catch { }
                // espera o serviço subir
                for (int i = 0; i < 30 && !IsInstalled; i++) System.Threading.Thread.Sleep(1000);
                System.Threading.Thread.Sleep(3000);
                res.Output = res.ExitCode == 0 ? "Instalado." : "O instalador retornou o código " + res.ExitCode + ".";
            }
            catch (Win32Exception e) when (e.NativeErrorCode == 1223)
            {
                res.Cancelled = true;
                res.ExitCode = -1;
                res.Output = "Instalação cancelada.";
            }
            catch (Exception e)
            {
                res.ExitCode = -1;
                res.Output = e.Message;
            }
            return res;
        }
    }
}
