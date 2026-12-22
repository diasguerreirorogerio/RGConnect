using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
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


        // ---------- saúde do Windows (1.11) ----------
        Check(!Diagnostics.TailscaleTooOld("1.82.0") && !Diagnostics.TailscaleTooOld("1.80.0") && !Diagnostics.TailscaleTooOld("1.90.1-t3a2b"), "Tailscale atual não é antigo");
        Check(Diagnostics.TailscaleTooOld("1.78.3") && Diagnostics.TailscaleTooOld("1.66.4-tabc") && Diagnostics.TailscaleTooOld("0.99"), "Tailscale antes do 1.80 é antigo");
        Check(!Diagnostics.TailscaleTooOld("") && !Diagnostics.TailscaleTooOld(null) && !Diagnostics.TailscaleTooOld("lixo") && !Diagnostics.TailscaleTooOld("1") && !Diagnostics.TailscaleTooOld("1.x.3"), "versão ilegível não acusa");
        var tsVelho = entrada(bem); tsVelho.St = TailscaleClient.ParseStatus("{\"Version\":\"1.70.0\",\"BackendState\":\"Running\",\"Self\":{\"HostName\":\"pc\",\"TailscaleIPs\":[\"100.64.0.3\"]}}");
        tsVelho.DnsOk = null;
        var rTs = Diagnostics.Evaluate(tsVelho);
        Check(Diagnostics.Codes(rTs).Contains("tailscale_antigo") && acha(rTs, "é antigo (versão 1.70.0)").Level == DiagLevel.Warn, "Tailscale antigo: aviso com código");

        int? dias; bool? av;
        Diagnostics.ParseWindowsProbe("HF=12\r\nAV=397568\r\n", out dias, out av);
        Check(dias == 12 && av == true, "Defender ligado (0x061100) e 12 dias desde a atualização");
        Diagnostics.ParseWindowsProbe("HF=80\nAV=393472", out dias, out av);
        Check(dias == 80 && av == false, "antivírus desligado (0x060100)");
        Diagnostics.ParseWindowsProbe("HF=3\nAV=393472,266240", out dias, out av);
        Check(av == true, "um desligado e outro ligado (0x041000): conta como ligado");
        Diagnostics.ParseWindowsProbe("HF=\nAV=", out dias, out av);
        Check(dias == null && av == null, "sem leitura (Windows Server, sem permissão): não sabe, não acusa");
        Diagnostics.ParseWindowsProbe("lixo\nHF=-4\nAV=abc", out dias, out av);
        Check(dias == null && av == null, "saída estranha: não sabe");
        Diagnostics.ParseWindowsProbe(null, out dias, out av);
        Check(dias == null && av == null, "sem saída: não sabe");

        var win = entrada(bem); win.RebootPending = true; win.DaysSinceUpdate = 60; win.AntivirusOn = false;
        var rWin = Diagnostics.Evaluate(win);
        var cWin = Diagnostics.Codes(rWin);
        Check(cWin.Contains("reinicio_pendente") && cWin.Contains("windows_desatualizado") && cWin.Contains("antivirus_desligado") && Diagnostics.Problems(rWin) == 3,
            "reinício pendente, 60 dias sem atualização e antivírus desligado: três avisos com código");
        Check(acha(rWin, "sem atualizações há 60 dias") != null, "diz há quantos dias");
        var winOk = entrada(bem); winOk.RebootPending = false; winOk.DaysSinceUpdate = 45; winOk.AntivirusOn = true;
        var rWinOk = Diagnostics.Evaluate(winOk);
        Check(Diagnostics.Problems(rWinOk) == 0 && acha(rWinOk, "Antivírus ligado") != null && acha(rWinOk, "há 45 dias") != null, "45 dias e antivírus ligado: tudo verde");
        var winNull = entrada(bem);
        Check(Diagnostics.Problems(Diagnostics.Evaluate(winNull)) == 0 && acha(Diagnostics.Evaluate(winNull), "ntivírus") == null, "sem leitura do Windows: não mostra nem acusa");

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

        // ---------- status das máquinas, latência, sessões, reconexão e atualização assinada (1.5.0) ----------
        Check(st.Peers[0].Active && st.Peers[0].RxBytes == 123456789012L && st.Peers[0].TxBytes == 2048, "peer ativo e bytes (número grande) lidos");
        Check(!st.Peers[1].Active && st.Peers[1].RxBytes == 0, "peer sem tráfego");
        Check(st.Peers[0].LatencyMs == -1, "latência começa desconhecida");

        var pg = Latency.Parse("pong from caixa02 (100.64.0.5) via DERP(sao) in 45ms");
        Check(pg.Ok && pg.Ms == 45 && !pg.Direct && pg.Relay == "sao", "ping via servidor retransmissor: " + pg.Ms);
        pg = Latency.Parse("aviso\npong from gerencia (100.64.0.4) via 189.6.10.20:41641 in 12.6ms\n");
        Check(pg.Ok && pg.Ms == 13 && pg.Direct, "ping direto (arredonda)");
        pg = Latency.Parse("pong from gerencia (100.64.0.4) via [2804:14c::1]:41641 in 8ms");
        Check(pg.Ok && pg.Ms == 8 && pg.Direct, "ping direto por IPv6");
        Check(!Latency.Parse("ping \"100.64.0.9\" timed out").Ok && !Latency.Parse("").Ok && !Latency.Parse(null).Ok, "sem resposta / vazio");
        Check(Latency.StatusText(new Peer { Online = true, LatencyMs = 45 }) == "online, 45 ms", "status com latência");
        Check(Latency.StatusText(new Peer { Online = true }) == "online" && Latency.StatusText(new Peer { Online = true, LatencyMs = -2 }) == "online, sem ping"
              && Latency.StatusText(new Peer { Online = false, LatencyMs = 10 }) == "", "status: ainda não medida, sem resposta e offline");
        var tip = Latency.TrayTip(st, "Loja Centro · 100.64.0.3");
        Check(tip == "RGConnect: Loja Centro · 100.64.0.3 · 1/2 online", "dica da bandeja com máquinas online: " + tip);
        Check(Latency.TrayTip(st, new string('x', 100)).Length == 63, "dica da bandeja cabe em 63 caracteres");
        Check(Latency.TrayTip(new Status(), "Desligado") == "RGConnect: Desligado", "dica sem contagem quando desconectado");

        var t0 = new DateTime(2026, 12, 12, 10, 0, 0, DateTimeKind.Utc);
        Func<string, bool, Peer> pe = (ip, active) => new Peer { IPv4 = ip, Name = "m" + ip.Substring(ip.Length - 1), Active = active };
        var ctr = new ConnTracker();
        ctr.Update(new[] { pe("100.64.0.4", true), pe("100.64.0.5", false) }, t0);
        Check(ctr.OpenCount == 1, "sessão aberta para a máquina ativa");
        ctr.Update(new[] { pe("100.64.0.4", true) }, t0.AddMinutes(5));
        ctr.Update(new[] { pe("100.64.0.4", false) }, t0.AddMinutes(6));            // pausa curta
        ctr.Update(new[] { pe("100.64.0.4", true) }, t0.AddMinutes(7));             // volta antes de 2 min: mesma sessão
        ctr.Update(new[] { pe("100.64.0.4", false) }, t0.AddMinutes(10));
        Check(ctr.TakeFinished().Count == 0, "pausa curta não encerra (aguarda 2 minutos)");
        ctr.Update(new Peer[0], t0.AddMinutes(12));
        var fin = ctr.TakeFinished();
        Check(fin.Count == 1 && fin[0].Start == t0 && fin[0].End == t0.AddMinutes(10) && fin[0].PeerIp == "100.64.0.4", "pausas curtas juntadas numa sessão de 10 min");
        Check(ctr.TakeFinished().Count == 0, "fila esvazia depois de pegar");
        ctr.Update(new[] { pe("100.64.0.5", true) }, t0.AddMinutes(20));
        ctr.Update(new[] { pe("100.64.0.5", false) }, t0.AddMinutes(20).AddSeconds(10));
        ctr.Update(new Peer[0], t0.AddMinutes(25));
        Check(ctr.TakeFinished().Count == 0, "sessão de 10 segundos é descartada");
        ctr.Update(new[] { pe("100.64.0.5", true), new Peer { IPv4 = "", Active = true }, null }, t0.AddMinutes(30));
        ctr.CloseAll(t0.AddMinutes(31));
        fin = ctr.TakeFinished();
        Check(fin.Count == 1 && fin[0].Seconds == 60 && ctr.OpenCount == 0, "fechar o app ou desligar a VPN encerra a sessão aberta");
        ctr.Requeue(fin);
        Check(ctr.TakeFinished().Count == 1, "falha no envio: sessão volta para a fila");
        Check(ConnTracker.Iso(t0) == "2026-12-12T10:00:00Z", "data em ISO (UTC)");

        var rpo = new ReconnectPolicy();
        Func<string, Status> stt = bs => new Status { Installed = true, ServiceOk = true, BackendState = bs };
        Check(rpo.ShouldTry(stt("Stopped"), true, false, t0), "desligada sem pedir: tenta religar");
        Check(!rpo.ShouldTry(stt("Stopped"), true, true, t0), "a pessoa desligou pelo app: não religa");
        Check(!rpo.ShouldTry(stt("Stopped"), false, false, t0), "opção desligada: não religa");
        Check(!rpo.ShouldTry(stt("NeedsLogin"), true, false, t0) && !rpo.ShouldTry(stt("Running"), true, false, t0) && !rpo.ShouldTry(stt("Starting"), true, false, t0), "fora da rede, ligada ou ligando: não mexe");
        Check(!rpo.ShouldTry(new Status { Installed = true, ServiceOk = false, BackendState = "Stopped" }, true, false, t0) && !rpo.ShouldTry(null, true, false, t0), "serviço parado ou sem status: não tenta o up");
        Check(rpo.OnResult(false, t0), "primeira falha: avisa a pessoa");
        Check(!rpo.ShouldTry(stt("Stopped"), true, false, t0.AddSeconds(29)) && rpo.ShouldTry(stt("Stopped"), true, false, t0.AddSeconds(30)), "espera 30 s depois da 1ª falha");
        Check(!rpo.OnResult(false, t0) && rpo.NextAttemptUtc == t0.AddSeconds(60), "2ª falha: espera 60 s e não avisa de novo");
        rpo.OnResult(false, t0); rpo.OnResult(false, t0); rpo.OnResult(false, t0);
        Check(rpo.NextAttemptUtc == t0.AddMinutes(5) && rpo.Failures == 5, "espera máxima de 5 minutos");
        rpo.ShouldTry(stt("Running"), true, false, t0);
        Check(rpo.Failures == 0 && rpo.ShouldTry(stt("Stopped"), true, false, t0), "conectou: zera as tentativas");
        Check(!rpo.OnResult(true, t0) && rpo.Failures == 0, "religou: zera");
        var down2 = new Status { Installed = true, ServiceOk = false };
        Check(rpo.ShouldWarnService(down2, true) && !rpo.ShouldWarnService(down2, true), "serviço parado: avisa uma vez só");
        Check(!rpo.ShouldWarnService(stt("Running"), true) && rpo.ShouldWarnService(down2, true), "serviço voltou e caiu de novo: avisa de novo");
        Check(!new ReconnectPolicy().ShouldWarnService(down2, false) && !new ReconnectPolicy().ShouldWarnService(new Status(), true), "opção desligada ou cliente não instalado: não avisa");
        Check(ReconnectPolicy.ServiceFixScript.Contains("start= auto") && ReconnectPolicy.ServiceFixScript.Contains("sc failure Tailscale") && ReconnectPolicy.ServiceFixScript.EndsWith("sc start Tailscale"), "comandos do serviço: início automático e reinício se cair");
        Check(TailscaleClient.CmdLine(TailscaleClient.ScriptPrefix("a & b"), @"C:\t\x.log") == "/c \"(a & b) > \"C:\\t\\x.log\" 2>&1\"", "linha do cmd agrupa os comandos e redireciona tudo");
        Check(TailscaleClient.CmdLine("/c \"\"C:\\ts.exe\" up", "L") == "/c \"\"C:\\ts.exe\" up > \"L\" 2>&1\"", "linha do cmd do tailscale continua igual");

        // atualização assinada
        Check(Updater.SignedMessage("1.5.0", "ABC") == "RGConnect|1.5.0|abc", "texto assinado amarra versão e hash");
        var fx = Json.Parse(File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "update-signature.json")));
        var fxKey = Json.Str(fx, "publicKeyXml");
        var fxInfo = new UpdateInfo { Version = Json.Str(fx, "version"), Sha256 = Json.Str(fx, "sha256"), Signature = Json.Str(fx, "signature") };
        Check(Updater.VerifySignature(fxInfo, fxKey), "assinatura feita pelo scripts/assinar-app.sh (openssl) é aceita pelo app");
        Check(!Updater.VerifySignature(new UpdateInfo { Version = "9.9.8", Sha256 = fxInfo.Sha256, Signature = fxInfo.Signature }, fxKey), "outra versão com a mesma assinatura: recusada");
        Check(!Updater.VerifySignature(new UpdateInfo { Version = fxInfo.Version, Sha256 = new string('0', 64), Signature = fxInfo.Signature }, fxKey), "outro exe com a mesma assinatura: recusado");
        Check(!Updater.VerifySignature(fxInfo, "") && !Updater.VerifySignature(new UpdateInfo { Version = "9.9.9", Sha256 = fxInfo.Sha256 }, fxKey), "sem chave embutida ou sem assinatura: recusa");
        Check(!Updater.VerifySignature(new UpdateInfo { Version = "9.9.9", Sha256 = fxInfo.Sha256, Signature = "lixo%%" }, fxKey) && !Updater.VerifySignature(fxInfo, "<RSAKeyValue>quebrada"), "assinatura ou chave inválida: recusa sem quebrar");
        using (var outra = new System.Security.Cryptography.RSACryptoServiceProvider(2048))
        {
            outra.PersistKeyInCsp = false;
            var falsa = Convert.ToBase64String(outra.SignData(System.Text.Encoding.UTF8.GetBytes(Updater.SignedMessage("9.9.9", fxInfo.Sha256)),
                System.Security.Cryptography.HashAlgorithmName.SHA256, System.Security.Cryptography.RSASignaturePadding.Pkcs1));
            Check(!Updater.VerifySignature(new UpdateInfo { Version = "9.9.9", Sha256 = fxInfo.Sha256, Signature = falsa }, fxKey), "assinatura de outra chave: recusada");
            Check(Updater.VerifySignature(new UpdateInfo { Version = "9.9.9", Sha256 = fxInfo.Sha256, Signature = falsa }, outra.ToXmlString(false)), "mesma chave da assinatura: aceita");
        }
        Check(Updater.CanInstallSilently(fxInfo, true, fxKey), "versão nova e assinada: atualiza sem perguntar");
        Check(!Updater.CanInstallSilently(fxInfo, false, fxKey), "opção desligada: pergunta");
        Check(!Updater.CanInstallSilently(fxInfo, true, UpdateKey.PublicKeyXml.Length > 0 ? "" : UpdateKey.PublicKeyXml), "sem chave embutida: pergunta");
        Check(!Updater.CanInstallSilently(new UpdateInfo { Version = "1.0.0", Sha256 = fxInfo.Sha256, Signature = fxInfo.Signature }, true, fxKey), "versão mais antiga: nunca");

        var cfgPadrao = new AppConfig();
        Check(cfgPadrao.AutoReconnect && cfgPadrao.AutoUpdate && !cfgPadrao.UserOff, "padrões: religar e atualizar ligados, sem desligado manual");
        // Windows sem suporte (7, 8, 8.1): o app avisa e não tenta instalar o Tailscale
        Check(OsSupport.IsSupported(10) && !OsSupport.IsSupported(6), "Windows 10/11 aceito; 7 e 8 recusados");
        int oma, omi;
        Check(OsSupport.ParseCurrentVersion("6.1", out oma, out omi) && oma == 6 && omi == 1, "lê CurrentVersion 6.1");
        Check(!OsSupport.ParseCurrentVersion("", out oma, out omi) && !OsSupport.ParseCurrentVersion("x", out oma, out omi), "CurrentVersion vazio ou estranho: não lê (não bloqueia)");
        Check(OsSupport.Name(6, 1) == "Windows 7" && OsSupport.Name(6, 3) == "Windows 8.1", "nomes do Windows 7 e 8.1");
        Check(OsSupport.Message(6, 1).Contains("Windows 7") && OsSupport.Message(6, 1).Contains("Compartilhar a rede local"), "mensagem diz a versão e a alternativa");
        Check(!OsSupport.TryRead(out oma, out omi) || OsSupport.IsSupported(oma), "fora do Windows (ou num Windows novo) não bloqueia");

        // ---------- inventário e Wake-on-LAN (1.6.0) ----------
        Check(Inventory.NormalizeMac("a4-bb-6d-12-34-56") == "A4:BB:6D:12:34:56" && Inventory.NormalizeMac("A4BB6D123456") == "A4:BB:6D:12:34:56", "MAC normalizado");
        Check(Inventory.NormalizeMac("000000000000") == "" && Inventory.NormalizeMac("FFFFFFFFFFFF") == "" && Inventory.NormalizeMac("01005E000001") == "" && Inventory.NormalizeMac("A4BB6D") == "", "MAC zerado, todo F, multicast ou curto: recusado");
        Check(Inventory.OsName("Windows 10 Pro", 22631) == "Windows 11 Pro" && Inventory.OsName("Windows 10 Pro", 19045) == "Windows 10 Pro", "Windows 11 pelo build");
        var progs = Inventory.CleanPrograms(new[] {
            new InvProgram { Name = "Sistema PDV", Version = "4.2" }, new InvProgram { Name = "anydesk", Version = "8" },
            new InvProgram { Name = "AnyDesk", Version = "7" }, new InvProgram { Name = " " }, null,
            new InvProgram { Name = "Update for Windows (KB123)" }, new InvProgram { Name = "Ábaco" } });
        Check(string.Join("|", progs.Select(x => x.Name)) == "Ábaco|anydesk|Sistema PDV", "programas: sem vazio, repetido ou atualização, em ordem: " + string.Join("|", progs.Select(x => x.Name)));
        Check(Inventory.CleanPrograms(Enumerable.Range(0, 900).Select(i => new InvProgram { Name = "P" + i })).Count == Inventory.MaxPrograms, "no máximo 400 programas");
        var invTeste = new MachineInventory { Os = "Windows 11 Pro", RamMb = 8192 };
        invTeste.Nics.Add(new InvNic { Mac = "A4:BB:6D:12:34:56", LanIp = "192.168.0.20", Name = "Realtek" });
        var payload = Json.Parse(Json.Serialize(invTeste.ToPayload()));
        Check(Json.Str(payload, "os") == "Windows 11 Pro" && Json.Long(payload, "ramMb") == 8192, "inventário vira o JSON que o painel espera");
        Check(Json.Serialize(invTeste.ToPayload()).Contains("\"mac\":\"A4:BB:6D:12:34:56\""), "MAC no JSON");
        // ---------- certificados digitais (1.12.0) ----------
        var venc = new DateTime(2027, 3, 10, 15, 0, 0, DateTimeKind.Utc);
        var ecnpj = Inventory.ParseIcp("CN=PADARIA BOM PAO LTDA:12345678000199, OU=Certificado PJ A1, O=ICP-Brasil, C=BR", "CN=AC SOLUTI v5, O=ICP-Brasil, C=BR", venc, "ab cd ef 01 23 45 67 89 ab cd ef 01 23 45 67 89 ab cd ef 01");
        Check(ecnpj != null && ecnpj.Name == "PADARIA BOM PAO LTDA" && ecnpj.Doc == "12345678000199" && ecnpj.Thumb == "ABCDEF0123456789ABCDEF0123456789ABCDEF01", "e-CNPJ: nome, CNPJ e impressão digital");
        var ecpf = Inventory.ParseIcp("CN=\"SILVA, JOAO:12345678901\", OU=RFB e-CPF A1", "CN=AC Certisign RFB G5", venc, new string('1', 40));
        Check(ecpf != null && ecpf.Name == "SILVA, JOAO" && ecpf.Doc == "12345678901", "e-CPF com vírgula no nome (entre aspas)");
        Check(Inventory.ParseIcp("CN=localhost", "CN=localhost", venc, new string('2', 40)) == null, "certificado comum (não ICP-Brasil) fica de fora");
        Check(Inventory.ParseIcp("CN=EMPRESA:12345678000199", "CN=x", venc, "curta") == null, "impressão digital inválida: fora");
        Check(Inventory.ParseIcp("CN=Loja", "OU=x, O=ICP-Brasil", venc, new string('3', 40)).Doc == "", "ICP-Brasil sem CNPJ no nome: entra sem documento");
        var invCert = new MachineInventory();
        invCert.Certs.Add(ecnpj);
        var jsCert = Json.Serialize(invCert.ToPayload());
        Check(jsCert.Contains("\"notAfter\":\"2027-03-10T15:00:00Z\"") && jsCert.Contains("\"doc\":\"12345678000199\""), "certificado no JSON do inventário: " + jsCert);
        Check(Inventory.ReadCerts() != null, "leitura dos certificados não falha fora do Windows");

        var coletado = Inventory.Collect();
        Check(coletado != null && coletado.Cores > 0 && coletado.Nics.All(n => n.Mac.Length == 17), "coleta não falha fora do Windows");

        var pkt = WakeOnLan.MagicPacket("a4-bb-6d-12-34-56");
        Check(pkt != null && pkt.Length == 102 && pkt.Take(6).All(b => b == 0xFF), "pacote mágico: 6 bytes FF + 96");
        Check(pkt[6] == 0xA4 && pkt[11] == 0x56 && pkt[96] == 0xA4 && pkt[101] == 0x56, "MAC repetido 16 vezes");
        Check(WakeOnLan.MagicPacket("lixo") == null, "MAC inválido: sem pacote");
        Check(WakeOnLan.DirectedBroadcast("192.168.0.0/24") == "192.168.0.255" && WakeOnLan.DirectedBroadcast("10.1.0.0/16") == "10.1.255.255"
            && WakeOnLan.DirectedBroadcast("172.16.4.0/22") == "172.16.7.255", "broadcast da faixa");
        Check(WakeOnLan.DirectedBroadcast("x") == null && WakeOnLan.DirectedBroadcast("192.168.0.0/33") == null && WakeOnLan.DirectedBroadcast("fd7a::/64") == null, "faixa inválida");
        Check(string.Join(",", WakeOnLan.Targets(new[] { "192.168.0.0/24", "192.168.0.0/24", "lixo" })) == "255.255.255.255,192.168.0.255", "destinos sem repetir");
        Check(WakeOnLan.Send(new[] { "lixo" }, new[] { "127.0.0.1" }) == 0, "nada a mandar com MAC inválido");
        // manda de verdade para uma porta local e confere o que chegou
        using (var rx = new System.Net.Sockets.UdpClient(new System.Net.IPEndPoint(System.Net.IPAddress.Loopback, 0)))
        {
            var port = ((System.Net.IPEndPoint)rx.Client.LocalEndPoint).Port;
            var tx = new System.Net.Sockets.UdpClient();
            tx.Send(pkt, pkt.Length, new System.Net.IPEndPoint(System.Net.IPAddress.Loopback, port));
            tx.Close();
            rx.Client.ReceiveTimeout = 2000;
            System.Net.IPEndPoint from = null;
            var got = rx.Receive(ref from);
            Check(got.SequenceEqual(pkt), "pacote chega inteiro pela rede");
        }
        Check(WakeOnLan.Send(new[] { "A4:BB:6D:12:34:56" }, new[] { "127.0.0.1" }) == 3, "três envios por MAC e destino");
        var ordens = PanelApi.ParseWake(Json.Parse("{\"ok\":true,\"wake\":[{\"id\":7,\"macs\":[\"a4-bb-6d-12-34-56\",\"00:00:00:00:00:00\"]},{\"id\":8,\"macs\":[]},{\"id\":0,\"macs\":[\"A4BB6D123456\"]},\"lixo\"]}"));
        Check(ordens.Count == 1 && ordens[0].Id == 7 && ordens[0].Macs.Count == 1 && ordens[0].Macs[0] == "A4:BB:6D:12:34:56", "pedidos de ligar lidos: só os válidos");
        Check(PanelApi.ParseWake(Json.Parse("{\"ok\":true}")).Count == 0 && PanelApi.ParseWake(null).Count == 0, "sem pedidos");

        // ---------- pedir ajuda e mensagens do suporte ----------
        {
            Check(HelpDesk.Clean("  oi\t\tsuporte \r\n\r\n\r\n\r\nimpressora\u0007 parou\u202e  ", 300) == "oi suporte\n\nimpressora parou", "texto limpo: espaços, linhas e controles");
            Check(HelpDesk.Clean(new string('a', 400), 300).Length == 300, "corta em 300");
            Check(HelpDesk.Clean(string.Concat(Enumerable.Repeat("😀", 301)), 300) == string.Concat(Enumerable.Repeat("😀", 300)), "corta sem quebrar emoji");
            Check(HelpDesk.Validate("  \n ") != null && HelpDesk.Validate("caixa travou") == null, "pedido vazio não vai");
            var msgs = HelpDesk.ParseMessages(Json.Parse("{\"ok\":true,\"messages\":[{\"id\":3,\"text\":\"vou acessar agora\",\"by\":\"rogerio\",\"at\":\"2026-12-18T15:30:00Z\"},{\"id\":0,\"text\":\"x\"},{\"id\":4,\"text\":\"   \"},\"lixo\"]}"));
            Check(msgs.Count == 1 && msgs[0].Id == 3 && msgs[0].Text == "vou acessar agora" && msgs[0].By == "rogerio"
                && msgs[0].AtUtc == new DateTime(2026, 12, 18, 15, 30, 0, DateTimeKind.Utc), "mensagens lidas: só as válidas");
            Check(HelpDesk.ParseMessages(Json.Parse("{\"ok\":true}")).Count == 0 && HelpDesk.ParseMessages(null).Count == 0, "painel antigo: sem mensagens");
            Check(HelpDesk.Header(msgs[0]) == "Enviada por rogerio às " + msgs[0].AtUtc.Value.ToLocalTime().ToString("HH:mm"), "cabeçalho com quem mandou e a hora local");
            Check(HelpDesk.Header(new SupportMessage { Text = "x" }) == "Enviada por suporte", "sem nome nem hora");

            // conversa de verdade com um painel simulado: o pedido chega limpo e o erro do painel vira a explicação
            var http = new System.Net.HttpListener();
            int porta = 0;
            for (int i = 0; i < 20 && !http.IsListening; i++)
            {
                porta = new Random().Next(20000, 60000);
                http.Prefixes.Clear();
                http.Prefixes.Add("http://127.0.0.1:" + porta + "/");
                try { http.Start(); } catch { }
            }
            string recebido = null;
            var t = new Thread(() =>
            {
                for (int k = 0; k < 3; k++)
                {
                    var c = http.GetContext();
                    string resp;
                    if (c.Request.Url.AbsolutePath == "/api/app/wake")
                    {
                        resp = "{\"ok\":true,\"wake\":[],\"exitUntil\":null,\"messages\":[{\"id\":9,\"text\":\"vou reiniciar o caixa\",\"by\":\"tec\",\"at\":\"2026-12-18T15:30:00Z\"}]}";
                        c.Response.StatusCode = 200;
                    }
                    else
                    {
                        using (var sr = new StreamReader(c.Request.InputStream, System.Text.Encoding.UTF8)) recebido = c.Request.Url.AbsolutePath + " " + sr.ReadToEnd();
                        resp = k == 1 ? "{\"ok\":true}" : "{\"error\":\"Você já pediu ajuda há pouco. Aguarde 4 minutos para pedir de novo.\"}";
                        c.Response.StatusCode = k == 1 ? 200 : 429;
                    }
                    var b = System.Text.Encoding.UTF8.GetBytes(resp);
                    c.Response.ContentType = "application/json";
                    c.Response.OutputStream.Write(b, 0, b.Length);
                    c.Response.Close();
                }
            });
            t.Start();
            var ordensPainel = PanelApi.PollWake("http://127.0.0.1:" + porta, "100.64.0.5");
            Check(ordensPainel.Messages.Count == 1 && ordensPainel.Messages[0].Text == "vou reiniciar o caixa" && ordensPainel.Wake.Count == 0, "consulta ao painel traz as mensagens do suporte");
            PanelApi.RequestHelp("http://127.0.0.1:" + porta + "/", "100.64.0.5", "  caixa 2 \u0007travou  ");
            Check(recebido != null && recebido.StartsWith("/api/app/help ") && recebido.Contains("\"ip\":\"100.64.0.5\"") && recebido.Contains("\"text\":\"caixa 2 travou\""), "pedido chega ao painel limpo: " + recebido);
            try { PanelApi.RequestHelp("http://127.0.0.1:" + porta, "100.64.0.5", "de novo"); Check(false, "pedido repetido deveria falhar"); }
            catch (PanelException e) { Check(e.Message.Contains("Aguarde 4 minutos"), "explicação do painel chega ao app: " + e.Message); }
            t.Join(2000);
            http.Stop();
        }

        // ---------- chat com o suporte (app 1.19) ----------
        {
            var linhas = Chat.Parse(Json.Parse("{\"ok\":true,\"messages\":[{\"id\":5,\"from\":\"loja\",\"author\":\"\",\"text\":\"impressora parou\",\"at\":\"2026-12-24T12:00:00Z\"},"
                + "{\"id\":6,\"from\":\"suporte\",\"author\":\"rogerio\",\"text\":\"vou olhar\\u0007 agora\",\"at\":\"2026-12-24T12:01:00Z\"},{\"id\":0,\"text\":\"x\"},{\"id\":7,\"text\":\" \"},\"lixo\"]}"));
            Check(linhas.Count == 2 && linhas[0].FromStore && !linhas[1].FromStore && linhas[1].Author == "rogerio" && linhas[1].Text == "vou olhar agora", "conversa lida do painel: só linhas válidas, texto limpo");
            Check(Chat.Parse(Json.Parse("{\"ok\":true}")).Count == 0 && Chat.Parse(null).Count == 0, "painel antigo: conversa vazia");
            Check(Chat.Pending(Json.Parse("{\"chat\":2}")) == 2 && Chat.Pending(Json.Parse("{\"ok\":true}")) == 0 && Chat.Pending(Json.Parse("{\"chat\":-1}")) == 0, "aviso de resposta na consulta de cada minuto");
            Check(PanelApi.ParseOrders(Json.Parse("{\"ok\":true,\"chat\":1}")).Chat == 1, "a consulta de cada minuto traz o chat");
            var mostradas = new List<ChatLine>();
            var ultimo = Chat.Merge(mostradas, linhas);
            ultimo = Chat.Merge(mostradas, new[] { linhas[1], new ChatLine { Id = 9, Text = "ok" } });
            Check(ultimo == 9 && mostradas.Count == 3 && mostradas[2].Id == 9, "junta sem repetir e guarda o último id");
            var texto = Chat.Render(linhas);
            Check(texto.StartsWith("Você ") && texto.Contains("rogerio (suporte)") && texto.Contains("vou olhar agora"), "texto da janela: quem e quando");
            Check(Chat.Render(new List<ChatLine>()).Contains("Escreva abaixo"), "conversa vazia explica");
            Check(Chat.Validate("  ") != null && Chat.Validate("oi") == null, "mensagem vazia não vai");

            var http = new System.Net.HttpListener();
            int porta = 0;
            for (int i = 0; i < 20 && !http.IsListening; i++)
            {
                porta = new Random().Next(20000, 60000);
                http.Prefixes.Clear();
                http.Prefixes.Add("http://127.0.0.1:" + porta + "/");
                try { http.Start(); } catch { }
            }
            var chatRecebidos = new List<string>();
            var t = new Thread(() =>
            {
                for (int k = 0; k < 2; k++)
                {
                    var c = http.GetContext();
                    using (var sr = new StreamReader(c.Request.InputStream, System.Text.Encoding.UTF8)) lock (chatRecebidos) chatRecebidos.Add(c.Request.Url.AbsolutePath + " " + sr.ReadToEnd());
                    var resp = c.Request.Url.AbsolutePath == "/api/app/chat/poll"
                        ? "{\"ok\":true,\"messages\":[{\"id\":11,\"from\":\"suporte\",\"author\":\"tec\",\"text\":\"pode reiniciar\",\"at\":\"2026-12-24T12:05:00Z\"}]}"
                        : "{\"ok\":true}";
                    var b = System.Text.Encoding.UTF8.GetBytes(resp);
                    c.Response.ContentType = "application/json";
                    c.Response.OutputStream.Write(b, 0, b.Length);
                    c.Response.Close();
                }
            });
            t.Start();
            PanelApi.ChatSend("http://127.0.0.1:" + porta, "100.64.0.5", "  caixa\u0007 travou ", "LOJA\\caixa");
            var novas = PanelApi.ChatPoll("http://127.0.0.1:" + porta + "/", "100.64.0.5", 10);
            t.Join(2000);
            http.Stop();
            Check(chatRecebidos.Count == 2 && chatRecebidos[0].StartsWith("/api/app/chat ") && chatRecebidos[0].Contains("\"text\":\"caixa travou\"") && chatRecebidos[0].Contains("\"user\":\"LOJA\\\\caixa\""), "mensagem chega limpa, com o usuário do Windows: " + (chatRecebidos.Count > 0 ? chatRecebidos[0] : ""));
            Check(chatRecebidos.Count == 2 && chatRecebidos[1].StartsWith("/api/app/chat/poll ") && chatRecebidos[1].Contains("\"after\":10"), "busca o que veio depois do último id");
            Check(novas.Count == 1 && novas[0].Text == "pode reiniciar" && novas[0].Author == "tec", "resposta da equipe chega ao app");
        }

        // ---------- erros do Windows pelo log de eventos (app 1.20) ----------
        {
            var evT0 = new DateTime(2026, 12, 24, 12, 0, 0, DateTimeKind.Utc);
            var crash = WinEvents.Classify("Application", "Application Error", 1000, new[] { "NCAPDV.exe", "1.2.3.4", "5f000000", "C:\\Windows\\System32\\ntdll.dll", "10.0", "0", "c0000005", "0x1234" }, null, evT0);
            Check(crash != null && crash.Kind == "travou" && crash.App == "NCAPDV.exe" && crash.Detail == "módulo ntdll.dll, código c0000005", "programa que travou: nome e código");
            var hang = WinEvents.Classify("Application", "Application Hang", 1002, new[] { "C:\\NCA\\NCAADM.exe" }, null, evT0);
            Check(hang != null && hang.Kind == "nao_responde" && hang.App == "NCAADM.exe", "programa que parou de responder");
            var net = WinEvents.Classify("Application", ".NET Runtime", 1026, null, "Application: Caixa.exe\r\nFramework Version: v4.0\r\nException Info: System.IO.IOException\r\n   at x", evT0);
            Check(net != null && net.Kind == "dotnet" && net.App == "Caixa.exe" && net.Detail == "System.IO.IOException", ".NET: programa e exceção");
            var netPt = WinEvents.Classify("Application", ".NET Runtime", 1026, null, "Aplicativo: Balcao.exe\r\nInformações da Exceção: System.NullReferenceException", evT0);
            Check(netPt != null && netPt.App == "Balcao.exe" && netPt.Detail == "System.NullReferenceException", ".NET com o Windows em português");
            Check(WinEvents.Classify("System", "Microsoft-Windows-Kernel-Power", 41, null, null, evT0).Kind == "desligou", "desligamento inesperado (Kernel-Power 41)");
            Check(WinEvents.Classify("System", "EventLog", 6008, null, null, evT0).Kind == "desligou", "desligamento inesperado (EventLog 6008)");
            var bsod = WinEvents.Classify("System", "Microsoft-Windows-WER-SystemErrorReporting", 1001, new[] { "0x000000d1 (0x0, 0x2, 0x0, 0x0)" }, null, evT0);
            Check(bsod.Kind == "tela_azul" && bsod.Detail.StartsWith("código 0x000000d1"), "tela azul com o código");
            Check(WinEvents.Classify("System", "disk", 7, new[] { "\\Device\\Harddisk0\\DR0" }, null, evT0).Kind == "disco", "disco com setor defeituoso");
            Check(WinEvents.Classify("System", "Ntfs", 55, null, null, evT0).Kind == "disco", "NTFS corrompido");
            Check(WinEvents.Classify("Application", "Application Error", 1001, null, null, evT0) == null && WinEvents.Classify("System", "Service Control Manager", 7036, null, null, evT0) == null
                && WinEvents.Classify("Security", "Application Error", 1000, null, null, evT0) == null, "o resto não interessa");
            Check(WinEvents.Classify("Application", "Application Error", 1000, new[] { new string('a', 300) + ".exe" }, null, evT0).App.Length == 80, "nome cortado");
            var evRep = new List<WinEvent>();
            for (int i = 0; i < 70; i++) evRep.Add(new WinEvent { AtUtc = evT0.AddMinutes(i), Kind = "travou", App = "x.exe" });
            evRep.Add(new WinEvent { AtUtc = evT0.AddSeconds(30), Kind = "travou", App = "X.EXE" });
            var dd = WinEvents.Dedupe(evRep);
            Check(dd.Count == WinEvents.MaxPerReport && dd[dd.Count - 1].AtUtc == evT0.AddMinutes(69) && dd[0].AtUtc < dd[1].AtUtc, "sem repetidos no mesmo minuto, os 50 mais novos, em ordem");
            Check(WinEvents.Read(DateTime.UtcNow.AddMinutes(-5)).Count >= 0, "ler o log fora do Windows não quebra");
            var pay = crash.ToPayload();
            Check((string)pay["at"] == "2026-12-24T12:00:00Z" && (string)pay["kind"] == "travou", "formato enviado ao painel");
        }

        // ---------- periféricos do caixa (app 1.21) ----------
        {
            var prs = new List<KeyValuePair<string, bool>> { new KeyValuePair<string, bool>("Elgin i9", true), new KeyValuePair<string, bool>("Microsoft Print to PDF", true),
                new KeyValuePair<string, bool>("Bematech MP-4200 TH", false), new KeyValuePair<string, bool>("elgin I9", true), new KeyValuePair<string, bool>("  ", true) };
            var coms = new[] { "COM3", "com1", "COM12", "LPT1", "COMX", "COM3" };
            var usbs = new List<KeyValuePair<string, string>> { new KeyValuePair<string, string>("USB\\VID_1753&PID_C902\\5&2A", "Gertec PPC930"),
                new KeyValuePair<string, string>("USB\\ROOT_HUB30\\4&1", "Hub raiz"), new KeyValuePair<string, string>("USB\\VID_05E3&PID_0610\\6&1", "Generic USB Hub"),
                new KeyValuePair<string, string>("USB\\VID_0B1B&PID_0001\\7&1", "") };
            var per = Peripherals.Build(prs, coms, usbs);
            Check(per.Count(x => x.Kind == "impressora") == 3 && !per.First(x => x.Name == "Bematech MP-4200 TH").Ok && per.First(x => x.Name == "Elgin i9").Ok, "impressoras: sem repetir, com a situação offline");
            Check(string.Join(",", per.Where(x => x.Kind == "porta_com").Select(x => x.Key)) == "com:COM1,com:COM12,com:COM3", "portas COM válidas, em ordem, sem repetir");
            var u = per.Where(x => x.Kind == "usb").ToList();
            Check(u.Count == 2 && u[0].Name == "Gertec PPC930" && u[0].Key == "usb:USB\\VID_1753&PID_C902\\5&2A" && u[1].Name == "USB\\VID_0B1B&PID_0001\\7&1", "USB sem hubs; sem nome usa o id");
            var muitos = Peripherals.Build(null, Enumerable.Range(1, 150).Select(i => "COM" + i), null);
            Check(muitos.Count == Peripherals.MaxDevices, "no máximo 100");
            Check(Peripherals.Mode(Json.Parse("{\"peripherals\":1}")) == 1 && Peripherals.Mode(Json.Parse("{\"peripherals\":2}")) == 2 && Peripherals.Mode(Json.Parse("{\"peripherals\":7}")) == 0 && Peripherals.Mode(Json.Parse("{}")) == 0, "modo da consulta de cada minuto");
            Check(PanelApi.ParseOrders(Json.Parse("{\"ok\":true,\"peripherals\":2}")).Peripherals == 2, "a consulta de cada minuto traz o pedido de periféricos");
            Check(Peripherals.Collect() != null, "ler os periféricos fora do Windows não quebra");
            var pp = per[0].ToPayload();
            Check((string)pp["kind"] == "impressora" && (string)pp["key"] == "impressora:Elgin i9" && (bool)pp["ok"], "formato enviado ao painel");
        }

        // ---------- scripts aprovados (app 1.22) ----------
        {
            var sc_corpo = "Get-Service Spooler | Select-Object Status\nWrite-Output 'ok'";
            var scSha = ScriptRunner.Sha256(sc_corpo);
            Check(ScriptRunner.Sha256("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "SHA-256 em hexadecimal");
            Func<string, string> sc_pedido = (extra) => "{\"script\":{\"id\":7,\"name\":\"Fila\",\"body\":" + Json.Serialize(sc_corpo) + ",\"sha256\":\"" + scSha + "\",\"admin\":true,\"confirm\":true,\"by\":\"tec\",\"timeoutSec\":300" + extra + "}}";
            var sc_so = ScriptRunner.Parse(Json.Parse(sc_pedido("")));
            Check(sc_so != null && sc_so.Id == 7 && sc_so.Admin && sc_so.Confirm && sc_so.Problem == null && sc_so.Body == sc_corpo && sc_so.TimeoutSec == 300, "sc_pedido de script lido e conferido pelo SHA-256");
            var sc_errado = ScriptRunner.Parse(Json.Parse(sc_pedido("").Replace(scSha, new string('0', 64))));
            Check(sc_errado != null && sc_errado.Problem != null && ScriptRunner.Run(sc_errado).Status == "falhou", "texto diferente do SHA-256 não roda");
            Check(ScriptRunner.Parse(Json.Parse("{\"script\":null}")) == null && ScriptRunner.Parse(Json.Parse("{}")) == null && ScriptRunner.Parse(Json.Parse("{\"script\":{\"id\":0}}")) == null, "sem sc_pedido");
            Check(PanelApi.ParseOrders(Json.Parse("{\"ok\":true," + sc_pedido("").Substring(1))).Script.Id == 7, "a consulta de cada minuto traz o script");
            var sc_enc = ScriptRunner.Encode("Write-Output 'á'");
            Check(System.Text.Encoding.Unicode.GetString(Convert.FromBase64String(sc_enc)) == "Write-Output 'á'", "codificado para o -EncodedCommand (UTF-16)");
            var sc_el = ScriptRunner.ElevatedScript(sc_corpo, "C:\\Users\\o'brien\\AppData\\Local\\Temp\\RGConnect\\s.txt");
            Check(sc_el.Contains("-LiteralPath 'C:\\Users\\o''brien") && sc_el.Contains(sc_corpo) && sc_el.Contains("exit $code"), "com administrador: saída num arquivo, caminho com aspas escapado");
            Check(ScriptRunner.UserScript(sc_corpo).StartsWith("[Console]::OutputEncoding") && ScriptRunner.UserScript(sc_corpo).EndsWith(sc_corpo), "sem administrador: saída em UTF-8");
            var sc_grande = new string('x', 200000);
            var sc_cortado = ScriptRunner.Cut(sc_grande);
            Check(System.Text.Encoding.UTF8.GetByteCount(sc_cortado) <= ScriptRunner.MaxOutput && sc_cortado.EndsWith("[saída cortada em 64 KB]"), "saída cortada em 64 KB");
            Check(ScriptRunner.Cut("pouco") == "pouco", "saída pequena fica igual");
            var sc_vazio = ScriptRunner.Parse(Json.Parse("{\"script\":{\"id\":3,\"body\":\"  \",\"sha256\":\"x\"}}"));
            Check(sc_vazio != null && sc_vazio.Problem != null, "script sc_vazio não roda");
        }

        // ---------- backup do banco da loja (app 1.24) ----------
        {
            Func<string, string> pg_pedido = (extra) => "{\"pgBackup\":{\"db\":\"nca_adm\",\"user\":\"postgres\",\"port\":5432,\"hour\":3,\"server\":\"100.64.0.250\",\"serverPort\":41680" + extra + "}}";
            var pg_c = PgBackup.Parse(Json.Parse(pg_pedido("")));
            Check(pg_c != null && pg_c.Db == "nca_adm" && pg_c.User == "postgres" && pg_c.Port == 5432 && pg_c.Hour == 3 && pg_c.Server == "100.64.0.250", "configuração do backup do banco lida");
            Check(PanelApi.ParseOrders(Json.Parse("{\"ok\":true," + pg_pedido("").Substring(1))).PgBackup.Db == "nca_adm", "a consulta de cada minuto traz o backup do banco");
            Check(PgBackup.Parse(Json.Parse("{\"pgBackup\":null}")) == null && PgBackup.Parse(Json.Parse("{}")) == null, "sem backup do banco");
            Check(PgBackup.Parse(Json.Parse(pg_pedido("").Replace("100.64.0.250", "8.8.8.8"))) == null, "servidor fora da VPN: ignora");
            Check(PgBackup.Parse(Json.Parse(pg_pedido("").Replace("41680", "22"))) == null, "outra porta: ignora");
            Check(PgBackup.Parse(Json.Parse(pg_pedido("").Replace("nca_adm", "x; del"))) == null, "nome de banco estranho: ignora");
            Check(PgBackup.Parse(Json.Parse(pg_pedido("").Replace("\"hour\":3", "\"hour\":9"))) == null, "horário fora de 1h a 5h: ignora");
            Check(PgBackup.DumpArgs(pg_c, "C:\\T\\b.dump") == "-h 127.0.0.1 -p 5432 -U postgres -F c -Z 6 --no-password -f \"C:\\T\\b.dump\" nca_adm", "parâmetros do pg_dump, sem a senha");
            Check(PgBackup.Due(pg_c, new DateTime(2026, 12, 24, 3, 5, 0), "2026-12-23") && !PgBackup.Due(pg_c, new DateTime(2026, 12, 24, 3, 5, 0), "2026-12-24"), "na hora marcada, uma vez por dia");
            Check(!PgBackup.Due(pg_c, new DateTime(2026, 12, 24, 4, 0, 0), "") && !PgBackup.Due(null, new DateTime(2026, 12, 24, 3, 0, 0), ""), "fora da hora: não roda");
            Check(pg_c.Key == "postgres@5432/nca_adm", "a senha guardada vale para este banco, usuário e porta");

            var pg_dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "rgc-pg-" + Guid.NewGuid().ToString("N"));
            var pg_arq = System.IO.Path.Combine(pg_dir, "backup-banco.dat");
            Func<byte[], byte[]> pg_xor = b => b.Select(x => (byte)(x ^ 0x5a)).ToArray();
            PgBackup.SaveSecret(pg_arq, pg_c.Key, "senha-do-banco", pg_xor);
            Check(!System.IO.File.ReadAllText(pg_arq).Contains("senha-do-banco"), "a senha não fica aberta no arquivo");
            Check(PgBackup.LoadSecret(pg_arq, pg_c.Key, pg_xor) == "senha-do-banco", "a senha guardada volta");
            Check(PgBackup.LoadSecret(pg_arq, "postgres@5432/outro", pg_xor) == null, "outro banco: pede a senha de novo");
            Check(PgBackup.LoadSecret(pg_arq, pg_c.Key, b => { throw new Exception("não abre"); }) == null, "não abre (outro usuário do Windows): pede de novo");
            Check(PgBackup.LoadSecret(System.IO.Path.Combine(pg_dir, "nada.dat"), pg_c.Key, pg_xor) == null, "sem arquivo: sem senha");

            var pf = System.IO.Path.Combine(pg_dir, "pf");
            foreach (var v in new[] { "9.6", "16", "12" }) { System.IO.Directory.CreateDirectory(System.IO.Path.Combine(pf, "PostgreSQL", v, "bin")); System.IO.File.WriteAllText(System.IO.Path.Combine(pf, "PostgreSQL", v, "bin", "pg_dump.exe"), "x"); }
            System.IO.Directory.CreateDirectory(System.IO.Path.Combine(pf, "PostgreSQL", "17", "bin"));
            Check(PgBackup.FindPgDump(new[] { pf, null, System.IO.Path.Combine(pg_dir, "nada") }) == System.IO.Path.Combine(pf, "PostgreSQL", "16", "bin", "pg_dump.exe"), "acha o pg_dump da versão mais nova que existe");
            Check(PgBackup.FindPgDump(new[] { System.IO.Path.Combine(pg_dir, "nada") }) == null, "sem PostgreSQL: null");
            try { System.IO.Directory.Delete(pg_dir, true); } catch (Exception) { }

            Check(PgBackup.Run(pg_c, null, "CAIXA").Status == "sem_senha", "sem senha digitada: não roda e avisa");
            Check(PgBackup.Run(pg_c, "x", "CAIXA").Status == "sem_pg_dump", "sem pg_dump nesta máquina: avisa");
            var pg_cab = FileTransfer.BuildHeader(new TransferHeader { Name = "b.dump", Size = 3, Sha256 = new string('a', 64), From = "C", Kind = "pgbackup", Db = "nca_adm" });
            Check(pg_cab.Contains("\"kind\":\"pgbackup\"") && pg_cab.Contains("\"db\":\"nca_adm\""), "cabeçalho do envio marca o backup do banco");
            Check(!FileTransfer.BuildHeader(new TransferHeader { Name = "a", Size = 1, Sha256 = new string('a', 64) }).Contains("kind"), "envio comum continua igual");
        }

        // ---------- instalar programas (app 1.23) ----------
        {
            var in_sha = new string('a', 64);
            Func<string, string> in_pedido = (extra) => "{\"install\":{\"id\":9,\"name\":\"Leitor PDF\",\"kind\":\"msi\",\"args\":\"ALLUSERS=1\",\"fileName\":\"leitor.msi\",\"bytes\":5000,\"sha256\":\"" + in_sha.ToUpperInvariant() + "\",\"url\":\"https://vpn.loja.com/api/app/installer/9?t=abc\",\"by\":\"tec\",\"timeoutSec\":1800" + extra + "}}";
            var in_o = Installer.Parse(Json.Parse(in_pedido("")));
            Check(in_o != null && in_o.Id == 9 && in_o.Kind == "msi" && in_o.Args == "ALLUSERS=1" && in_o.Bytes == 5000 && in_o.Sha256 == in_sha && in_o.Problem == null && in_o.TimeoutSec == 1800 && in_o.By == "tec", "pedido de instalação lido");
            Check(PanelApi.ParseOrders(Json.Parse("{\"ok\":true," + in_pedido("").Substring(1))).Install.Id == 9, "a consulta de cada minuto traz a instalação");
            Check(Installer.Parse(Json.Parse("{\"install\":null}")) == null && Installer.Parse(Json.Parse("{}")) == null && Installer.Parse(Json.Parse("{\"install\":{\"id\":0}}")) == null, "sem pedido de instalação");
            Check(Installer.Parse(Json.Parse(in_pedido("").Replace("\"msi\"", "\"ps1\""))).Problem != null, "tipo desconhecido não instala");
            Check(Installer.Parse(Json.Parse(in_pedido("").Replace("ALLUSERS=1", "/S & calc"))).Problem != null, "parâmetro com & não instala");
            Check(Installer.Parse(Json.Parse(in_pedido("").Replace("ALLUSERS=1", "/S | x"))).Problem != null, "parâmetro com | não instala");
            Check(Installer.Parse(Json.Parse(in_pedido("").Replace(in_sha.ToUpperInvariant(), "123"))).Problem != null, "sem SHA-256 não instala");
            Check(Installer.Parse(Json.Parse(in_pedido("").Replace("\"bytes\":5000", "\"bytes\":400000000"))).Problem != null, "maior que 300 MB não instala");
            var in_semProb = Installer.Parse(Json.Parse(in_pedido("").Replace("ALLUSERS=1", "/S & calc")));
            Check(Installer.Run(in_semProb, "https://vpn.loja.com").Status == "falhou", "pedido com problema: falhou sem baixar");

            Check(Installer.UrlFromPanel("https://vpn.loja.com/api/app/installer/9?t=x", "https://vpn.loja.com/"), "link do próprio painel");
            Check(Installer.UrlFromPanel("https://vpn.loja.com/rg/api/app/installer/9?t=x", "https://vpn.loja.com/rg"), "painel numa subpasta");
            Check(!Installer.UrlFromPanel("https://outro.com/api/app/installer/9?t=x", "https://vpn.loja.com"), "outro servidor não");
            Check(!Installer.UrlFromPanel("http://vpn.loja.com/api/app/installer/9?t=x", "https://vpn.loja.com"), "sem https quando o painel é https não");
            Check(!Installer.UrlFromPanel("https://vpn.loja.com:8443/api/app/installer/9", "https://vpn.loja.com"), "outra porta não");
            Check(!Installer.UrlFromPanel("https://vpn.loja.com.mal.io/api/app/installer/9", "https://vpn.loja.com"), "domínio parecido não");
            Check(!Installer.UrlFromPanel("https://a@vpn.loja.com/api/app/installer/9", "https://vpn.loja.com"), "com usuário no link não");
            Check(!Installer.UrlFromPanel("https://vpn.loja.com/download/RGConnect.exe", "https://vpn.loja.com"), "outro caminho não");
            Check(!Installer.UrlFromPanel("https://vpn.loja.com/api/app/installer/../../download/x.exe", "https://vpn.loja.com"), "caminho com .. não");
            Check(Installer.Run(Installer.Parse(Json.Parse(in_pedido(""))), "https://outro.com").Detail.Contains("não é do painel"), "link de fora: nem baixa");

            var in_msi = Installer.Command(in_o, "C:\\Temp\\RGConnect\\i.msi");
            Check(in_msi.Key.EndsWith("msiexec.exe") && in_msi.Value == "/i \"C:\\Temp\\RGConnect\\i.msi\" /qn /norestart ALLUSERS=1", "msi pelo msiexec, silencioso e sem reiniciar: " + in_msi.Value);
            var in_exeO = Installer.Parse(Json.Parse(in_pedido("").Replace("\"msi\"", "\"exe\"").Replace("ALLUSERS=1", "/S")));
            var in_exe = Installer.Command(in_exeO, "C:\\Temp\\i.exe");
            Check(in_exe.Key == "C:\\Temp\\i.exe" && in_exe.Value == "/S", "exe com os parâmetros cadastrados");
            Check(Installer.Command(Installer.Parse(Json.Parse(in_pedido("").Replace("ALLUSERS=1", ""))), "x.msi").Value == "/i \"x.msi\" /qn /norestart", "msi sem parâmetros a mais");

            Check(Installer.FromExitCode(0).Status == "feito" && Installer.FromExitCode(3010).Status == "reiniciar" && Installer.FromExitCode(1641).Status == "reiniciar", "códigos de sucesso");
            Check(Installer.FromExitCode(1603).Status == "falhou" && Installer.FromExitCode(1618).Detail.Contains("outra instalação") && Installer.FromExitCode(77).Detail.Contains("77"), "códigos de erro");

            var in_dados = new byte[200000];
            new Random(3).NextBytes(in_dados);
            string in_hash;
            using (var h = System.Security.Cryptography.SHA256.Create()) in_hash = string.Concat(h.ComputeHash(in_dados).Select(b => b.ToString("x2")));
            using (var dst = new System.IO.MemoryStream())
                Check(Installer.CopyChecked(new System.IO.MemoryStream(in_dados), dst, in_dados.Length, in_hash) == null && dst.ToArray().SequenceEqual(in_dados), "download conferido pelo SHA-256");
            Check(Installer.CopyChecked(new System.IO.MemoryStream(in_dados), new System.IO.MemoryStream(), in_dados.Length, new string('0', 64)).Contains("SHA-256"), "SHA-256 diferente: não instala");
            Check(Installer.CopyChecked(new System.IO.MemoryStream(in_dados), new System.IO.MemoryStream(), in_dados.Length - 1, in_hash).Contains("maior"), "maior que o cadastrado: para");
            Check(Installer.CopyChecked(new System.IO.MemoryStream(in_dados, 0, 1000), new System.IO.MemoryStream(), in_dados.Length, in_hash).Contains("incompleto"), "download incompleto: não instala");
        }

        // ---------- vigiar aparelhos da rede local ----------
        {
            var itens = LanCheck.Parse(Json.Parse("{\"checks\":[{\"id\":1,\"ip\":\"192.168.0.50\",\"port\":9100},{\"id\":2,\"ip\":\"8.8.8.8\",\"port\":53},"
                + "{\"id\":3,\"ip\":\"10.0.0.5\",\"port\":0},{\"id\":1,\"ip\":\"192.168.0.51\",\"port\":80},{\"id\":4,\"ip\":\"192.168.01.5\",\"port\":80},"
                + "{\"id\":5,\"ip\":\"172.16.3.4\",\"port\":554},{\"ip\":\"10.0.0.9\",\"port\":80}]}"));
            Check(itens.Count == 2 && itens[0].Id == 1 && itens[0].Ip == "192.168.0.50" && itens[0].Port == 9100 && itens[1].Id == 5,
                "lista do painel: só rede local, porta válida, sem repetir id (" + itens.Count + ")");
            Check(LanCheck.Parse(Json.Parse("{\"ok\":true}")).Count == 0 && LanCheck.Parse(null).Count == 0 && LanCheck.Parse(Json.Parse("{\"checks\":\"x\"}")).Count == 0, "painel antigo ou lixo: nada a testar");
            var muitos = "{\"checks\":[" + string.Join(",", Enumerable.Range(1, 30).Select(i => "{\"id\":" + i + ",\"ip\":\"10.0.0." + i + "\",\"port\":80}")) + "]}";
            Check(LanCheck.Parse(Json.Parse(muitos)).Count == 20, "no máximo 20");

            var lans = new[] { "192.168.0.0/24", "10.10.0.0/16" };
            Check(LanCheck.InLocalLan("192.168.0.50", lans) && LanCheck.InLocalLan("10.10.200.1", lans), "dentro das redes locais");
            Check(!LanCheck.InLocalLan("192.168.1.50", lans) && !LanCheck.InLocalLan("10.11.0.1", lans) && !LanCheck.InLocalLan("lixo", lans)
                && !LanCheck.InLocalLan("192.168.0.50", new string[0]) && !LanCheck.InLocalLan("192.168.0.50", new[] { "lixo", "192.168.0.0/40" }), "fora das redes locais");

            var testados = new List<string>();
            var res = LanCheck.Run(new List<LanCheckItem> {
                new LanCheckItem { Id = 1, Ip = "192.168.0.50", Port = 9100 },
                new LanCheckItem { Id = 2, Ip = "192.168.1.50", Port = 9100 },
                new LanCheckItem { Id = 3, Ip = "10.10.0.7", Port = 5432 } }, lans,
                (h, p) => { lock (testados) testados.Add(h + ":" + p); if (h == "10.10.0.7") throw new Exception("boom"); return true; });
            Check(res.Count == 3 && res[0].Ok && !res[0].Outside && res[1].Outside && !res[1].Ok && !res[2].Ok && !res[2].Outside, "resultado: ok, fora da rede e falha");
            Check(testados.Count == 2 && !testados.Contains("192.168.1.50:9100"), "endereço fora das redes locais não é testado");
            var corpo = Json.Serialize(LanCheck.ToJson(res));
            Check(corpo == "[{\"id\":1,\"ok\":true},{\"id\":2,\"outside\":true},{\"id\":3,\"ok\":false}]", "corpo para o painel: " + corpo);

            // teste de verdade: porta aberta responde, porta fechada não, e nenhum dado é enviado
            var aberto = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
            aberto.Start();
            int portaAberta = ((System.Net.IPEndPoint)aberto.LocalEndpoint).Port;
            int lidos = -1;
            var aceita = new Thread(() =>
            {
                try
                {
                    using (var c = aberto.AcceptTcpClient())
                    {
                        c.ReceiveTimeout = 2000;
                        var buf = new byte[16];
                        try { lidos = c.GetStream().Read(buf, 0, buf.Length); } catch { lidos = -2; }
                    }
                }
                catch { }
            });
            aceita.Start();
            Check(LanCheck.Probe("127.0.0.1", portaAberta, 2000), "porta aberta responde");
            aceita.Join(4000);
            Check(lidos == 0, "nenhum dado enviado ao aparelho (lidos " + lidos + ")");
            aberto.Stop();
            var fechado = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
            fechado.Start();
            int portaFechada = ((System.Net.IPEndPoint)fechado.LocalEndpoint).Port;
            fechado.Stop();
            Check(!LanCheck.Probe("127.0.0.1", portaFechada, 2000), "porta fechada não responde");
            Check(!LanCheck.Probe("lixo", 80, 500), "endereço inválido não quebra");

            // conversa com um painel simulado: a lista vem na consulta e o resultado volta em /api/app/checks
            var http = new System.Net.HttpListener();
            int porta = 0;
            for (int i = 0; i < 20 && !http.IsListening; i++)
            {
                porta = new Random().Next(20000, 60000);
                http.Prefixes.Clear();
                http.Prefixes.Add("http://127.0.0.1:" + porta + "/");
                try { http.Start(); } catch { }
            }
            string recebido = null;
            var t = new Thread(() =>
            {
                for (int k = 0; k < 2; k++)
                {
                    var c = http.GetContext();
                    string resp = "{\"ok\":true}";
                    if (c.Request.Url.AbsolutePath == "/api/app/wake")
                        resp = "{\"ok\":true,\"wake\":[],\"exitUntil\":null,\"messages\":[],\"checks\":[{\"id\":7,\"ip\":\"192.168.0.50\",\"port\":9100}]}";
                    else using (var sr = new StreamReader(c.Request.InputStream, System.Text.Encoding.UTF8)) recebido = c.Request.Url.AbsolutePath + " " + sr.ReadToEnd();
                    var b = System.Text.Encoding.UTF8.GetBytes(resp);
                    c.Response.ContentType = "application/json";
                    c.Response.OutputStream.Write(b, 0, b.Length);
                    c.Response.Close();
                }
            });
            t.Start();
            var aTestar = PanelApi.PollWake("http://127.0.0.1:" + porta, "100.64.0.5");
            Check(aTestar.Checks.Count == 1 && aTestar.Checks[0].Id == 7 && aTestar.Checks[0].Port == 9100, "consulta ao painel traz o que testar");
            PanelApi.ReportChecks("http://127.0.0.1:" + porta + "/", "100.64.0.5", new List<LanCheckResult> { new LanCheckResult { Id = 7, Ok = false } });
            Check(recebido == "/api/app/checks {\"ip\":\"100.64.0.5\",\"results\":[{\"id\":7,\"ok\":false}]}", "resultado chega ao painel: " + recebido);
            t.Join(2000);
            http.Stop();
        }

        // ---------- teste de velocidade (1.14.0) ----------
        {
            Check(SpeedTest.Mbps(25000000, 2.0) == 100.0 && SpeedTest.Mbps(1250000, 1.0) == 10.0, "Mbps: bytes x 8 / segundos");
            Check(SpeedTest.Mbps(0, 1) == -1 && SpeedTest.Mbps(100, 0) == -1, "sem dados ou sem tempo: sem medida");
            Check(Json.Bool(Json.Parse("{\"speedTest\":true}"), "speedTest") && !Json.Bool(Json.Parse("{\"ok\":true}"), "speedTest"), "pedido de teste na consulta (painel antigo: sem pedido)");
            // servidor de teste simulado: download de 2 MB e upload; o resultado vai para /api/app/speed
            var http = new System.Net.HttpListener();
            int porta = 0;
            for (int i = 0; i < 20 && !http.IsListening; i++)
            {
                porta = new Random().Next(20000, 60000);
                http.Prefixes.Clear();
                http.Prefixes.Add("http://127.0.0.1:" + porta + "/");
                try { http.Start(); } catch { }
            }
            long subiu = 0; string relatado = null;
            var t = new Thread(() =>
            {
                for (int k = 0; k < 3; k++)
                {
                    var c = http.GetContext();
                    byte[] b;
                    if (c.Request.Url.AbsolutePath == "/down") b = new byte[2000000];
                    else if (c.Request.Url.AbsolutePath == "/up") { var buf = new byte[65536]; int n; while ((n = c.Request.InputStream.Read(buf, 0, buf.Length)) > 0) subiu += n; b = new byte[0]; }
                    else { using (var sr = new StreamReader(c.Request.InputStream, System.Text.Encoding.UTF8)) relatado = sr.ReadToEnd(); b = System.Text.Encoding.UTF8.GetBytes("{\"ok\":true}"); }
                    c.Response.OutputStream.Write(b, 0, b.Length);
                    c.Response.Close();
                }
            });
            t.Start();
            var vel = SpeedTest.Run("http://127.0.0.1:" + porta + "/down", "http://127.0.0.1:" + porta + "/up");
            Check(vel.DownMbps > 0 && vel.UpMbps > 0, "mediu download e upload: " + vel.DownMbps + " / " + vel.UpMbps);
            Check(subiu == SpeedTest.UpBytes, "enviou os 10 MB: " + subiu);
            PanelApi.ReportSpeed("http://127.0.0.1:" + porta, "100.64.0.5", new SpeedResult { DownMbps = 95.4, UpMbps = -1 });
            Check(relatado == "{\"ip\":\"100.64.0.5\",\"down\":95.4}", "resultado chega ao painel sem o que não mediu: " + relatado);
            t.Join(3000);
            http.Stop();
            Check(SpeedTest.Download("http://127.0.0.1:1/nada", 1000, 2000) == -1, "servidor fora do ar: sem medida, sem erro");
        }

        // ---------- reiniciar pelo painel (1.15.0) ----------
        {
            var ro = Reboot.Parse(Json.Parse("{\"reboot\":{\"id\":12,\"by\":\"tec\",\"seconds\":300,\"canPostpone\":true}}"));
            Check(ro != null && ro.Id == 12 && ro.By == "tec" && ro.Seconds == 300 && ro.CanPostpone, "pedido de reinício lido da consulta");
            Check(Reboot.Parse(Json.Parse("{\"reboot\":null}")) == null && Reboot.Parse(Json.Parse("{\"ok\":true}")) == null, "sem pedido (ou painel antigo): nada");
            Check(Reboot.Parse(Json.Parse("{\"reboot\":{\"id\":1,\"seconds\":5}}")).Seconds == 300, "contagem curta demais vira 5 minutos");
            Check(Reboot.Countdown(300) == "5:00" && Reboot.Countdown(59) == "0:59" && Reboot.Countdown(-3) == "0:00", "contagem m:ss");
            Check(Reboot.Message(ro).Contains("(tec)") && Reboot.ShutdownArgs.StartsWith("/r /t 15"), "texto do aviso e reinício em 15 s");
            Check(PanelApi.ParseWake(Json.Parse("{\"wake\":[]}")).Count == 0, "consulta sem nada continua funcionando");
        }

        // ---------- print da tela sob pedido (1.16.0) ----------
        {
            var so = Screenshot.Parse(Json.Parse("{\"screenshot\":{\"id\":5,\"by\":\"tec\",\"seconds\":60}}"));
            Check(so != null && so.Id == 5 && so.By == "tec" && so.Seconds == 60, "pedido de print lido da consulta");
            Check(Screenshot.Parse(Json.Parse("{\"screenshot\":null}")) == null && Screenshot.Parse(Json.Parse("{}")) == null, "sem pedido: nada");
            Check(Screenshot.Fit(new System.Drawing.Size(3840, 1080), 1920) == new System.Drawing.Size(1920, 540) && Screenshot.Fit(new System.Drawing.Size(1366, 768), 1920) == new System.Drawing.Size(1366, 768), "reduz só o que passa de 1920 de largura, sem distorcer");
            using (var bmp = new System.Drawing.Bitmap(2560, 1440))
            {
                using (var g = System.Drawing.Graphics.FromImage(bmp)) g.Clear(System.Drawing.Color.SteelBlue);
                var jpg = Screenshot.Encode(bmp);
                Check(jpg != null && jpg.Length > 100 && jpg.Length <= Screenshot.MaxBytes && jpg[0] == 0xFF && jpg[1] == 0xD8, "vira JPEG de até 3 MB");
                using (var back = new System.Drawing.Bitmap(new MemoryStream(jpg))) Check(back.Width == 1920 && back.Height == 1080, "JPEG com 1920 x 1080");
            }
            Check(Screenshot.Question(so).Contains("(tec)") && Screenshot.Question(so).EndsWith("Enviar?"), "texto da pergunta");
        }

        // ---------- autorização da loja antes do acesso (1.17.0) ----------
        {
            var co = Consent.Parse(Json.Parse("{\"consent\":{\"id\":7,\"by\":\"tec\",\"kind\":\"rdp\",\"what\":\"pela Área de Trabalho Remota\",\"reason\":\"nota\\nfiscal\\u0007 travada\",\"seconds\":120}}"));
            Check(co != null && co.Id == 7 && co.By == "tec" && co.Seconds == 120, "pedido de acesso lido da consulta");
            Check(co.Reason == "nota fiscal travada", "motivo sem quebras nem caracteres de controle");
            Check(Consent.Question(co) == "O suporte (tec) quer acessar este computador pela Área de Trabalho Remota. Permitir?", "texto da pergunta");
            Check(Consent.ReasonLine(co) == "Motivo informado: nota fiscal travada", "linha do motivo");
            Check(Consent.Parse(Json.Parse("{\"consent\":null}")) == null && Consent.Parse(Json.Parse("{}")) == null && Consent.Parse(Json.Parse("{\"consent\":{\"id\":0}}")) == null, "sem pedido: nada");
            var semNada = Consent.Parse(Json.Parse("{\"consent\":{\"id\":8,\"seconds\":99999}}"));
            Check(semNada.Seconds == 120 && Consent.Question(semNada) == "O suporte quer acessar este computador remotamente. Permitir?" && Consent.ReasonLine(semNada) == "", "painel sem detalhes: texto genérico e 2 minutos");
            Check(Consent.Clean(new string('x', 500), Consent.MaxText).Length == 200, "texto longo cortado");
            var pedidoApp = PanelApi.ParseOrders(Json.Parse("{\"ok\":true,\"wake\":[],\"consent\":{\"id\":9,\"by\":\"ana\"}}"));
            Check(pedidoApp.Consent != null && pedidoApp.Consent.Id == 9, "consulta do painel traz o pedido de acesso");
        }

        // ---------- ações rápidas (1.18.0) ----------
        {
            var qa = QuickActions.Parse(Json.Parse("{\"action\":{\"id\":3,\"action\":\"servico\",\"service\":\"NCAServicoPDV\",\"by\":\"tec\",\"services\":[\"NCAServicoPDV\",\"MSSQL$NCA\",\"ncaservicopdv\",\"x & calc\",\"-Force\"]}}"));
            Check(qa != null && qa.Id == 3 && qa.Action == "servico" && qa.Service == "NCAServicoPDV" && qa.By == "tec", "ação rápida lida da consulta");
            Check(qa.Services.Count == 2 && qa.Services[1] == "MSSQL$NCA", "lista de serviços só com nomes válidos e sem repetir");
            Check(QuickActions.Parse(Json.Parse("{\"action\":{\"id\":4,\"action\":\"servico\",\"service\":\"a\\\"; Stop-Computer\"}}")) == null, "serviço com nome perigoso: pedido ignorado");
            Check(QuickActions.Parse(Json.Parse("{\"action\":{\"id\":5,\"action\":\"formatar\"}}")) == null && QuickActions.Parse(Json.Parse("{\"action\":null}")) == null, "ação desconhecida ou sem pedido: nada");
            var fila = QuickActions.Parse(Json.Parse("{\"action\":{\"id\":6,\"action\":\"fila_impressao\",\"service\":\"ignorado\"}}"));
            Check(fila != null && fila.Service == "" && QuickActions.RequestText(fila) == "acao=fila\r\n", "pedido da fila de impressão");
            Check(QuickActions.RequestText(qa) == "acao=servico\r\nservico=NCAServicoPDV\r\n", "pedido do serviço");
            var lista = QuickActions.ParseAllowed("NCAServicoPDV\r\n\r\nx & y\r\nMSSQL$NCA\r\n");
            Check(lista.Count == 2, "lista preparada lida");
            Check(QuickActions.NeedsPrepare(qa, false, lista), "sem a tarefa: precisa preparar");
            Check(!QuickActions.NeedsPrepare(qa, true, new List<string> { "ncaservicopdv" }), "serviço já preparado (sem diferença de maiúsculas): faz direto");
            Check(QuickActions.NeedsPrepare(qa, true, new List<string> { "OutroServico" }), "serviço novo na lista: prepara de novo");
            Check(!QuickActions.NeedsPrepare(fila, true, new List<string>()), "fila de impressão não depende da lista");
            var resOk = QuickActions.ParseResult("\uFEFFok serviço NCAServicoPDV reiniciado, Running\r\n");
            Check(resOk.Status == "feito" && resOk.Detail == "serviço NCAServicoPDV reiniciado, Running", "resultado ok");
            Check(QuickActions.ParseResult("erro Acesso negado").Status == "falhou" && QuickActions.ParseResult("sem_preparo fora da lista").Status == "sem_preparo"
                && QuickActions.ParseResult("qualquer coisa").Status == "falhou", "resultados de erro");
            Check(!QuickActions.Script.Contains("Invoke-Expression") && !QuickActions.Script.Contains("iex ") && QuickActions.Script.Contains("ReparsePoint")
                && QuickActions.Script.Contains("$permitidos") && QuickActions.Script.Contains("'Spooler'"), "script fixo: não executa texto do pedido e ignora atalhos");
            var xml = QuickActions.TaskXml(new DateTime(2026, 12, 21, 10, 0, 0));
            Check(xml.Contains("<UserId>S-1-5-18</UserId>") && xml.Contains("<Interval>PT1M</Interval>") && xml.Contains("&quot;") && !xml.Contains("-File \""), "tarefa como SYSTEM a cada minuto, com aspas escapadas");
            Check(QuickActions.TaskArguments().StartsWith("/c if exist \"") && QuickActions.TaskArguments().Contains("pedido-*.txt"), "PowerShell só abre quando há pedido");
            Check(QuickActions.Question(qa).Contains("(tec)") && QuickActions.Question(qa).EndsWith("Preparar agora?"), "texto da pergunta do preparo");
            var pedido = PanelApi.ParseOrders(Json.Parse("{\"ok\":true,\"action\":{\"id\":9,\"action\":\"fila_impressao\"}}"));
            Check(pedido.Action != null && pedido.Action.Id == 9, "consulta do painel traz a ação rápida");
        }

        // ---------- navegar pela internet de uma loja ----------
        {
            var ate = ExitNode.ParseUntil(Json.Parse("{\"ok\":true,\"wake\":[],\"exitUntil\":\"2026-12-18T16:00:00Z\"}"));
            Check(ate.HasValue && ate.Value == new DateTime(2026, 12, 18, 16, 0, 0, DateTimeKind.Utc) && ate.Value.Kind == DateTimeKind.Utc, "fim da liberação lido em UTC");
            Check(!ExitNode.ParseUntil(Json.Parse("{\"ok\":true,\"exitUntil\":null}")).HasValue && !ExitNode.ParseUntil(Json.Parse("{\"ok\":true}")).HasValue
                && !ExitNode.ParseUntil(null).HasValue && !ExitNode.ParseUntil(Json.Parse("{\"exitUntil\":\"lixo\"}")).HasValue, "sem liberação (painel antigo, nulo ou lixo)");
            var agora = new DateTime(2026, 12, 18, 12, 0, 0, DateTimeKind.Utc);
            Check(ExitNode.Decide(ate, agora, false) == ExitNode.StoreAction.Advertise, "liberado e sem anunciar: anuncia");
            Check(ExitNode.Decide(ate, agora, true) == ExitNode.StoreAction.None, "liberado e anunciando: nada");
            Check(ExitNode.Decide(ate, ate.Value, true) == ExitNode.StoreAction.Stop, "chegou a hora: para, mesmo sem o painel responder");
            Check(ExitNode.Decide(null, agora, true) == ExitNode.StoreAction.Stop, "desligado no painel: para");
            Check(ExitNode.Decide(null, agora, false) == ExitNode.StoreAction.None, "nunca liberado: nada");
            Check(ExitNode.StoreLabel(ate.Value).StartsWith("O suporte pode usar a internet desta máquina até ") && ExitNode.StoreLabel(ate.Value).EndsWith(ate.Value.ToLocalTime().ToString("HH:mm")), "texto da bandeja com a hora local");

            Func<string, Status> stDe = (peers) => TailscaleClient.ParseStatus("{\"BackendState\":\"Running\",\"Self\":{\"HostName\":\"tec\",\"DNSName\":\"tec.rgc.\",\"TailscaleIPs\":[\"100.64.0.9\"],\"UserID\":1},\"Peer\":{" + peers + "}}");
            const string caixa = "\"k1\":{\"ID\":\"n1\",\"HostName\":\"caixa\",\"DNSName\":\"caixa.rgc.\",\"TailscaleIPs\":[\"100.64.0.2\"],\"Online\":true,\"ExitNodeOption\":true,\"PrimaryRoutes\":[\"0.0.0.0/0\",\"::/0\"]}";
            const string pdv = "\"k2\":{\"ID\":\"n2\",\"HostName\":\"pdv\",\"DNSName\":\"pdv.rgc.\",\"TailscaleIPs\":[\"100.64.0.3\"],\"Online\":false,\"ExitNodeOption\":true}";
            const string serv = "\"k3\":{\"ID\":\"n3\",\"HostName\":\"serv\",\"DNSName\":\"serv.rgc.\",\"TailscaleIPs\":[\"100.64.0.4\"],\"Online\":true}";
            var s1 = stDe(caixa + "," + pdv + "," + serv);
            var op = ExitNode.Options(s1);
            Check(op.Count == 1 && op[0].Name == "caixa", "menu do suporte: só quem oferece saída e está ligado");
            Check(s1.Peers.First(p => p.Name == "caixa").Routes.Count == 0, "a saída não aparece como sub-rede");
            Check(ExitNode.Current(s1) == null && ExitNode.StaleSelection(s1) == null, "sem saída em uso: nada a limpar");
            Check(ExitNode.Options(stDe("")).Count == 0, "loja: ninguém oferece saída, o menu some");

            var usando = TailscaleClient.ParseStatus("{\"BackendState\":\"Running\",\"ExitNodeStatus\":{\"ID\":\"n1\",\"Online\":true,\"TailscaleIPs\":[\"100.64.0.2/32\"]},\"Peer\":{" + caixa.Replace("\"ExitNodeOption\":true", "\"ExitNodeOption\":true,\"ExitNode\":true") + "}}");
            Check(usando.ExitNodeId == "n1" && usando.ExitNodeIPv4 == "100.64.0.2", "saída em uso lida do status");
            Check(ExitNode.Current(usando) != null && ExitNode.Current(usando).Name == "caixa" && ExitNode.StaleSelection(usando) == null, "usando e ainda liberada: continua");
            var acabou = TailscaleClient.ParseStatus("{\"BackendState\":\"Running\",\"ExitNodeStatus\":{\"ID\":\"n1\",\"Online\":true,\"TailscaleIPs\":[\"100.64.0.2/32\"]},\"Peer\":{" + caixa.Replace("\"ExitNodeOption\":true", "\"ExitNodeOption\":false,\"ExitNode\":true") + "}}");
            Check(ExitNode.StaleSelection(acabou) == "caixa", "liberação acabou durante o uso: volta à própria internet");
            var sumiu = TailscaleClient.ParseStatus("{\"BackendState\":\"Running\",\"ExitNodeStatus\":{\"ID\":\"n9\",\"TailscaleIPs\":[\"100.64.0.7/32\"]},\"Peer\":{}}");
            Check(ExitNode.StaleSelection(sumiu) == "100.64.0.7", "a máquina de saída nem aparece mais: volta à própria internet");
            var desligado = TailscaleClient.ParseStatus("{\"BackendState\":\"Stopped\",\"ExitNodeStatus\":{\"ID\":\"n9\"},\"Peer\":{}}");
            Check(ExitNode.StaleSelection(desligado) == null, "VPN desligada: não mexe");
        }

        // ---------- CPU, memória e tempo ligado ----------
        Check(Metrics.CpuPercent(new CpuSample(100, 1000, 500), new CpuSample(500, 1800, 700)) == 60, "CPU: 600 de 1000 ocupados = 60% (o kernel inclui o ocioso)");
        Check(Metrics.CpuPercent(new CpuSample(0, 0, 0), new CpuSample(1000, 1000, 0)) == 0, "CPU parada = 0%");
        Check(Metrics.CpuPercent(new CpuSample(5, 5, 5), new CpuSample(5, 5, 5)) == -1, "sem intervalo: sem medida");

        // ---------- qualidade da conexão (1.13.0) ----------
        var nc = NetQuality.ParseNetcheck("{\"UDP\":true,\"IPv4\":true,\"MappingVariesByDestIP\":false,\"PreferredDERP\":999,\"RegionLatency\":{\"999\":23456789,\"1\":150000000}}");
        Check(nc != null && nc.Udp && !nc.HardNat && nc.DerpMs == 23, "netcheck: UDP, NAT e latência da região preferida em ms");
        var ncRuim = NetQuality.ParseNetcheck("{\"UDP\":false,\"MappingVariesByDestIP\":true,\"PreferredDERP\":0}");
        Check(ncRuim != null && !ncRuim.Udp && ncRuim.HardNat && ncRuim.DerpMs == -1, "netcheck sem região preferida: sem latência");
        Check(NetQuality.ParseNetcheck("isto não é json") == null && NetQuality.ParseNetcheck("{}") == null, "saída estranha do netcheck: nada");
        var stq = new Status();
        stq.Peers.Add(new Peer { Online = true, Active = true, Direct = true });
        stq.Peers.Add(new Peer { Online = true, Active = true, Direct = false, Relay = "sao" });
        stq.Peers.Add(new Peer { Online = true, Active = false, Direct = false });
        stq.Peers.Add(new Peer { Online = false, Active = true, Direct = true });
        nc.CountPeers(stq);
        Check(nc.DirectPeers == 1 && nc.RelayPeers == 1, "conta só as máquinas com tráfego agora");
        var mq = new MachineMetrics { Cpu = 10, Net = nc };
        var jq = Json.Serialize(mq.ToPayload());
        Check(jq.Contains("\"net\":{") && jq.Contains("\"derpMs\":23") && jq.Contains("\"relay\":1"), "métricas levam a qualidade da conexão: " + jq);
        Check(!Json.Serialize(new MachineMetrics { Cpu = 10 }.ToPayload()).Contains("net"), "sem netcheck nesta volta: sem o campo");
        Check(Metrics.CpuPercent(new CpuSample(900, 900, 900), new CpuSample(100, 100, 100)) == -1, "contador voltou: sem medida");
        var mt = new MachineMetrics { Cpu = 12, Mem = -1, UptimeS = 3600 }.ToPayload();
        Check(mt.Count == 2 && (int)mt["cpu"] == 12 && (long)mt["uptime"] == 3600 && !mt.ContainsKey("mem"), "métricas: só o que foi medido vai ao painel");
        CpuSample? prevCpu = null;
        var lida = Metrics.Collect(ref prevCpu);
        Check(lida.Cpu == -1, "primeira leitura não tem % (só o ponto de partida)");

        // ---------- envio de arquivos pela VPN ----------
        Check(FileTransfer.SafeName("..\\..\\Windows\\system32\\evil.dll") == "evil.dll", "nome: sem pastas (barra invertida)");
        Check(FileTransfer.SafeName("../../etc/passwd") == "passwd", "nome: sem pastas (barra)");
        Check(FileTransfer.SafeName("rel:at\"ó<rio>?.pdf") == "rel_at_ó_rio__.pdf", "nome: caracteres proibidos viram _");
        Check(FileTransfer.SafeName("CON.txt") == "_CON.txt" && FileTransfer.SafeName("nul") == "_nul", "nome reservado do Windows");
        Check(FileTransfer.SafeName("...") == "arquivo" && FileTransfer.SafeName("") == "arquivo" && FileTransfer.SafeName(null) == "arquivo", "nome vazio");
        Check(FileTransfer.SafeName("nota. ") == "nota", "sem ponto ou espaço no fim");
        var longo = FileTransfer.SafeName(new string('a', 300) + ".xlsx");
        Check(longo.Length == 120 && longo.EndsWith(".xlsx"), "nome longo cortado, extensão mantida");
        Check(FileTransfer.SafeName("a\u0001b.txt") == "a_b.txt", "caractere de controle");

        var pasta = Path.Combine(Path.GetTempPath(), "rgc-arq-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(pasta);
        Check(FileTransfer.UniquePath(pasta, "x.txt") == Path.Combine(pasta, "x.txt"), "caminho livre");
        File.WriteAllText(Path.Combine(pasta, "x.txt"), "1");
        File.WriteAllText(Path.Combine(pasta, "x (2).txt"), "2");
        Check(FileTransfer.UniquePath(pasta, "x.txt") == Path.Combine(pasta, "x (3).txt"), "não substitui: x (3).txt");

        var hdr = new TransferHeader { Name = "nota.pdf", Size = 5000000000L, Sha256 = new string('a', 64), From = "SUPORTE-01" };
        var linha = FileTransfer.BuildHeader(hdr);
        var lido = FileTransfer.ParseHeader(linha.TrimEnd('\n'));
        Check(linha.StartsWith("RGCF1 {") && linha.EndsWith("\n") && lido != null && lido.Name == "nota.pdf" && lido.Size == 5000000000L
            && lido.From == "SUPORTE-01", "cabeçalho: ida e volta (tamanho acima de 2 GB)");
        Check(FileTransfer.ParseHeader("GET / HTTP/1.1") == null && FileTransfer.ParseHeader(null) == null, "cabeçalho de outra coisa: recusado");
        Check(FileTransfer.ParseHeader("RGCF1 {\"name\":\"a\",\"size\":1,\"sha256\":\"xyz\"}") == null, "SHA-256 inválido: recusado");
        Check(FileTransfer.ParseHeader("RGCF1 {\"name\":\"\",\"size\":1,\"sha256\":\"" + new string('b', 64) + "\"}") == null, "sem nome: recusado");
        Check(FileTransfer.ParseHeader("RGCF1 {\"name\":\"a\",\"size\":-1,\"sha256\":\"" + new string('b', 64) + "\"}") == null, "tamanho negativo: recusado");
        Check(FileTransfer.ParseHeader("RGCF1 lixo") == null, "JSON quebrado: recusado");

        // quem pode mandar: só máquina conhecida da VPN e de outra rede (suporte)
        var stLoja = new Status { BackendState = "Running", SelfUserId = "5", SelfIPv4 = "100.64.0.3" };
        stLoja.Peers.Add(new Peer { IPv4 = "100.64.0.9", UserId = "1", Name = "suporte01" });
        stLoja.Peers.Add(new Peer { IPv4 = "100.64.0.4", UserId = "5", Name = "caixa02" });
        Check(FileTransfer.CheckSender("100.64.0.9", stLoja) == null, "suporte (outra rede) pode mandar");
        Check(FileTransfer.CheckSender("100.64.0.4", stLoja) != null, "máquina da mesma loja não pode");
        Check(FileTransfer.CheckSender("192.168.0.50", stLoja) != null, "IP fora da VPN não pode");
        Check(FileTransfer.CheckSender("100.64.0.77", stLoja) != null, "IP da VPN que não é uma máquina conhecida não pode");
        Check(FileTransfer.CheckSender("100.64.0.9", new Status { BackendState = "Stopped", SelfUserId = "5" }) != null, "VPN desligada: ninguém");
        var semMinhaRede = new Status { BackendState = "Running" };
        semMinhaRede.Peers.Add(new Peer { IPv4 = "100.64.0.9", UserId = "1" });
        Check(FileTransfer.CheckSender("100.64.0.9", semMinhaRede) != null, "sem saber a própria rede: ninguém");
        var stReal = TailscaleClient.ParseStatus(json);
        Check(stReal.SelfUserId == "5", "a rede desta máquina vem do status do Tailscale");
        var fw = FileTransfer.FirewallScript("C:\\Users\\Ana\\AppData\\Local\\Programs\\RGConnect\\RGConnect.exe");
        Check(fw.Contains("localport=41680") && fw.Contains("remoteip=100.64.0.0/10") && fw.Contains("dir=in") && fw.Contains("protocol=TCP")
            && fw.Contains("program=\"C:\\Users\\Ana\\AppData\\Local\\Programs\\RGConnect\\RGConnect.exe\"") && fw.Contains("delete rule"),
            "firewall: só a porta, só a faixa da VPN, só este programa, sem repetir a regra");

        // envio de verdade, pela rede local da máquina de teste
        var recebidos = Path.Combine(pasta, "recebidos");
        var chegou = new List<string>();
        var recusas = new List<string>();
        Func<string, string> soLocal = ip => ip == "127.0.0.1" ? null : "não é uma máquina da VPN";
        using (var rx = new FileReceiver(System.Net.IPAddress.Loopback, 0, recebidos, soLocal,
            (h, caminho) => { lock (chegou) chegou.Add(h.From + "|" + caminho); }, (ip, why) => { lock (recusas) recusas.Add(why); }))
        {
            rx.Start();
            var origem = Path.Combine(pasta, "relatório de vendas.xlsx");
            var conteudo = new byte[300000];
            new Random(7).NextBytes(conteudo);
            File.WriteAllBytes(origem, conteudo);
            long ultimo = 0;
            var salvo = FileTransfer.Send("127.0.0.1", rx.Port, origem, "SUPORTE-01", (n, t) => ultimo = n);
            var destino = Path.Combine(recebidos, salvo);
            Check(salvo == "relatório de vendas.xlsx" && File.Exists(destino) && File.ReadAllBytes(destino).SequenceEqual(conteudo), "arquivo chega inteiro, com o nome");
            Check(ultimo == conteudo.Length, "progresso chega ao total");
            Thread.Sleep(200);
            lock (chegou) Check(chegou.Count == 1 && chegou[0] == "SUPORTE-01|" + destino, "aviso de recebido com quem mandou");
            var salvo2 = FileTransfer.Send("127.0.0.1", rx.Port, origem, "SUPORTE-01", null);
            Check(salvo2 == "relatório de vendas (2).xlsx", "segundo envio não substitui o primeiro");
            var vazio = Path.Combine(pasta, "vazio.txt");
            File.WriteAllText(vazio, "");
            Check(FileTransfer.Send("127.0.0.1", rx.Port, vazio, "x", null) == "vazio.txt", "arquivo vazio também vai");

            // alguém que manda um conteúdo diferente do SHA-256 anunciado: nada fica gravado
            using (var c = new System.Net.Sockets.TcpClient("127.0.0.1", rx.Port))
            using (var ns = c.GetStream())
            {
                var h = FileTransfer.BuildHeader(new TransferHeader { Name = "falso.exe", Size = 4, Sha256 = new string('0', 64), From = "x" });
                var hb = System.Text.Encoding.UTF8.GetBytes(h);
                ns.Write(hb, 0, hb.Length);
                Check(FileTransfer.ReadLine(ns) == "OK", "aceita o cabeçalho");
                ns.Write(new byte[] { 1, 2, 3, 4 }, 0, 4);
                var resp = FileTransfer.ReadLine(ns);
                Check(resp != null && resp.StartsWith("NO ") && resp.Contains("diferente"), "conteúdo diferente: recusado");
            }
            // conexão que cai no meio: nada fica gravado
            using (var c = new System.Net.Sockets.TcpClient("127.0.0.1", rx.Port))
            using (var ns = c.GetStream())
            {
                var hb = System.Text.Encoding.UTF8.GetBytes(FileTransfer.BuildHeader(new TransferHeader { Name = "pela-metade.bin", Size = 1000, Sha256 = new string('0', 64) }));
                ns.Write(hb, 0, hb.Length);
                FileTransfer.ReadLine(ns);
                ns.Write(new byte[10], 0, 10);
            }
            // pedido que não é do RGConnect e arquivo grande demais
            using (var c = new System.Net.Sockets.TcpClient("127.0.0.1", rx.Port))
            using (var ns = c.GetStream())
            {
                var hb = System.Text.Encoding.UTF8.GetBytes("GET / HTTP/1.1\r\n");
                ns.Write(hb, 0, hb.Length);
                var resp = FileTransfer.ReadLine(ns);
                Check(resp != null && resp.StartsWith("NO "), "pedido de outra coisa: recusado");
            }
            // o recebedor responde antes de liberar a vaga da conexão anterior; se as duas vagas ainda estão ocupadas
            // pelas conexões acima, espera um pouco e tenta de novo (senão o teste falha de vez em quando no CI)
            string respGrande = null;
            for (int tentativa = 0; tentativa < 20; tentativa++)
            {
                using (var c = new System.Net.Sockets.TcpClient("127.0.0.1", rx.Port))
                using (var ns = c.GetStream())
                {
                    var hb = System.Text.Encoding.UTF8.GetBytes(FileTransfer.BuildHeader(new TransferHeader { Name = "g.iso", Size = FileTransfer.MaxBytes + 1, Sha256 = new string('0', 64) }));
                    ns.Write(hb, 0, hb.Length);
                    respGrande = FileTransfer.ReadLine(ns);
                }
                if (respGrande == null || !respGrande.Contains("já está recebendo")) break;
                Thread.Sleep(100);
            }
            Check(respGrande != null && respGrande.Contains("4 GB"), "acima de 4 GB: recusado antes de receber");
            Thread.Sleep(300);
            var sobras = Directory.GetFiles(recebidos).Select(Path.GetFileName).OrderBy(x => x).ToList();
            Check(string.Join(",", sobras) == "relatório de vendas (2).xlsx,relatório de vendas.xlsx,vazio.txt", "só os arquivos certos ficam na pasta (sem parciais): " + string.Join(",", sobras));
        }
        // quem não pode mandar é recusado antes de qualquer leitura
        using (var rx = new FileReceiver(System.Net.IPAddress.Loopback, 0, Path.Combine(pasta, "r2"), ip => "só a equipe de suporte pode mandar arquivos para esta máquina", null, null))
        {
            rx.Start();
            try { FileTransfer.Send("127.0.0.1", rx.Port, Path.Combine(pasta, "x.txt"), "caixa02", null); Check(false, "recusado deveria falhar"); }
            catch (TransferException e) { Check(e.Message.Contains("só a equipe de suporte"), "quem não pode mandar recebe o motivo: " + e.Message); }
            Check(!Directory.Exists(Path.Combine(pasta, "r2")) || Directory.GetFiles(Path.Combine(pasta, "r2")).Length == 0, "nada gravado para quem não pode");
        }
        // máquina que não escuta (app antigo ou recebimento desligado)
        var livre = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
        livre.Start();
        var portaLivre = ((System.Net.IPEndPoint)livre.LocalEndpoint).Port;
        livre.Stop();
        try { FileTransfer.Send("127.0.0.1", portaLivre, Path.Combine(pasta, "x.txt"), "s", null); Check(false, "sem ninguém escutando deveria falhar"); }
        catch (TransferException e) { Check(e.Message.Contains("1.7.0") && e.Message.Contains("Receber arquivos"), "sem ninguém escutando: diz o que conferir"); }

        Console.WriteLine(fails == 0 ? "TODOS OS TESTES PASSARAM" : fails + " FALHA(S)");
        return fails == 0 ? 0 : 1;
    }
}
