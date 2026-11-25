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

        var busy = new BusyForm("Aguardando a aprovação do administrador (2 min)...");
        busy.AllowCancel();
        busy.Show();
        Application.DoEvents();
        Save(busy, args[0] + "-busy.png");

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
