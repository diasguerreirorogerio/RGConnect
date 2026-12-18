using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace RGConnectTray
{
    /// <summary>
    /// Navegar pela internet de uma loja (exit node).
    ///  - Na loja: o painel diz até quando o suporte pode usar a internet desta máquina; enquanto estiver liberado, o app anuncia
    ///    a saída ("tailscale set --advertise-exit-node") e mostra isso na bandeja. Quem decide é o painel, que aprova a saída no
    ///    servidor; anunciar sem a aprovação não dá nada a ninguém.
    ///  - No suporte: o menu lista as máquinas que oferecem saída (só aparecem para quem pode usar) e escolhe uma. Quando a
    ///    liberação acaba, o app volta a usar a internet do próprio computador.
    /// </summary>
    public static class ExitNode
    {
        public enum StoreAction { None, Advertise, Stop }

        /// <summary>Lê o "exitUntil" da resposta do painel (ISO em UTC). Nulo = não liberado.</summary>
        public static DateTime? ParseUntil(Dictionary<string, object> d)
        {
            var s = d == null ? "" : Json.Str(d, "exitUntil");
            DateTime t;
            if (s.Length == 0 || !DateTime.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) return null;
            return t;
        }

        /// <summary>O que a máquina da loja precisa fazer agora.</summary>
        public static StoreAction Decide(DateTime? untilUtc, DateTime nowUtc, bool advertising)
        {
            bool allowed = untilUtc.HasValue && untilUtc.Value > nowUtc;
            if (allowed && !advertising) return StoreAction.Advertise;
            if (!allowed && advertising) return StoreAction.Stop;
            return StoreAction.None;
        }

        /// <summary>Texto da bandeja na loja, com a hora local do fim.</summary>
        public static string StoreLabel(DateTime untilUtc)
        {
            return "O suporte pode usar a internet desta máquina até " + untilUtc.ToLocalTime().ToString("HH:mm", CultureInfo.InvariantCulture);
        }

        /// <summary>Máquinas que oferecem saída para a internet agora (ligadas), para o menu do suporte.</summary>
        public static List<Peer> Options(Status st)
        {
            if (st == null || !st.Connected) return new List<Peer>();
            return st.Peers.Where(p => p.ExitNodeOption && p.Online && p.IPv4.Length > 0).ToList();
        }

        /// <summary>A máquina usada como saída agora (ou null).</summary>
        public static Peer Current(Status st)
        {
            if (st == null) return null;
            return st.Peers.FirstOrDefault(p => p.ExitNode || (st.ExitNodeId.Length > 0 && p.Id == st.ExitNodeId));
        }

        /// <summary>
        /// Está usando uma saída que não é mais oferecida (a liberação acabou ou foi desligada)? Então a internet deste computador
        /// parou: o app precisa voltar a usar a própria internet. Devolve o nome da máquina ou null.
        /// </summary>
        public static string StaleSelection(Status st)
        {
            if (st == null || !st.Connected) return null;
            var cur = Current(st);
            if (cur != null) return cur.ExitNodeOption ? null : (cur.Name.Length > 0 ? cur.Name : cur.IPv4);
            return st.ExitNodeId.Length > 0 ? (st.ExitNodeIPv4.Length > 0 ? st.ExitNodeIPv4 : "a loja") : null;
        }
    }
}
