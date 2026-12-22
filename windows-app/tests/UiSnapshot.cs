using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using RGConnectTray;

// Abre a janela com um status de exemplo e salva uma imagem (teste visual no Linux/Mono).
static class UiSnapshot
{
    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        var json = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "status-sample.json"));
        var st = TailscaleClient.ParseStatus(json);
        var f = new MainForm();
        f.Show();
        f.Render(st);
        Application.DoEvents();
        f.StartPosition = FormStartPosition.Manual; Save(f, args[0] + "-main.png");

        var j = new JoinForm("caixa01", "Loja Centro");
        j.Show();
        Application.DoEvents();
        Save(j, args[0] + "-join.png");

        var s = new SettingsForm(new AppConfig(), true);
        s.Show();
        Application.DoEvents();
        Save(s, args[0] + "-settings.png");

        var lans = new System.Collections.Generic.List<LanInfo> {
            new LanInfo { Cidr = "192.168.0.0/24", Interface = "Ethernet", LocalIp = "192.168.0.15" } };
        var sh = new ShareLanForm(lans, true, "");
        sh.Show();
        Application.DoEvents();
        Save(sh, args[0] + "-share.png");

        var rb = new RebootForm(new RebootOrder { Id = 1, By = "tec", Seconds = 300, CanPostpone = true });
        rb.Show();
        Application.DoEvents();
        Save(rb, args[0] + "-reboot.png");

        var sa = new ScreenshotAskForm(new ScreenshotOrder { Id = 1, By = "tec", Seconds = 60 });
        sa.Show();
        Application.DoEvents();
        Save(sa, args[0] + "-print.png");

        var ca = new ConsentForm(new ConsentOrder { Id = 1, By = "tec", What = "pela Área de Trabalho Remota", Reason = "erro na emissão de nota fiscal no caixa 2, cliente esperando no balcão", Seconds = 120 });
        ca.Show();
        Application.DoEvents();
        Save(ca, args[0] + "-autorizacao.png");

        var qp = new QuickPrepareForm(new QuickOrder { Id = 1, By = "tec", Action = "fila_impressao" });
        qp.Show();
        Application.DoEvents();
        Save(qp, args[0] + "-acoes.png");

        var busy = new BusyForm("Aguardando a aprovação do administrador (2 min)...");
        busy.AllowCancel();
        busy.Show();
        Application.DoEvents();
        Save(busy, args[0] + "-busy.png");

        // verificar esta máquina: um cenário com problemas (troca de domínio, DNS e RDP)
        var viva = TailscaleClient.ParseStatus(json);
        viva.Health = new System.Collections.Generic.List<string> { "Tailscale não consegue alcançar o servidor de controle" };
        var din = new DiagInput { St = viva, AppVersion = AppInfo.Version, PanelUrl = "https://vpn.rgconnect.tech", PanelChecked = true,
            PanelLoginServer = "https://hs.rgconnect.tech", ControlUrl = "https://hs.179.66.139.189.sslip.io", DnsOk = false,
            RdpEnabled = true, RdpListening = true, RdpFirewall = false, LatestVersion = "99.0.0" };
        var checks = Diagnostics.Evaluate(din);
        var dg = new DiagnosticsForm();
        dg.Show();
        dg.ShowResult(checks, Diagnostics.Report(checks, din, DateTime.Now));
        Application.DoEvents();
        Save(dg, args[0] + "-diag.png");

        // mover para o servidor novo: a janela de entrada em modo migração
        var mig = new JoinForm("not-rogerio", null);
        mig.UseMigration("rederogerio", "hs.179.66.139.189.sslip.io", "hs.rgconnect.tech");
        mig.Show();
        Application.DoEvents();
        Save(mig, args[0] + "-migrar.png");

        var warn = new MainForm();
        warn.Show();
        warn.Render(st);
        warn.SetProblems(Diagnostics.Problems(checks));
        Application.DoEvents();
        warn.StartPosition = FormStartPosition.Manual; Save(warn, args[0] + "-main-warn.png");

        // pedir ajuda e mensagem do suporte
        var hp = new HelpRequestForm("caixa01");
        hp.Message.Text = "A impressora fiscal parou de imprimir o cupom.";
        hp.Show();
        Application.DoEvents();
        Save(hp, args[0] + "-ajuda.png");
        var sm = new SupportMessageForm(new SupportMessage { Id = 1, By = "rogerio", AtUtc = DateTime.UtcNow,
            Text = "Vou acessar seu computador agora para conferir a impressora. Não desligue a máquina, por favor." });
        sm.Show();
        Application.DoEvents();
        Save(sm, args[0] + "-mensagem.png");

        // chat com o suporte (app 1.19)
        var conversa = new System.Collections.Generic.List<ChatLine> {
            new ChatLine { Id = 1, FromStore = true, Text = "A impressora fiscal parou de imprimir o cupom.", AtUtc = DateTime.UtcNow.AddMinutes(-3) },
            new ChatLine { Id = 2, FromStore = false, Author = "rogerio", Text = "Vou olhar agora. Ela está ligada e com papel?", AtUtc = DateTime.UtcNow.AddMinutes(-2) },
            new ChatLine { Id = 3, FromStore = true, Text = "Está sim, a luz verde acesa.", AtUtc = DateTime.UtcNow.AddMinutes(-1) } };
        var ch = new ChatForm("caixa01", after => after == 0 ? conversa : new System.Collections.Generic.List<ChatLine>(), t => { });
        ch.Show();
        for (int i = 0; i < 20; i++) { Application.DoEvents(); System.Threading.Thread.Sleep(50); }
        Save(ch, args[0] + "-chat.png");

        // pergunta da loja antes de um script (rede com autorização da loja, app 1.22)
        var ask = new AskForm("Pedido do suporte", "O suporte quer rodar \"Limpar a fila de impressão\" neste computador. Permitir?",
            "Pedido por rogerio. O Windows vai pedir a permissão de administrador.", 120, "o script não roda.");
        ask.Show();
        Application.DoEvents();
        Save(ask, args[0] + "-pergunta.png");

        // senha do banco para o backup (app 1.24)
        var pgf = new PgPasswordForm(new PgBackupConfig { Db = "nca_adm", User = "postgres", Hour = 2 });
        pgf.Show();
        Application.DoEvents();
        Save(pgf, args[0] + "-senha-banco.png");

        // pergunta antes de instalar (app 1.23)
        var inst = new AskForm("Pedido do suporte", "O suporte quer instalar \"Leitor de PDF 24.1\" neste computador. Permitir?",
            "Pedido por rogerio. O programa é baixado do painel e conferido; depois o Windows pede a permissão de administrador. Pode levar alguns minutos.", 300, "o programa não é instalado.");
        inst.Show();
        Application.DoEvents();
        Save(inst, args[0] + "-instalar.png");

        var off = new MainForm();
        off.Show();
        off.Render(new Status());
        Application.DoEvents();
        Save(off, args[0] + "-notinstalled.png");
        Console.WriteLine("ok");
        return 0;
    }

    static void Save(Form f, string path)
    {
        f.Location = new Point(10, 10);
        f.BringToFront();
        for (int i = 0; i < 20; i++) { Application.DoEvents(); System.Threading.Thread.Sleep(50); }
        using (var bmp = new Bitmap(f.Width, f.Height))
        {
            using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(f.Location, Point.Empty, f.Size);
            bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png);
        }
    }
}
