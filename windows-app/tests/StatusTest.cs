using System;
using System.IO;
using System.Linq;
using RGConnectTray;

// Testes do núcleo do app (rodam no Linux com: ./tests/run.sh)
static class StatusTest
{
    static int fails;
    static void Check(bool ok, string what) { Console.WriteLine((ok ? "ok   " : "FAIL ") + what); if (!ok) fails++; }

    static int Main()
    {
        var json = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "status-sample.json"));
        var st = TailscaleClient.ParseStatus("aviso qualquer antes do json\n" + json);
        Check(st.ServiceOk, "serviço ok");
        Check(st.Connected, "conectado");
        Check(st.SelfName == "caixa01", "nome próprio: " + st.SelfName);
        Check(st.SelfIPv4 == "100.64.0.3", "IP próprio: " + st.SelfIPv4);
        Check(st.NetworkName == "loja-centro", "rede: " + st.NetworkName);
        Check(st.NetworkDisplay == "Loja Centro", "nome da rede: " + st.NetworkDisplay);
        Check(st.Peers.Count == 2, "2 máquinas");
        Check(st.Peers[0].Name == "gerencia" && st.Peers[0].Online, "online primeiro: " + st.Peers[0].Name);
        Check(st.Peers[1].Name == "caixa02" && !st.Peers[1].Online, "offline depois");
        Check(st.Peers[1].LastSeen.HasValue && st.Peers[1].LastSeen.Value.Year == 2026, "último contato");
        Check(st.Peers[0].IPv4 == "100.64.0.4", "IP do peer");

        Check(st.Peers[0].Routes.Count == 1, "rota do peer (sem a saída para internet)");
        int site; string cidr;
        Check(Routes.TryFromVia(st.Peers[0].Routes[0], out site, out cidr) && site == 7 && cidr == "192.168.0.0/24", "4via6 decodificado: " + cidr);
        Check(Routes.TryFromVia("fd7a:115c:a1e0:b1a:0:13:ad2:7300/120", out site, out cidr) && site == 19 && cidr == "10.210.115.0/24", "vetor do Headscale");
        string ex;
        Routes.Describe(st.Peers[0].Routes[0], out ex);
        Check(ex == "192-168-0-10-via-7", "exemplo de nome: " + ex);
        Routes.Describe("192.168.5.0/24", out ex);
        Check(ex == "192.168.5.10", "exemplo direto: " + ex);
        Check(!Routes.TryFromVia("192.168.5.0/24", out site, out cidr), "IPv4 não é via");

        Check(LocalLan.ToVia(7, "10.1.1.0/24") == "fd7a:115c:a1e0:b1a:0:7:a01:100/120", "ToVia igual à documentação do Tailscale");
        Check(LocalLan.ToVia(19, "10.210.115.0/24") == "fd7a:115c:a1e0:b1a:0:13:ad2:7300/120", "ToVia igual ao teste do Headscale");
        Check(LocalLan.IsPrivate(0xC0A80000) && !LocalLan.IsPrivate(0x08080800), "faixas privadas");
        Check(LocalLan.Detect() != null, "detecção de redes locais não falha");

        Check(Updater.IsNewer("1.10.0", "1.9.3") && !Updater.IsNewer("1.2.0", "1.2.0") && !Updater.IsNewer("lixo", "1.0.0"), "comparação de versões");
        var exe = System.Text.Encoding.ASCII.GetBytes("MZ conteudo do exe");
        var withTrailer = new byte[exe.Length + 40];
        Array.Copy(exe, withTrailer, exe.Length);
        var tr = System.Text.Encoding.UTF8.GetBytes("\n#RGCONNECT-CONFIG#{\"panelUrl\":\"x\"}\n");
        Array.Copy(tr, 0, withTrailer, exe.Length, tr.Length);
        Array.Resize(ref withTrailer, exe.Length + tr.Length);
        string sha;
        using (var h = System.Security.Cryptography.SHA256.Create())
            sha = BitConverter.ToString(h.ComputeHash(exe)).Replace("-", "").ToLowerInvariant();
        Check(Updater.VerifyDownload(withTrailer, sha), "hash do download ignora o bloco de configuração");
        Check(!Updater.VerifyDownload(withTrailer, new string('0', 64)), "hash errado é recusado");

        var off = TailscaleClient.ParseStatus("{\"BackendState\":\"NeedsLogin\",\"Self\":{\"HostName\":\"pc\"},\"Peer\":null,\"User\":null}");
        Check(!off.Connected && !off.LoggedIn, "NeedsLogin");
        var down = TailscaleClient.ParseStatus("failed to connect to local tailscaled; it doesn't appear to be running");
        Check(!down.ServiceOk && down.Error.Contains("tailscaled"), "serviço parado");

        // configuração embutida no final do exe
        var cfg = AppConfig.Load();
        Check(cfg.PanelUrl == "https://vpn.teste.sslip.io", "config embutida: " + cfg.PanelUrl);
        Check(cfg.LoginServer == "https://hs.teste.sslip.io", "login server embutido: " + cfg.LoginServer);

        // editor do instalador do Tailscale
        Check(TailscaleClient.IsTrustedPublisher("CN=Tailscale Inc., O=Tailscale Inc., L=Toronto, S=Ontario, C=CA"), "editor Tailscale aceito");
        Check(TailscaleClient.IsTrustedPublisher("CN=Tailscale Inc."), "editor só com CN aceito");
        Check(TailscaleClient.IsTrustedPublisher("O=\"Tailscale Inc.\", C=CA"), "editor entre aspas aceito");
        Check(!TailscaleClient.IsTrustedPublisher(""), "editor vazio recusado");
        Check(!TailscaleClient.IsTrustedPublisher(null), "editor nulo recusado");
        Check(!TailscaleClient.IsTrustedPublisher("CN=Evil Corp, O=Not Tailscale Inc., C=US"), "O com prefixo recusado");
        Check(!TailscaleClient.IsTrustedPublisher("CN=Evil Corp, OU=Tailscale Inc."), "OU recusado");
        Check(!TailscaleClient.IsTrustedPublisher("CN=Tailscale Inc.x, O=Evil"), "CN com sufixo recusado");
        Check(!TailscaleClient.IsTrustedPublisher("CN=Evil, L=Tailscale Inc."), "campo de cidade recusado");

        // ---------- verificar esta máquina ----------
        var viva = TailscaleClient.ParseStatus("{\"Version\":\"1.82.0\",\"BackendState\":\"Running\",\"Health\":[\"aviso um\",\"aviso dois\"],\"Self\":{\"HostName\":\"pc\",\"DNSName\":\"pc.rgconnect.internal.\",\"TailscaleIPs\":[\"100.64.0.3\"],\"UserID\":5}," +
            "\"Peer\":{\"k1\":{\"ID\":\"7\",\"HostName\":\"a\",\"DNSName\":\"a.rgconnect.internal.\",\"Online\":true,\"CurAddr\":\"203.0.113.5:41641\",\"Relay\":\"\"}," +
            "\"k2\":{\"ID\":\"8\",\"HostName\":\"b\",\"DNSName\":\"b.rgconnect.internal.\",\"Online\":true,\"CurAddr\":\"\",\"Relay\":\"sao\"}},\"User\":{\"5\":{\"LoginName\":\"nca\",\"DisplayName\":\"NCA\"}}}");
        Check(viva.ClientVersion == "1.82.0" && viva.Health.Count == 2, "versão do cliente e avisos do Tailscale lidos");
        Check(viva.Peers.Count == 2 && viva.Peers.Exists(p => p.Name == "a" && p.Direct) && viva.Peers.Exists(p => p.Name == "b" && !p.Direct && p.Relay == "sao"), "caminho direto x retransmissor por máquina");
        Check(TailscaleClient.ParseControlUrl("{\n \"ControlURL\": \"https://hs.exemplo.tech/\",\n \"WantRunning\": true\n}") == "https://hs.exemplo.tech", "ControlURL lido (sem a barra final)");
        Check(TailscaleClient.ParseControlUrl("") == "" && TailscaleClient.ParseControlUrl("erro qualquer") == "" && TailscaleClient.ParseControlUrl("{lixo") == "", "ControlURL ilegível vira vazio");

        Func<Status, DiagInput> entrada = s => new DiagInput { St = s, AppVersion = "1.3.0", PanelUrl = "https://vpn.exemplo.tech", PanelChecked = true,
            PanelLoginServer = "https://hs.exemplo.tech", ControlUrl = "https://hs.exemplo.tech", DnsOk = true, RdpEnabled = true, RdpListening = true, RdpFirewall = true };
        Func<System.Collections.Generic.List<DiagCheck>, string, DiagCheck> acha = (l, t) => l.Find(c => c.Title.Contains(t));
        var bem = viva; bem.Health = new System.Collections.Generic.List<string>(); bem.Peers.ForEach(p => p.Direct = true);

        var ok = Diagnostics.Evaluate(entrada(bem));
        Check(Diagnostics.Problems(ok) == 0 && Diagnostics.Codes(ok).Count == 0, "máquina saudável: nenhum problema e nenhum código para o painel");
        Check(ok.TrueForAll(c => c.Level == DiagLevel.Ok), "máquina saudável: tudo verde");

        var semTs = Diagnostics.Evaluate(new DiagInput { St = new Status { Installed = false }, AppVersion = "1.3.0" });
        Check(acha(semTs, "não está instalado") != null && acha(semTs, "não está instalado").Level == DiagLevel.Fail && Diagnostics.Codes(semTs).Contains("sem_tailscale"), "sem Tailscale: falha com código");
        var parado = Diagnostics.Evaluate(new DiagInput { St = new Status { Installed = true, ServiceOk = false, Error = "tailscaled parado" }, AppVersion = "1.3.0" });
        Check(acha(parado, "serviço do Tailscale") != null && Diagnostics.Codes(parado).Contains("servico_parado"), "serviço parado: falha com código");

        var antigo = entrada(bem); antigo.ControlUrl = "https://hs.179.66.139.189.sslip.io";
        var rAntigo = Diagnostics.Evaluate(antigo);
        Check(acha(rAntigo, "servidor de controle antigo") != null && Diagnostics.Codes(rAntigo).Contains("servidor_antigo") && Diagnostics.Problems(rAntigo) == 1, "servidor antigo: aviso com código (o caso da troca de domínio)");
        antigo.ControlUrl = "HTTPS://HS.EXEMPLO.TECH:443/";
        Check(Diagnostics.Problems(Diagnostics.Evaluate(antigo)) == 0, "mesmo servidor com maiúsculas, porta e barra: não é antigo");
        antigo.ControlUrl = ""; antigo.PanelLoginServer = "";
        Check(Diagnostics.Problems(Diagnostics.Evaluate(antigo)) == 0, "sem como comparar: não acusa nada");

        var p401 = entrada(bem); p401.PanelError = "O servidor respondeu com erro 401."; p401.PanelLoginServer = "";
        var rp = Diagnostics.Evaluate(p401);
        var cp = acha(rp, "não alcança o painel");
        Check(cp != null && cp.Level == DiagLevel.Fail && cp.Detail.Contains("401") && cp.Fix.Contains("vpn"), "painel com 401: explica que o endereço é o do servidor de controle");
        Check(!Diagnostics.Codes(rp).Contains("painel"), "falha de painel não vira código (a máquina não conseguiria informar)");
        var semNet = entrada(bem); semNet.PanelError = "Não foi possível falar com o servidor: sem conexão";
        Check(acha(Diagnostics.Evaluate(semNet), "não alcança o painel").Detail.Contains("sem conexão"), "painel fora do alcance: mostra o motivo");

        var indiretas = entrada(bem); bem.Peers.ForEach(p => p.Direct = false);
        var rInd = Diagnostics.Evaluate(indiretas);
        var ci = acha(rInd, "Conexão direta com 0 de 2");
        Check(ci != null && ci.Level == DiagLevel.Info && Diagnostics.Problems(rInd) == 0, "sem caminho direto: só informa (é normal, não conta como problema)");
        bem.Peers.ForEach(p => p.Direct = true);

        var sick = entrada(bem); sick.St = new Status { Installed = true, ServiceOk = true, BackendState = "Running", SelfName = "pc", SelfDns = "pc.rgconnect.internal", SelfIPv4 = "100.64.0.3", Health = new System.Collections.Generic.List<string> { "x", "y" } };
        sick.DnsOk = false;
        var rSick = Diagnostics.Evaluate(sick);
        Check(Diagnostics.Codes(rSick).Contains("tailscale_aviso") && Diagnostics.Codes(rSick).Contains("dns"), "avisos do Tailscale e DNS: viram códigos");
        Check(acha(rSick, "informa 2 avisos") != null, "plural dos avisos do Tailscale");

        var rdpOff = entrada(bem); rdpOff.RdpEnabled = false; rdpOff.RdpListening = null; rdpOff.RdpFirewall = null;
        var rOff = Diagnostics.Evaluate(rdpOff);
        Check(acha(rOff, "desligada neste PC").Level == DiagLevel.Info && Diagnostics.Problems(rOff) == 0 && Diagnostics.Codes(rOff).Contains("rdp_desligado"), "RDP desligado: informação (não é problema), com código para o painel");
        var rdpPorta = entrada(bem); rdpPorta.RdpListening = false;
        Check(Diagnostics.Codes(Diagnostics.Evaluate(rdpPorta)).Contains("rdp_porta") && Diagnostics.Problems(Diagnostics.Evaluate(rdpPorta)) == 1, "RDP ligado sem a porta 3389: aviso");
        var rdpFw = entrada(bem); rdpFw.RdpFirewall = false;
        Check(Diagnostics.Codes(Diagnostics.Evaluate(rdpFw)).Contains("rdp_firewall"), "RDP bloqueado no firewall: aviso");
        var rdpNull = entrada(bem); rdpNull.RdpEnabled = null;
        Check(Diagnostics.Problems(Diagnostics.Evaluate(rdpNull)) == 0 && acha(Diagnostics.Evaluate(rdpNull), "Não foi possível verificar") != null, "RDP não verificável: não acusa nada");
        var rdpSemFw = entrada(bem); rdpSemFw.RdpFirewall = null;
        Check(acha(Diagnostics.Evaluate(rdpSemFw), "pronta para receber").Detail.Contains("firewall não pôde"), "firewall não conferido é dito, sem acusar");

        var velho = entrada(bem); velho.LatestVersion = "1.4.0";
        Check(Diagnostics.Problems(Diagnostics.Evaluate(velho)) == 1 && acha(Diagnostics.Evaluate(velho), "versão nova") != null && Diagnostics.Codes(Diagnostics.Evaluate(velho)).Count == 0, "versão nova disponível: aviso, sem código (o painel já mostra)");
        velho.LatestVersion = "1.3.0";
        Check(Diagnostics.Problems(Diagnostics.Evaluate(velho)) == 0, "versão igual não é aviso");

        var fora = Diagnostics.Evaluate(new DiagInput { St = new Status { Installed = true, ServiceOk = true, BackendState = "NeedsLogin" }, AppVersion = "1.3.0" });
        Check(acha(fora, "fora de uma rede") != null && Diagnostics.Problems(fora) == 0 && acha(fora, "servidor de controle") == null, "fora de uma rede: só informa, sem checar servidor/DNS/conexões");


        // ---------- mover para o servidor novo ----------
        Check(Migration.Origin("https://vpn.exemplo.tech") == "https://vpn.exemplo.tech", "endereço https simples fica como está");
        Check(Migration.Origin("HTTPS://VPN.Exemplo.TECH/") == "https://vpn.exemplo.tech", "maiúsculas e barra final são normalizadas");
        Check(Migration.Origin("https://vpn.exemplo.tech:443") == "https://vpn.exemplo.tech", "porta 443 some");
        Check(Migration.Origin("https://vpn.exemplo.tech:8443") == "https://vpn.exemplo.tech:8443", "outra porta fica");
        foreach (var ruim in new[] { "http://vpn.exemplo.tech", "ftp://x.com", "javascript:alert(1)", "https://user:senha@host.com", "https://host.com/admin",
                                     "https://host.com/?a=1", "https://host.com/#x", "vpn.exemplo.tech", "", "   ", null })
            Check(Migration.Origin(ruim) == "", "endereço recusado: " + (ruim ?? "(nulo)"));
        Check(Migration.Host("https://hs.exemplo.tech/") == "hs.exemplo.tech" && Migration.Host("lixo") == "lixo", "só o nome do servidor para mostrar");

        Func<Status> conectada = () => new Status { Installed = true, ServiceOk = true, BackendState = "Running", NetworkName = "rederogerio", SelfHost = "NOT-ROGERIO", SelfName = "not-rogerio" };
        const string SSLIP_HS = "https://hs.179.66.139.189.sslip.io";
        const string SSLIP_VPN = "https://vpn.179.66.139.189.sslip.io";
        var plano = Migration.Plan(conectada(), SSLIP_HS, SSLIP_VPN, "https://vpn.rgconnect.tech", "https://hs.rgconnect.tech");
        Check(plano.Needed && plano.Error == "" && plano.PanelChanges, "servidor antigo e painel antigo: há o que mover, e o painel também muda");
        Check(plano.NewLoginServer == "https://hs.rgconnect.tech" && plano.NewPanelUrl == "https://vpn.rgconnect.tech" && plano.OldLoginServer == SSLIP_HS, "plano: de onde para onde");
        Check(plano.Network == "rederogerio" && plano.Hostname == "not-rogerio", "plano: mesma rede e mesmo nome da máquina (em minúsculas)");

        var igual = Migration.Plan(conectada(), "HTTPS://HS.RGCONNECT.TECH:443/", SSLIP_VPN, "https://vpn.rgconnect.tech", "https://hs.rgconnect.tech");
        Check(!igual.Needed && igual.Error == "" && igual.Reason.Contains("já usa"), "já está no servidor atual (mesmo com maiúsculas, porta e barra): nada a mover");
        var soServidor = Migration.Plan(conectada(), SSLIP_HS, "https://vpn.rgconnect.tech", "https://vpn.rgconnect.tech", "https://hs.rgconnect.tech");
        Check(soServidor.Needed && !soServidor.PanelChanges, "painel já é o novo: só o servidor de controle muda");
        var painelInseguro = Migration.Plan(conectada(), SSLIP_HS, SSLIP_VPN, "http://vpn.rgconnect.tech", "https://hs.rgconnect.tech");
        Check(painelInseguro.Needed && !painelInseguro.PanelChanges && painelInseguro.NewPanelUrl == SSLIP_VPN, "painel anunciado sem https: ignora e mantém o atual");
        var painelAusente = Migration.Plan(conectada(), SSLIP_HS, SSLIP_VPN, "", "https://hs.rgconnect.tech");
        Check(painelAusente.Needed && painelAusente.NewPanelUrl == SSLIP_VPN, "painel não anunciou endereço: mantém o atual");

        foreach (var login in new[] { "", "http://hs.rgconnect.tech", "https://u:p@hs.rgconnect.tech", "hs.rgconnect.tech" })
        {
            var e = Migration.Plan(conectada(), SSLIP_HS, SSLIP_VPN, "https://vpn.rgconnect.tech", login);
            Check(!e.Needed && e.Error.Contains("endereço seguro"), "servidor de controle anunciado inválido recusado: '" + login + "'");
        }
        var semLeitura = Migration.Plan(conectada(), "", SSLIP_VPN, "https://vpn.rgconnect.tech", "https://hs.rgconnect.tech");
        Check(!semLeitura.Needed && semLeitura.Reason.Contains("Não foi possível ler"), "sem conseguir ler o servidor em uso: não muda nada");
        var desligada = conectada(); desligada.BackendState = "Stopped";
        Check(!Migration.Plan(desligada, SSLIP_HS, SSLIP_VPN, "https://vpn.rgconnect.tech", "https://hs.rgconnect.tech").Needed, "VPN desligada: não migra");
        Check(!Migration.Plan(null, SSLIP_HS, SSLIP_VPN, "https://vpn.rgconnect.tech", "https://hs.rgconnect.tech").Needed, "sem status: não migra, sem quebrar");
        var semRede = conectada(); semRede.NetworkName = "";
        Check(Migration.Plan(semRede, SSLIP_HS, SSLIP_VPN, "https://vpn.rgconnect.tech", "https://hs.rgconnect.tech").Error.Contains("em que rede"), "sem saber a rede: erro explicado");
        Check(Migration.Plan(conectada(), SSLIP_HS, "", "", "https://hs.rgconnect.tech").Error.Contains("painel não é válido"), "nenhum endereço de painel válido: erro");

        // a janela "Verificar esta máquina" oferece o botão só para o servidor antigo
        var antiga = entrada(bem); antiga.ControlUrl = SSLIP_HS;
        var rAnt = Diagnostics.Evaluate(antiga);
        Check(rAnt.FindAll(c => c.Action == "migrar").Count == 1 && acha(rAnt, "servidor de controle antigo").Action == "migrar", "servidor antigo: oferece a ação \"migrar\"");
        Check(Diagnostics.Evaluate(entrada(bem)).TrueForAll(c => c.Action == ""), "máquina saudável: nenhuma ação oferecida");

        var rel = Diagnostics.Report(rSick, sick, new DateTime(2026, 11, 26, 14, 5, 0));
        Check(rel.Contains("RGConnect 1.3.0") && rel.Contains("2026-11-26 14:05") && rel.Contains("[aviso]") && rel.Contains("Como corrigir:") && rel.Contains("100.64.0.3"), "relatório tem versão, data, máquina, itens e como corrigir");
        Check(!rel.Contains("authkey") && !rel.Contains("senha") && !rel.Contains("convite"), "relatório não leva chave, senha nem convite");
        Check(Diagnostics.Codes(rSick).Distinct().Count() == Diagnostics.Codes(rSick).Count, "códigos sem repetição");
        Console.WriteLine(fails == 0 ? "TODOS OS TESTES PASSARAM" : fails + " FALHA(S)");
        return fails == 0 ? 0 : 1;
    }
}
