using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Text;
using Microsoft.Win32;

namespace RGConnectTray
{
    public enum DiagLevel { Ok, Info, Warn, Fail }

    public class DiagCheck
    {
        public DiagLevel Level;
        public string Title = "";
        public string Detail = "";
        public string Fix = "";
        /// <summary>Código curto informado ao painel (selo na lista de máquinas). Vazio = não informa.</summary>
        public string Code = "";
        /// <summary>Ação que a janela oferece como botão ("migrar" = mover para o servidor novo). Vazio = nenhuma.</summary>
        public string Action = "";
    }

    /// <summary>Tudo o que a verificação leu da máquina. Separado da avaliação para poder ser testado sem Windows.</summary>
    public class DiagInput
    {
        public Status St = new Status();
        public string ControlUrl = "";          // servidor de controle em que o Tailscale está ("" = não deu para ler)
        public bool PanelChecked;
        public string PanelUrl = "";
        public string PanelLoginServer = "";    // o que o painel anuncia hoje como servidor de controle
        public string PanelError = "";
        public string AppVersion = "";
        public string LatestVersion = "";       // versão mais nova publicada pelo painel, se houver
        public bool? DnsOk;
        public bool? RdpEnabled;
        public bool? RdpListening;
        public bool? RdpFirewall;
    }

    /// <summary>
    /// "Verificar esta máquina": confere a configuração local e explica, em português, o que está errado e como corrigir.
    /// Só LÊ (registro, portas, firewall, status do Tailscale, painel): nunca altera nada na máquina.
    /// </summary>
    public static class Diagnostics
    {
        static string Host(string url)
        {
            url = (url ?? "").Trim();
            if (url.Length == 0) return "";
            Uri u;
            if (Uri.TryCreate(url, UriKind.Absolute, out u)) return u.Host.ToLowerInvariant();
            return url.TrimEnd('/').ToLowerInvariant();
        }

        static DiagCheck C(DiagLevel level, string title, string detail, string fix, string code)
        {
            return new DiagCheck { Level = level, Title = title, Detail = detail ?? "", Fix = fix ?? "", Code = code ?? "" };
        }

