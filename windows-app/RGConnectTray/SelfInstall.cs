using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

namespace RGConnectTray
{
    /// <summary>
    /// Instalação simples, sem precisar de administrador: na primeira execução a partir de
    /// outra pasta (ex.: Downloads), copia o exe para %LOCALAPPDATA%\Programs\RGConnect,
    /// cria o atalho no menu Iniciar e abre a cópia instalada.
    /// </summary>
    static class SelfInstall
    {
        public static string InstallDir
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "RGConnect"); }
        }

        public static string InstalledExe { get { return Path.Combine(InstallDir, "RGConnect.exe"); } }

        /// <summary>Retorna true se o processo atual deve encerrar porque a cópia instalada foi aberta.</summary>
        public static bool InstallIfNeeded(string[] args)
        {
            try
            {
                var current = Path.GetFullPath(Application.ExecutablePath);
                if (string.Equals(current, Path.GetFullPath(InstalledExe), StringComparison.OrdinalIgnoreCase)) return false;
                if (Array.IndexOf(args, "--portable") >= 0) return false;

                // Fecha uma versão já instalada que esteja rodando, para poder substituir o arquivo.
                foreach (var p in Process.GetProcessesByName("RGConnect"))
                {
                    try
                    {
                        if (p.Id != Process.GetCurrentProcess().Id &&
                            string.Equals(p.MainModule.FileName, InstalledExe, StringComparison.OrdinalIgnoreCase))
                        {
                            p.Kill();
                            p.WaitForExit(5000);
                        }
                    }
                    catch { }
                }

                Directory.CreateDirectory(InstallDir);
                File.Copy(current, InstalledExe, true);
                CreateShortcut(
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "RGConnect.lnk"),
                    InstalledExe, "RGConnect - rede privada");

                Process.Start(InstalledExe, string.Join(" ", Array.ConvertAll(args, a => "\"" + a.Replace("\"", "") + "\"")));
                return true;
            }
            catch
            {
                // Se não der para instalar (pasta bloqueada, antivírus), roda daqui mesmo.
                return false;
            }
        }

        static void CreateShortcut(string lnkPath, string target, string description)
        {
            try
            {
                var shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                var shell = Activator.CreateInstance(shellType);
                var lnk = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                var t = lnk.GetType();
                t.InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { target });
                t.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk, new object[] { Path.GetDirectoryName(target) });
                t.InvokeMember("Description", BindingFlags.SetProperty, null, lnk, new object[] { description });
                t.InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { target + ",0" });
                t.InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, null);
            }
            catch { }
        }
    }
}
