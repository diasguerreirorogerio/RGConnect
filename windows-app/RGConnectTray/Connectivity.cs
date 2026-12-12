using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;

namespace RGConnectTray
{
    /// <summary>Uma conexão com outra máquina percebida por este app (início e fim em UTC).</summary>
    public class ConnSession
    {
        public string PeerIp;
        public string PeerName;
        public DateTime Start;
        public DateTime End;
        public double Seconds { get { return (End - Start).TotalSeconds; } }
    }

    /// <summary>
    /// Registro de sessões do lado do app: o Tailscale marca uma máquina como "Active" enquanto há tráfego com ela.
    /// Cada período ativo vira uma sessão; pausas curtas (menos de 2 minutos) são juntadas na mesma sessão.
    /// É autodeclarado: o painel só mostra, nunca decide acesso com isso.
    /// </summary>
    public class ConnTracker
    {
        public static readonly TimeSpan MergeGap = TimeSpan.FromMinutes(2);
        public static readonly TimeSpan MinDuration = TimeSpan.FromSeconds(30);
        const int MaxPending = 200;

        readonly Dictionary<string, ConnSession> open = new Dictionary<string, ConnSession>();
        readonly Dictionary<string, ConnSession> closing = new Dictionary<string, ConnSession>();   // encerradas há pouco (podem continuar)
        readonly List<ConnSession> finished = new List<ConnSession>();

        public int OpenCount { get { return open.Count; } }

        /// <summary>Atualiza com a lista atual de máquinas (chame a cada leitura do status).</summary>
        public void Update(IEnumerable<Peer> peers, DateTime nowUtc)
        {
            var activeNow = new HashSet<string>();
            foreach (var p in peers ?? Enumerable.Empty<Peer>())
            {
                if (p == null || string.IsNullOrEmpty(p.IPv4) || !p.Active) continue;
                activeNow.Add(p.IPv4);
                if (open.ContainsKey(p.IPv4)) { open[p.IPv4].End = nowUtc; continue; }
                ConnSession s;
                if (closing.TryGetValue(p.IPv4, out s)) closing.Remove(p.IPv4);   // voltou antes de 2 minutos: mesma sessão
                else s = new ConnSession { PeerIp = p.IPv4, PeerName = p.Name ?? "", Start = nowUtc };
                s.End = nowUtc;
                open[p.IPv4] = s;
            }
            foreach (var ip in open.Keys.Where(k => !activeNow.Contains(k)).ToList())
            {
                var s = open[ip];
                open.Remove(ip);
                s.End = nowUtc;
                closing[ip] = s;
            }
            foreach (var ip in closing.Keys.Where(k => nowUtc - closing[k].End >= MergeGap).ToList())
            {
                Finish(closing[ip]);
                closing.Remove(ip);
            }
        }

        /// <summary>Encerra tudo (VPN desligada ou app fechando).</summary>
        public void CloseAll(DateTime nowUtc)
        {
            foreach (var s in open.Values) { s.End = nowUtc; Finish(s); }
            foreach (var s in closing.Values) Finish(s);
            open.Clear();
            closing.Clear();
        }

        void Finish(ConnSession s)
        {
            if (s.End - s.Start < MinDuration) return;
            finished.Add(s);
            if (finished.Count > MaxPending) finished.RemoveRange(0, finished.Count - MaxPending);
        }

        /// <summary>Sessões encerradas ainda não enviadas ao painel (esvazia a fila).</summary>
        public List<ConnSession> TakeFinished()
        {
            var list = new List<ConnSession>(finished);
            finished.Clear();
            return list;
        }

        /// <summary>Devolve à fila o que não conseguiu ser enviado (painel fora do ar).</summary>
        public void Requeue(IEnumerable<ConnSession> sessions)
        {
            finished.InsertRange(0, sessions);
            if (finished.Count > MaxPending) finished.RemoveRange(0, finished.Count - MaxPending);
        }

