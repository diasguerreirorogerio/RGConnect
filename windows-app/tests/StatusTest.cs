using System;
using System.IO;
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

        var off = TailscaleClient.ParseStatus("{\"BackendState\":\"NeedsLogin\",\"Self\":{\"HostName\":\"pc\"},\"Peer\":null,\"User\":null}");
        Check(!off.Connected && !off.LoggedIn, "NeedsLogin");
        var down = TailscaleClient.ParseStatus("failed to connect to local tailscaled; it doesn't appear to be running");
        Check(!down.ServiceOk && down.Error.Contains("tailscaled"), "serviço parado");

        // configuração embutida no final do exe
        var cfg = AppConfig.Load();
        Check(cfg.PanelUrl == "https://vpn.teste.sslip.io", "config embutida: " + cfg.PanelUrl);
        Check(cfg.LoginServer == "https://hs.teste.sslip.io", "login server embutido: " + cfg.LoginServer);

        Console.WriteLine(fails == 0 ? "TODOS OS TESTES PASSARAM" : fails + " FALHA(S)");
        return fails == 0 ? 0 : 1;
    }
}
