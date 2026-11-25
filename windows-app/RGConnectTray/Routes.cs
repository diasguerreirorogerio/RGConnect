using System;
using System.Globalization;

namespace RGConnectTray
{
    /// <summary>Descrição das sub-redes (rotas) servidas por uma máquina, inclusive 4via6.</summary>
    public static class Routes
    {
        /// <summary>
        /// Converte "fd7a:115c:a1e0:b1a:0:7:c0a8:0/120" em site 7 e 192.168.0.0/24.
        /// Retorna false se não for um prefixo 4via6.
        /// </summary>
        public static bool TryFromVia(string prefix, out int siteId, out string cidr)
        {
            siteId = 0;
            cidr = null;
            if (string.IsNullOrEmpty(prefix)) return false;
            var parts = prefix.Split('/');
            if (parts.Length != 2) return false;
            int len;
            if (!int.TryParse(parts[1], out len)) return false;
            var g = ExpandIPv6(parts[0]);
            if (g == null) return false;
            if (g[0] != 0xfd7a || g[1] != 0x115c || g[2] != 0xa1e0 || g[3] != 0x0b1a) return false;
            int bits = len - 96;
            if (bits < 0 || bits > 32) return false;
            siteId = g[4] * 65536 + g[5];
            cidr = string.Format(CultureInfo.InvariantCulture, "{0}.{1}.{2}.{3}/{4}",
                g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255, bits);
            return true;
        }

        static int[] ExpandIPv6(string s)
        {
            s = s.ToLowerInvariant();
            var halves = s.Split(new[] { "::" }, StringSplitOptions.None);
            if (halves.Length > 2) return null;
            var head = halves[0].Length > 0 ? halves[0].Split(':') : new string[0];
            var tail = halves.Length == 2 && halves[1].Length > 0 ? halves[1].Split(':') : new string[0];
            int missing = 8 - head.Length - tail.Length;
            if ((halves.Length == 1 && missing != 0) || missing < 0) return null;
            var g = new int[8];
            int i = 0;
            try
            {
                foreach (var h in head) g[i++] = int.Parse(h, NumberStyles.HexNumber);
                i += halves.Length == 2 ? missing : 0;
                foreach (var h in tail) g[i++] = int.Parse(h, NumberStyles.HexNumber);
            }
            catch { return null; }
            return g;
        }

        /// <summary>Texto amigável: faixa e exemplo de como acessar.</summary>
        public static string Describe(string prefix, out string example)
        {
            int site;
            string cidr;
            if (TryFromVia(prefix, out site, out cidr))
            {
                var ip = cidr.Split('/')[0];
                if (ip.EndsWith(".0")) ip = ip.Substring(0, ip.Length - 2) + ".10";
                example = ip.Replace('.', '-') + "-via-" + site;
                return cidr + " (sem conflito, site " + site + ")";
            }
            var b = prefix.Split('/')[0];
            example = b.EndsWith(".0") ? b.Substring(0, b.Length - 2) + ".10" : b;
            return prefix;
        }
    }
}
