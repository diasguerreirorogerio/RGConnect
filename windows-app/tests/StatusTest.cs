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
