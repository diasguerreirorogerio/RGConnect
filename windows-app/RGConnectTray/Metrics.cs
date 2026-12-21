using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace RGConnectTray
{
    /// <summary>Uma leitura dos contadores de tempo do processador (em unidades de 100 ns, como o Windows informa).</summary>
    public struct CpuSample
    {
        public long Idle, Kernel, User;
        public CpuSample(long idle, long kernel, long user) { Idle = idle; Kernel = kernel; User = user; }
    }

    /// <summary>Uso do processador, da memória e tempo ligado. Vai para o painel a cada 5 minutos. Autodeclarado: só exibição.</summary>
    public class MachineMetrics
    {
        public int Cpu = -1;        // % médio desde a leitura anterior
        public int Mem = -1;        // % da memória em uso
        public long UptimeS = -1;   // segundos desde que o Windows ligou
        public NetQuality Net;      // qualidade da conexão (app 1.13+): a cada 15 minutos, null nas outras vezes

        public Dictionary<string, object> ToPayload()
        {
            var d = new Dictionary<string, object>();
            if (Cpu >= 0) d["cpu"] = Cpu;
            if (Mem >= 0) d["mem"] = Mem;
            if (UptimeS >= 0) d["uptime"] = UptimeS;
            if (Net != null) d["net"] = Net.ToPayload();
            return d;
        }
    }

    /// <summary>
    /// Qualidade da conexão desta máquina com a VPN: latência até o servidor retransmissor mais próximo (tailscale netcheck),
    /// se o UDP passa (sem UDP, tudo vai pelo retransmissor), se o NAT é "difícil" (muda a porta por destino) e quantas
    /// máquinas com tráfego agora estão em caminho direto ou pelo retransmissor. Autodeclarado: só exibição.
    /// </summary>
    public class NetQuality
    {
        public int DerpMs = -1;
        public bool Udp;
        public bool HardNat;
        public int DirectPeers;
        public int RelayPeers;

        public Dictionary<string, object> ToPayload()
        {
            var d = new Dictionary<string, object>();
            if (DerpMs >= 0) d["derpMs"] = DerpMs;
            d["udp"] = Udp; d["hardNat"] = HardNat; d["direct"] = DirectPeers; d["relay"] = RelayPeers;
            return d;
        }

        /// <summary>
        /// Interpreta "tailscale netcheck --format=json": UDP, MappingVariesByDestIP, PreferredDERP e RegionLatency (nanossegundos
        /// por região). null se a saída não for o JSON esperado.
        /// </summary>
        public static NetQuality ParseNetcheck(string json)
        {
            Dictionary<string, object> d;
            try { d = Json.Parse((json ?? "").Trim()); } catch (Exception) { return null; }
            if (d == null || !d.ContainsKey("UDP")) return null;
            var q = new NetQuality { Udp = Json.Bool(d, "UDP"), HardNat = Json.Bool(d, "MappingVariesByDestIP") };
            var pref = Json.Long(d, "PreferredDERP");
            var lat = Json.Obj(d, "RegionLatency");
            object v;
            if (pref > 0 && lat != null && lat.TryGetValue(pref.ToString(System.Globalization.CultureInfo.InvariantCulture), out v) && v != null)
            {
                double ns;
                try { ns = Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture); } catch (Exception) { ns = -1; }
                if (ns >= 0) q.DerpMs = (int)Math.Round(ns / 1e6);
            }
            return q;
        }

        /// <summary>Máquinas com tráfego agora (Active): quantas em caminho direto e quantas pelo retransmissor.</summary>
        public void CountPeers(Status st)
        {
            DirectPeers = 0; RelayPeers = 0;
            if (st == null) return;
            foreach (var p in st.Peers)
            {
                if (!p.Online || !p.Active) continue;
                if (p.Direct) DirectPeers++; else RelayPeers++;
            }
        }
    }

    public static class Metrics
    {
        /// <summary>
        /// % de uso entre duas leituras. No Windows o tempo "kernel" já inclui o ocioso, então total = kernel + user e
        /// ocupado = total - ocioso. -1 se as leituras não servem (contador voltou, intervalo zero).
        /// </summary>
        public static int CpuPercent(CpuSample a, CpuSample b)
        {
            long idle = b.Idle - a.Idle, total = (b.Kernel - a.Kernel) + (b.User - a.User);
            if (total <= 0 || idle < 0 || idle > total) return -1;
            return (int)Math.Round(100.0 * (total - idle) / total);
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FileTime { public uint Low; public uint High; public long Value { get { return ((long)High << 32) | Low; } } }

        [StructLayout(LayoutKind.Sequential)]
        class MemoryStatusEx
        {
            public uint Length = (uint)Marshal.SizeOf(typeof(MemoryStatusEx));
            public uint MemoryLoad;
            public ulong TotalPhys, AvailPhys, TotalPageFile, AvailPageFile, TotalVirtual, AvailVirtual, AvailExtendedVirtual;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetSystemTimes(out FileTime idle, out FileTime kernel, out FileTime user);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GlobalMemoryStatusEx([In, Out] MemoryStatusEx m);

        [DllImport("kernel32.dll")]
        static extern ulong GetTickCount64();

        static bool OnWindows { get { return Environment.OSVersion.Platform == PlatformID.Win32NT; } }

        /// <summary>Leitura atual do processador; null fora do Windows ou se falhar.</summary>
        public static CpuSample? ReadCpu()
        {
            if (!OnWindows) return null;
            try
            {
                FileTime i, k, u;
                if (!GetSystemTimes(out i, out k, out u)) return null;
                return new CpuSample(i.Value, k.Value, u.Value);
            }
            catch (Exception) { return null; }
        }

        public static int ReadMemoryLoad()
        {
            if (!OnWindows) return -1;
            try
            {
                var m = new MemoryStatusEx();
                return GlobalMemoryStatusEx(m) && m.MemoryLoad <= 100 ? (int)m.MemoryLoad : -1;
            }
            catch (Exception) { return -1; }
        }

        public static long ReadUptimeSeconds()
        {
            if (!OnWindows) return -1;
            try { return (long)(GetTickCount64() / 1000); }
            catch (Exception) { return -1; }
        }

        /// <summary>Mede agora. `previous` é a leitura do processador da vez anterior (o % é a média desde ela).</summary>
        public static MachineMetrics Collect(ref CpuSample? previous)
        {
            var m = new MachineMetrics { Mem = ReadMemoryLoad(), UptimeS = ReadUptimeSeconds() };
            var now = ReadCpu();
            if (now.HasValue && previous.HasValue) m.Cpu = CpuPercent(previous.Value, now.Value);
            if (now.HasValue) previous = now;
            return m;
        }
    }
}
