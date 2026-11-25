using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace RGConnectTray
{
    public class LanInfo
    {
        public string Cidr;          // ex.: 192.168.0.0/24
        public string Interface;     // nome do adaptador
        public string LocalIp;       // IP desta máquina nessa rede
    }

    /// <summary>Descobre as redes locais desta máquina e monta as rotas para compartilhar.</summary>
    public static class LocalLan
    {
        public static List<LanInfo> Detect()
        {
            var list = new List<LanInfo>();
            NetworkInterface[] nics;
            try { nics = NetworkInterface.GetAllNetworkInterfaces(); }
            catch { return list; }

            foreach (var nic in nics)
            {
                try
                {
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback || nic.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    var desc = (nic.Description + " " + nic.Name).ToLowerInvariant();
                    if (desc.Contains("tailscale") || desc.Contains("wintun") || desc.Contains("hyper-v") ||
                        desc.Contains("virtualbox") || desc.Contains("vmware") || desc.Contains("wsl")) continue;

                    foreach (var ua in nic.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork || ua.IPv4Mask == null) continue;
                        uint ip = ToUInt(ua.Address);
                        uint mask = ToUInt(ua.IPv4Mask);
                        int bits = CountBits(mask);
                        if (bits < 16 || bits > 30) continue;   // evita faixas enormes ou ponto a ponto
                        uint net = ip & mask;
                        if (!IsPrivate(net)) continue;
                        var cidr = FromUInt(net) + "/" + bits;
                        if (list.Any(x => x.Cidr == cidr)) continue;
                        list.Add(new LanInfo { Cidr = cidr, Interface = nic.Name, LocalIp = ua.Address.ToString() });
                    }
                }
                catch { }
            }
            return list;
        }

        /// <summary>Prefixo 4via6 para a sub-rede IPv4 de um site (mesmo formato do Tailscale).</summary>
        public static string ToVia(int siteId, string cidr)
        {
            var parts = cidr.Split('/');
            uint net = ToUInt(IPAddress.Parse(parts[0]));
            int bits = int.Parse(parts[1], CultureInfo.InvariantCulture);
            return string.Format(CultureInfo.InvariantCulture, "fd7a:115c:a1e0:b1a:0:{0:x}:{1:x}:{2:x}/{3}",
                siteId, net >> 16, net & 0xffff, 96 + bits);
        }

        public static bool IsPrivate(uint net)
        {
            return (net >> 24) == 10 || (net >> 20) == ((172u << 4) | 1u) || (net >> 16) == ((192u << 8) | 168u);
        }

        static uint ToUInt(IPAddress a)
        {
            var b = a.GetAddressBytes();
            return ((uint)b[0] << 24) | ((uint)b[1] << 16) | ((uint)b[2] << 8) | b[3];
        }

        static string FromUInt(uint n)
        {
            return string.Format(CultureInfo.InvariantCulture, "{0}.{1}.{2}.{3}", n >> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255);
        }

        static int CountBits(uint mask)
        {
            int c = 0;
            while (mask != 0) { c += (int)(mask & 1); mask >>= 1; }
            return c;
        }
    }
}