        /// <summary>Transforma o que foi lido em uma lista de verificações (sem acessar a máquina).</summary>
        public static List<DiagCheck> Evaluate(DiagInput i)
        {
            var r = new List<DiagCheck>();
            var st = i.St ?? new Status();

            // 1. Tailscale
            if (!st.Installed)
                r.Add(C(DiagLevel.Fail, "O Tailscale não está instalado", "O RGConnect usa o cliente Tailscale para a VPN.",
                    "Use Rede > Entrar em uma rede: o app instala sozinho (o Windows pede permissão de administrador).", "sem_tailscale"));
            else if (!st.ServiceOk)
                r.Add(C(DiagLevel.Fail, "O serviço do Tailscale não está respondendo", st.Error,
                    "Reinicie o computador. Se continuar, abra \"Serviços\" no Windows e inicie o serviço \"Tailscale\".", "servico_parado"));
            else
                r.Add(C(DiagLevel.Ok, "Tailscale instalado e rodando", st.ClientVersion.Length > 0 ? "Versão " + st.ClientVersion : "", "", ""));

            // 2. rede
            if (st.ServiceOk)
            {
                if (st.Connected)
                    r.Add(C(DiagLevel.Ok, "Conectado à rede " + (st.NetworkDisplay.Length > 0 ? st.NetworkDisplay : st.NetworkName),
                        "Esta máquina: " + st.SelfName + ", IP " + st.SelfIPv4, "", ""));
                else if (st.LoggedIn)
                    r.Add(C(DiagLevel.Info, "A VPN está desligada", "", "Clique em Ligar para voltar à rede.", ""));
                else
                    r.Add(C(DiagLevel.Info, "Esta máquina está fora de uma rede", "", "Use Rede > Entrar em uma rede.", ""));
            }

            // 3. servidor de controle (útil na troca de domínio: quem ficou no endereço antigo)
            if (st.Connected)
            {
                var cur = Host(i.ControlUrl);
                var anunciado = Host(i.PanelLoginServer);
                if (cur.Length == 0)
                    r.Add(C(DiagLevel.Info, "Não foi possível ler o servidor de controle em uso", "", "", ""));
                else if (anunciado.Length > 0 && cur != anunciado)
                {
                    var antigo = C(DiagLevel.Warn, "Esta máquina usa o servidor de controle antigo",
                        "Ela está conectada em " + cur + ", mas o painel agora anuncia " + anunciado + ". Enquanto o endereço antigo responder, ela continua funcionando.",
                        "Use o botão \"Mover para o servidor novo\": o app confere o endereço do painel, e entra de novo na mesma rede (você vai precisar da senha da rede).", "servidor_antigo");
                    antigo.Action = "migrar";
                    r.Add(antigo);
                }
                else
                    r.Add(C(DiagLevel.Ok, "Servidor de controle: " + cur, "", "", ""));
            }

            // 4. painel
            if (i.PanelChecked)
            {
                var err = i.PanelError ?? "";
                if (err.Length > 0)
                {
                    string detail = err;
                    string fix = "Confira o endereço do painel em Ferramentas > Configurações e a conexão com a internet.";
                    if (err.Contains("401"))
                    {
                        detail = "O endereço configurado respondeu \"não autorizado\" (401). Isso acontece quando ele é o do servidor de controle, e não o do painel.";
                        fix = "Em Configurações, use o endereço do painel (o que começa com vpn, por exemplo https://vpn.seudominio.com.br).";
                    }
                    r.Add(C(DiagLevel.Fail, "O app não alcança o painel (" + Host(i.PanelUrl) + ")", detail, fix, ""));
                }
                else
                    r.Add(C(DiagLevel.Ok, "O painel responde (" + Host(i.PanelUrl) + ")", "", "", ""));
            }

            // 5. caminhos até as outras máquinas
            if (st.Connected)
            {
                var online = st.Peers.Where(p => p.Online).ToList();
                if (online.Count == 0)
                    r.Add(C(DiagLevel.Info, "Nenhuma outra máquina está online para testar a conexão", "", "", ""));
                else
                {
                    var indiretas = online.Where(p => !p.Direct).ToList();
                    if (indiretas.Count == 0)
                        r.Add(C(DiagLevel.Ok, "Conexão direta com " + online.Count + " de " + online.Count + (online.Count == 1 ? " máquina online" : " máquinas online"), "", "", ""));
                    else
                        r.Add(C(DiagLevel.Info,
                            "Conexão direta com " + (online.Count - indiretas.Count) + " de " + online.Count + (online.Count == 1 ? " máquina online" : " máquinas online"),
                            "Sem caminho direto ainda: " + string.Join(", ", indiretas.Select(p => p.Name).Take(5)) +
                            ". É normal para quem não trocou tráfego há pouco; nesse caso a conexão passa pelo servidor (mais lento, mas funciona).", "", ""));
                }
            }

            // 6. avisos do próprio Tailscale
            if (st.Connected && st.Health.Count > 0)
                r.Add(C(DiagLevel.Warn, "O Tailscale informa " + (st.Health.Count == 1 ? "um aviso" : st.Health.Count + " avisos"),
                    string.Join("\n", st.Health.Take(3)),
                    "Costumam sumir sozinhos em alguns minutos. Se continuarem, saia da rede e entre de novo.", "tailscale_aviso"));

            // 7. nomes das máquinas
            if (st.Connected && i.DnsOk.HasValue)
            {
                if (i.DnsOk.Value) r.Add(C(DiagLevel.Ok, "Os nomes das máquinas resolvem", "", "", ""));
                else r.Add(C(DiagLevel.Warn, "Os nomes das máquinas não resolvem",
                    st.SelfDns + " não foi encontrado pelo Windows.",
                    "Use o IP no lugar do nome, ou saia da rede e entre de novo (o app liga o DNS da rede ao entrar).", "dns"));
            }

            // 8. Área de Trabalho Remota (receber conexões)
            if (!i.RdpEnabled.HasValue)
                r.Add(C(DiagLevel.Info, "Não foi possível verificar a Área de Trabalho Remota", "", "", ""));
            else if (!i.RdpEnabled.Value)
                r.Add(C(DiagLevel.Info, "A Área de Trabalho Remota está desligada neste PC",
                    "Só importa se alguém precisar acessar este PC por RDP.",
                    "Windows: Configurações > Sistema > Área de Trabalho Remota > Ativar. (O Windows Home não aceita receber conexões.)", "rdp_desligado"));
            else if (i.RdpListening == false)
                r.Add(C(DiagLevel.Warn, "A Área de Trabalho Remota está ligada, mas a porta 3389 não está escutando", "",
                    "Reinicie o computador ou o serviço \"Serviços de Área de Trabalho Remota\".", "rdp_porta"));
            else if (i.RdpFirewall == false)
                r.Add(C(DiagLevel.Warn, "O firewall do Windows não libera a Área de Trabalho Remota", "",
                    "Segurança do Windows > Firewall > Permitir um aplicativo > Área de Trabalho Remota (marque Privada e Pública).", "rdp_firewall"));
            else
                r.Add(C(DiagLevel.Ok, "Área de Trabalho Remota pronta para receber conexões",
                    i.RdpFirewall.HasValue ? "" : "(o firewall não pôde ser conferido)", "", ""));

            // 9. versão do app
            if (i.LatestVersion.Length > 0 && Updater.IsNewer(i.LatestVersion, i.AppVersion))
                r.Add(C(DiagLevel.Warn, "Há uma versão nova do RGConnect (" + i.LatestVersion + ")", "Esta é a " + i.AppVersion + ".",
                    "Ferramentas > Procurar atualização.", ""));
            else
                r.Add(C(DiagLevel.Ok, "RGConnect " + i.AppVersion, "", "", ""));

            return r;
        }

