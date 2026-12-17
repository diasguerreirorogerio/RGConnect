using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net;
using System.Net.Sockets;

namespace RGConnectTray
{
    /// <summary>
    /// Wake-on-LAN: manda o "pacote mágico" na rede local para ligar outra máquina. O painel diz quais MACs acordar; este app
    /// só repete o pacote nas redes locais dele (porta UDP 9, para o endereço de broadcast).
    /// </summary>
    public static class WakeOnLan
    {
        /// <summary>6 bytes 0xFF seguidos do MAC repetido 16 vezes (102 bytes). Null se o MAC não for válido.</summary>
        public static byte[] MagicPacket(string mac)
        {
            var m = Inventory.MacBytes(mac);
            if (m == null) return null;
            var p = new byte[6 + 16 * 6];
            for (int i = 0; i < 6; i++) p[i] = 0xFF;
            for (int r = 0; r < 16; r++) Array.Copy(m, 0, p, 6 + r * 6, 6);
            return p;
        }

        /// <summary>Endereço de broadcast de uma faixa (ex.: 192.168.0.0/24 → 192.168.0.255). Null se a faixa for inválida.</summary>
        public static string DirectedBroadcast(string cidr)
        {
            var parts = (cidr ?? "").Split('/');
            IPAddress a;
            int bits;
            if (parts.Length != 2 || !IPAddress.TryParse(parts[0], out a) || a.AddressFamily != AddressFamily.InterNetwork) return null;
            if (!int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out bits) || bits < 1 || bits > 30) return null;
            var b = a.GetAddressBytes();
            uint ip = ((uint)b[0] << 24) | ((uint)b[1] << 16) | ((uint)b[2] << 8) | b[3];
            uint mask = bits == 0 ? 0 : uint.MaxValue << (32 - bits);
            uint bc = (ip & mask) | ~mask;
            return string.Format(CultureInfo.InvariantCulture, "{0}.{1}.{2}.{3}", bc >> 24, (bc >> 16) & 255, (bc >> 8) & 255, bc & 255);
        }

        /// <summary>Para onde mandar: o broadcast geral e o de cada rede local (sem repetir).</summary>
        public static List<string> Targets(IEnumerable<string> lanCidrs)
        {
            var list = new List<string> { "255.255.255.255" };
            foreach (var c in lanCidrs ?? Enumerable.Empty<string>())
            {
                var bc = DirectedBroadcast(c);
                if (bc != null && !list.Contains(bc)) list.Add(bc);
            }
            return list;
        }

        /// <summary>Manda o pacote de cada MAC para cada destino, três vezes. Devolve quantos pacotes saíram.</summary>
        public static int Send(IEnumerable<string> macs, IEnumerable<string> targets)
        {
            int sent = 0;
            var packets = (macs ?? Enumerable.Empty<string>()).Select(MagicPacket).Where(p => p != null).ToList();
            if (packets.Count == 0) return 0;
            using (var udp = new UdpClient())
            {
                udp.EnableBroadcast = true;
                for (int round = 0; round < 3; round++)
                {
                    foreach (var t in targets)
                    {
                        foreach (var p in packets)
                        {
                            try { udp.Send(p, p.Length, new IPEndPoint(IPAddress.Parse(t), 9)); sent++; }
                            catch (Exception) { }
                        }
                    }
                }
            }
            return sent;
        }
    }
}
