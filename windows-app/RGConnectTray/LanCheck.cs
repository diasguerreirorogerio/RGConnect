using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Threading.Tasks;

namespace RGConnectTray
{
    /// <summary>Aparelho da rede local que o painel pediu para esta máquina testar.</summary>
    public class LanCheckItem
    {
        public long Id;
        public string Ip;
        public int Port;
    }

    /// <summary>Resultado de um teste: respondeu, não respondeu, ou o endereço não está numa rede local desta máquina.</summary>
    public class LanCheckResult
    {
        public long Id;
        public bool Ok;
        public bool Outside;
    }

    /// <summary>
    /// Vigiar aparelhos da rede local (impressora fiscal, servidor do ERP, câmeras): só tenta abrir a conexão na porta, sem
    /// mandar nada, e só para endereços que estão numa rede local desta máquina (nunca pela VPN). O painel trata o resultado
    /// como informado pelo app: serve para mostrar e avisar, nunca para decidir acesso.
    /// </summary>
    public static class LanCheck
    {
        public const int MaxItems = 20;
        public const int TimeoutMs = 3000;

        /// <summary>Lista que veio do painel ("checks"): só endereços de rede local e portas válidas, no máximo 20.</summary>
        public static List<LanCheckItem> Parse(Dictionary<string, object> d)
        {
            var list = new List<LanCheckItem>();
            object v;
            if (d == null || !d.TryGetValue("checks", out v) || !(v is System.Collections.IEnumerable) || v is string) return list;
            foreach (var x in (System.Collections.IEnumerable)v)
            {
                var o = x as Dictionary<string, object>;
                if (o == null) continue;
                var item = new LanCheckItem { Id = Json.Long(o, "id"), Ip = Json.Str(o, "ip"), Port = (int)Json.Long(o, "port") };
                uint n;
                if (item.Id <= 0 || item.Port < 1 || item.Port > 65535 || !TryParse(item.Ip, out n) || !LocalLan.IsPrivate(n)) continue;
                if (list.Any(i => i.Id == item.Id)) continue;
                list.Add(item);
                if (list.Count >= MaxItems) break;
            }
            return list;
        }

        /// <summary>O endereço está dentro de alguma das redes locais (ex.: 192.168.0.0/24)?</summary>
        public static bool InLocalLan(string ip, IEnumerable<string> cidrs)
        {
            uint a;
            if (!TryParse(ip, out a)) return false;
            foreach (var c in cidrs ?? Enumerable.Empty<string>())
            {
                var parts = (c ?? "").Split('/');
                uint net; int bits;
                if (parts.Length != 2 || !TryParse(parts[0], out net) ||
                    !int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out bits) || bits < 1 || bits > 32) continue;
                uint mask = bits == 32 ? 0xffffffffu : ~(0xffffffffu >> bits);
                if ((a & mask) == (net & mask)) return true;
            }
            return false;
        }

        /// <summary>Tenta abrir a conexão TCP e fecha em seguida. Nenhum dado é enviado.</summary>
        public static bool Probe(string ip, int port, int timeoutMs)
        {
            try
            {
                using (var c = new TcpClient(AddressFamily.InterNetwork))
                {
                    var ar = c.BeginConnect(IPAddress.Parse(ip), port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(timeoutMs)) return false;
                    c.EndConnect(ar);
                    return c.Connected;
                }
            }
            catch (Exception) { return false; }
        }

        /// <summary>Testa todos ao mesmo tempo. Endereço fora das redes locais desta máquina não é testado.</summary>
        public static List<LanCheckResult> Run(List<LanCheckItem> items, IEnumerable<string> localCidrs, Func<string, int, bool> probe)
        {
            var cidrs = (localCidrs ?? Enumerable.Empty<string>()).ToList();
            var tasks = (items ?? new List<LanCheckItem>()).Take(MaxItems).Select(i => Task.Run(() =>
            {
                if (!InLocalLan(i.Ip, cidrs)) return new LanCheckResult { Id = i.Id, Outside = true };
                bool ok;
                try { ok = probe(i.Ip, i.Port); } catch (Exception) { ok = false; }
                return new LanCheckResult { Id = i.Id, Ok = ok };
            })).ToArray();
            Task.WaitAll(tasks);
            return tasks.Select(t => t.Result).ToList();
        }

        /// <summary>Corpo para o painel: [{ id, ok }] ou [{ id, outside: true }].</summary>
        public static List<object> ToJson(List<LanCheckResult> results)
        {
            var list = new List<object>();
            foreach (var r in results)
            {
                var o = new Dictionary<string, object>();
                o["id"] = r.Id;
                if (r.Outside) o["outside"] = true; else o["ok"] = r.Ok;
                list.Add(o);
            }
            return list;
        }

        static bool TryParse(string s, out uint n)
        {
            n = 0;
            var p = (s ?? "").Split('.');
            if (p.Length != 4) return false;
            foreach (var x in p)
            {
                int b;
                if (x.Length == 0 || x.Length > 3 || (x.Length > 1 && x[0] == '0') ||
                    !int.TryParse(x, NumberStyles.None, CultureInfo.InvariantCulture, out b) || b > 255) return false;
                n = (n << 8) | (uint)b;
            }
            return true;
        }
    }
}