        /// <summary>Quantos itens pedem atenção (avisos e falhas). Informações não contam.</summary>
        public static int Problems(IEnumerable<DiagCheck> checks)
        {
            return checks.Count(c => c.Level == DiagLevel.Warn || c.Level == DiagLevel.Fail);
        }

        /// <summary>Códigos informados ao painel (sem repetir). Itens "Ok" nunca têm código.</summary>
        public static List<string> Codes(IEnumerable<DiagCheck> checks)
        {
            return checks.Where(c => c.Level != DiagLevel.Ok && c.Code.Length > 0).Select(c => c.Code).Distinct().ToList();
        }

        /// <summary>Texto para colar em uma conversa de suporte. Não inclui chaves, senhas nem convites.</summary>
        public static string Report(IEnumerable<DiagCheck> checks, DiagInput i, DateTime now)
        {
            var sb = new StringBuilder();
            sb.AppendLine("RGConnect " + i.AppVersion + " - verificação de " + now.ToString("yyyy-MM-dd HH:mm"));
            sb.AppendLine("Máquina: " + (i.St.SelfName.Length > 0 ? i.St.SelfName : Environment.MachineName) +
                (i.St.SelfIPv4.Length > 0 ? " (" + i.St.SelfIPv4 + ")" : "") +
                (i.St.NetworkName.Length > 0 ? " | Rede: " + i.St.NetworkName : ""));
            sb.AppendLine("Painel: " + i.PanelUrl);
            if (i.ControlUrl.Length > 0) sb.AppendLine("Servidor de controle em uso: " + i.ControlUrl);
            sb.AppendLine();
            foreach (var c in checks)
            {
                string tag = c.Level == DiagLevel.Ok ? "[ok]   " : c.Level == DiagLevel.Info ? "[info] " : c.Level == DiagLevel.Warn ? "[aviso]" : "[erro] ";
                sb.AppendLine(tag + " " + c.Title);
                if (c.Detail.Length > 0) foreach (var l in c.Detail.Split('\n')) sb.AppendLine("         " + l.Trim());
                if (c.Fix.Length > 0) sb.AppendLine("         Como corrigir: " + c.Fix);
            }
            return sb.ToString();
        }

        // ---------- leitura da máquina (Windows) ----------

        /// <summary>Lê da máquina tudo o que a avaliação precisa. Cada leitura que falha vira "desconhecido", nunca erro.</summary>
        public static DiagInput Collect(AppConfig cfg, Status st)
        {
            var i = new DiagInput { St = st, PanelUrl = cfg.PanelUrl, AppVersion = AppInfo.Version, PanelChecked = true };
            try { if (st.Connected) i.ControlUrl = TailscaleClient.GetControlUrl(); } catch (Exception) { }

            try
            {
                i.PanelLoginServer = PanelApi.GetLoginServer(cfg.PanelUrl);
                if (i.PanelLoginServer.Length == 0) i.PanelError = "O painel respondeu, mas sem o endereço do servidor de controle.";
            }
            catch (Exception e) { i.PanelError = e.Message; }

            try { var u = Updater.Check(cfg.PanelUrl); if (u != null) i.LatestVersion = u.Version; } catch (Exception) { }

            if (st.Connected && st.SelfDns.Length > 0)
            {
                try { i.DnsOk = Dns.GetHostAddresses(st.SelfDns).Any(a => a.ToString() == st.SelfIPv4); }
                catch (Exception) { i.DnsOk = false; }
            }

            ProbeRdp(i);
            return i;
        }

        const string FirewallScript =
            "(Get-NetFirewallPortFilter | Where-Object { $_.Protocol -eq 'TCP' -and $_.LocalPort -eq '3389' } | Get-NetFirewallRule | " +
            "Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' } | Measure-Object).Count";

        static void ProbeRdp(DiagInput i)
        {
            try
            {
                using (var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Terminal Server"))
                {
                    if (k == null) return;
                    var v = k.GetValue("fDenyTSConnections");
                    if (v == null) return;
                    i.RdpEnabled = Convert.ToInt32(v) == 0;
                }
            }
            catch (Exception) { return; }
            if (i.RdpEnabled != true) return;

            try { i.RdpListening = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(e => e.Port == 3389); }
            catch (Exception) { }

            try
            {
                var r = TailscaleClient.Run("powershell.exe", "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"" + FirewallScript + "\"", 25000);
                int n;
                var last = (r.Output ?? "").Trim().Split('\n').Last().Trim();
                if (r.ExitCode == 0 && int.TryParse(last, out n)) i.RdpFirewall = n > 0;
            }
            catch (Exception) { }
        }
    }
}