        public static string Iso(DateTime utc)
        {
            return utc.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);
        }
    }

    /// <summary>
    /// Reconexão automática. Depois de queda de internet o Tailscale volta sozinho; o que deixa a máquina fora é o cliente
    /// ficar "Desligado" sem a pessoa ter pedido (por exemplo, alguém rodou "tailscale down") ou o serviço do Windows parado.
    /// Esta classe só decide quando tentar, com espera crescente entre tentativas.
    /// </summary>
    public class ReconnectPolicy
    {
        public static readonly TimeSpan[] Backoff =
        {
            TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(60), TimeSpan.FromMinutes(2), TimeSpan.FromMinutes(5),
        };

        public int Failures { get; private set; }
        public DateTime NextAttemptUtc { get; private set; }
        bool serviceWarned;

        /// <summary>Vale tentar religar agora? Só quando a máquina está numa rede, desligada e a pessoa não pediu para desligar.</summary>
        public bool ShouldTry(Status st, bool enabled, bool userOff, DateTime nowUtc)
        {
            if (!enabled || userOff || st == null || !st.Installed || !st.ServiceOk) return false;
            if (st.BackendState != "Stopped") { if (st.Connected) Reset(); return false; }
            return nowUtc >= NextAttemptUtc;
        }

        /// <summary>Registra o resultado de uma tentativa. Retorna true na primeira falha (hora de avisar a pessoa).</summary>
        public bool OnResult(bool ok, DateTime nowUtc)
        {
            if (ok) { Reset(); return false; }
            Failures++;
            NextAttemptUtc = nowUtc + Backoff[Math.Min(Failures - 1, Backoff.Length - 1)];
            return Failures == 1;
        }

        public void Reset() { Failures = 0; NextAttemptUtc = DateTime.MinValue; }

        /// <summary>Serviço do Tailscale parado: avisa uma vez por episódio (volta a avisar depois que o serviço responder de novo).</summary>
        public bool ShouldWarnService(Status st, bool enabled)
        {
            if (st == null || !st.Installed) return false;
            if (st.ServiceOk) { serviceWarned = false; return false; }
            if (!enabled || serviceWarned) return false;
            serviceWarned = true;
            return true;
        }

        /// <summary>
        /// Comandos (como administrador) que deixam o serviço do Tailscale iniciando com o Windows e reiniciando sozinho se cair.
        /// </summary>
        public const string ServiceFixScript =
            "sc config Tailscale start= auto & " +
            "sc failure Tailscale reset= 86400 actions= restart/5000/restart/10000/restart/60000 & " +
            "sc start Tailscale";
    }

    /// <summary>Latência medida com "tailscale ping".</summary>
    public class PingResult
    {
        public bool Ok;
        public int Ms = -1;
        public bool Direct;
        public string Relay = "";
    }

    public static class Latency
    {
        static readonly Regex Pong = new Regex(@"pong from .* via (?<via>\S+(?:\(\w+\))?) in (?<ms>\d+(?:\.\d+)?)\s*ms", RegexOptions.IgnoreCase);
        static readonly Regex Derp = new Regex(@"^DERP\((?<r>\w+)\)$", RegexOptions.IgnoreCase);

        /// <summary>Interpreta a saída de "tailscale ping -c 1". Ex.: "pong from caixa02 (100.64.0.5) via DERP(sao) in 45ms".</summary>
        public static PingResult Parse(string output)
        {
            var r = new PingResult();
            var m = Pong.Match(output ?? "");
            if (!m.Success) return r;
            double ms;
            if (!double.TryParse(m.Groups["ms"].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out ms)) return r;
            r.Ok = true;
            r.Ms = (int)Math.Round(ms);
            var via = m.Groups["via"].Value;
            var d = Derp.Match(via);
            if (d.Success) r.Relay = d.Groups["r"].Value;
            else r.Direct = true;
            return r;
        }

        /// <summary>Texto da coluna "Status" de uma máquina online, com a latência quando já medida.</summary>
        public static string StatusText(Peer p)
        {
            if (p == null || !p.Online) return "";
            if (p.LatencyMs == -2) return "online, sem ping";
            if (p.LatencyMs < 0) return "online";
            return "online, " + p.LatencyMs + " ms";
        }

        /// <summary>Texto curto da dica do ícone da bandeja (até 63 caracteres no Windows).</summary>
        public static string TrayTip(Status st, string title)
        {
            var text = "RGConnect: " + title;
            if (st != null && st.Connected && st.Peers.Count > 0)
            {
                int online = st.Peers.Count(p => p.Online);
                text += " · " + online + "/" + st.Peers.Count + " online";
            }
            return text.Length > 63 ? text.Substring(0, 63) : text;
        }
    }
}
