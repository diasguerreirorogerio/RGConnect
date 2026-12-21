using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("RGConnect")]
[assembly: System.Reflection.AssemblyProduct("RGConnect")]
[assembly: System.Reflection.AssemblyDescription("RGConnect - rede privada estilo Hamachi")]
[assembly: System.Reflection.AssemblyVersion(RGConnectTray.AppInfo.Version + ".0")]
[assembly: System.Reflection.AssemblyFileVersion(RGConnectTray.AppInfo.Version + ".0")]
[assembly: System.Reflection.AssemblyInformationalVersion(RGConnectTray.AppInfo.Version)]

namespace RGConnectTray
{
    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [STAThread]
        static void Main(string[] args)
        {
            // .NET Framework 4.8 no Windows 10 pode usar TLS antigo por padrão.
            try
            {
                System.Net.ServicePointManager.SecurityProtocol =
                    System.Net.SecurityProtocolType.Tls12 | (System.Net.SecurityProtocolType)12288;
            }
            catch (Exception)
            {
                try { System.Net.ServicePointManager.SecurityProtocol = System.Net.SecurityProtocolType.Tls12; } catch (Exception) { }
            }
            // preparo das ações rápidas: o próprio app se chama como administrador (depois do UAC), faz só isso e sai
            if (args.Length >= 1 && args[0] == "--preparar-acoes")
            {
                Environment.ExitCode = QuickActions.PrepareElevated(args.Length >= 2 ? args[1] : "");
                return;
            }
            bool minimized = false;
            bool updated = false;
            string invite = null;
            for (int i = 0; i < args.Length; i++)
            {
                var a = args[i];
                if (a == "--minimized" || a == "/minimized") minimized = true;
                else if (a == "--updated") { updated = true; minimized = true; }
                else if ((a == "--convite" || a == "/convite") && i + 1 < args.Length) invite = args[++i].Trim().ToUpperInvariant();
            }

            // Windows 7 e 8: o Tailscale não roda mais e o servidor recusa os clientes antigos. Explica e sai,
            // em vez de falhar depois sem explicação.
            int osMajor, osMinor;
            if (OsSupport.TryRead(out osMajor, out osMinor) && !OsSupport.IsSupported(osMajor))
            {
                MessageBox.Show(OsSupport.Message(osMajor, osMinor), "RGConnect: Windows sem suporte",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            if (SelfInstall.InstallIfNeeded(args)) return;

            // Uma instância por usuário. Se já estiver aberta, pede para a outra mostrar a janela.
            bool created;
            using (var mutex = new Mutex(true, @"Local\RGConnectTray", out created))
            using (var showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\RGConnectTray-Show"))
            {
                if (!created && updated)
                {
                    // Atualização: espera a versão anterior terminar de fechar.
                    try { created = mutex.WaitOne(20000); }
                    catch (AbandonedMutexException) { created = true; }
                }
                if (!created)
                {
                    showEvent.Set();
                    return;
                }
                if (updated) Updater.CleanupOld();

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

                var ctx = new TrayContext(minimized, invite, updated);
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
