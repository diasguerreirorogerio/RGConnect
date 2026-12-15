using System;
using Microsoft.Win32;

namespace RGConnectTray
{
    /// <summary>
    /// Versão mínima do Windows. O cliente Tailscale atual exige Windows 10 ou mais novo, e o servidor
    /// recusa clientes antigos (os últimos que instalavam no Windows 7 e 8). Sem isso, o app falharia
    /// sem explicação ao instalar o Tailscale ou ao entrar na rede.
    /// </summary>
    public static class OsSupport
    {
        /// <summary>Windows 10 e 11 têm versão principal 10.</summary>
        public static bool IsSupported(int major) { return major >= 10; }

        /// <summary>Nome do Windows a partir da versão do núcleo (6.1 = 7, 6.2 = 8, 6.3 = 8.1).</summary>
        public static string Name(int major, int minor)
        {
            if (major == 6 && minor == 1) return "Windows 7";
            if (major == 6 && minor == 2) return "Windows 8";
            if (major == 6 && minor == 3) return "Windows 8.1";
            if (major == 6 && minor == 0) return "Windows Vista";
            if (major < 6) return "Windows XP ou anterior";
            return "Windows " + major + "." + minor;
        }

        public static string Message(int major, int minor)
        {
            return "Este computador usa " + Name(major, minor) + ", e o RGConnect precisa do Windows 10 ou 11.\n\n"
                 + "O programa de VPN que o RGConnect usa (Tailscale) não funciona mais nessa versão do Windows, "
                 + "e o servidor recusa as versões antigas dele.\n\n"
                 + "O que dá para fazer:\n"
                 + "• Atualizar este computador para o Windows 10 ou 11.\n"
                 + "• Ou acessar este computador por outro da mesma rede local que tenha o RGConnect: "
                 + "nele, use Rede > Compartilhar a rede local desta máquina.";
        }

        /// <summary>
        /// Versão real do Windows, lida do registro. Environment.OSVersion mente no .NET Framework sem
        /// manifesto (mostra 6.2 no Windows 10). CurrentMajorVersionNumber só existe do Windows 10 em diante.
        /// Devolve false quando não dá para ler (por exemplo, fora do Windows): aí o app não bloqueia nada.
        /// </summary>
        public static bool TryRead(out int major, out int minor)
        {
            major = 0; minor = 0;
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return false;
            try
            {
                using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion"))
                {
                    if (k == null) return false;
                    var maj = k.GetValue("CurrentMajorVersionNumber");
                    if (maj is int)
                    {
                        major = (int)maj;
                        var min = k.GetValue("CurrentMinorVersionNumber");
                        minor = min is int ? (int)min : 0;
                        return true;
                    }
                    return ParseCurrentVersion(k.GetValue("CurrentVersion") as string, out major, out minor);
                }
            }
            catch (Exception) { return false; }
        }

        /// <summary>Lê "6.1" (o valor CurrentVersion do Windows 7 e 8).</summary>
        public static bool ParseCurrentVersion(string s, out int major, out int minor)
        {
            major = 0; minor = 0;
            if (string.IsNullOrEmpty(s)) return false;
            var p = s.Trim().Split('.');
            if (p.Length < 2) return false;
            return int.TryParse(p[0], out major) && int.TryParse(p[1], out minor);
        }
    }
}
