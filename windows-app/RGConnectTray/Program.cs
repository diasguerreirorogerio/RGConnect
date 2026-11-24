using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("RGConnect")]
[assembly: System.Reflection.AssemblyProduct("RGConnect")]
[assembly: System.Reflection.AssemblyDescription("RGConnect - rede privada estilo Hamachi")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.0.0.0")]

namespace RGConnectTray
{
    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [STAThread]
        static void Main(string[] args)
        {
            bool minimized = false;
            string invite = null;
            for (int i = 0; i < args.Length; i++)
            {
                var a = args[i];
                if (a == "--minimized" || a == "/minimized") minimized = true;
                else if ((a == "--convite" || a == "/convite") && i + 1 < args.Length) invite = args[++i].Trim().ToUpperInvariant();
            }

            if (SelfInstall.InstallIfNeeded(args)) return;

            // Uma instância por usuário. Se já estiver aberta, pede para a outra mostrar a janela.
            bool created;
            using (var mutex = new Mutex(true, @"Local\RGConnectTray", out created))
            using (var showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\RGConnectTray-Show"))
            {
                if (!created)
                {
                    showEvent.Set();
                    return;
                }

                try { SetProcessDPIAware(); } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.ThreadException += (s, e) =>
                    MessageBox.Show(e.Exception.Message, "RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Error);

                // Na primeira execução, já deixa configurado para iniciar com o Windows.
                var firstRunFlag = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "RGConnect", "installed.flag");
                if (!System.IO.File.Exists(firstRunFlag))
                {
                    TrayContext.SetStartup(true);
                    try
                    {
                        System.IO.Directory.CreateDirectory(System.IO.Path.GetDirectoryName(firstRunFlag));
                        System.IO.File.WriteAllText(firstRunFlag, DateTime.Now.ToString("o"));
                    }
                    catch { }
                }

                var ctx = new TrayContext(minimized, invite);
                var waiter = new Thread(() =>
                {
                    while (true)
                    {
                        showEvent.WaitOne();
                        ctx.ShowFromOtherInstance();
                    }
                }) { IsBackground = true };
                waiter.Start();

                Application.Run(ctx);
                GC.KeepAlive(mutex);
            }
        }
    }
}
