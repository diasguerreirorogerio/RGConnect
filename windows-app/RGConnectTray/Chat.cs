using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace RGConnectTray
{
    /// <summary>Uma linha da conversa com o suporte (escrita na loja ou pela equipe no painel).</summary>
    public class ChatLine
    {
        public long Id;
        public bool FromStore;
        public string Author = "";
        public string Text = "";
        public DateTime? AtUtc;
    }

    /// <summary>
    /// Chat com o suporte (app 1.19+): só a parte sem janelas, para ser testada no Linux. A janela pergunta ao painel a cada 5 segundos
    /// enquanto está aberta; fechada, a consulta de cada minuto diz se há resposta nova e a janela abre sozinha.
    /// O painel conhece esta máquina pelo IP da VPN que o app informa (autodeclarado).
    /// </summary>
    public static class Chat
    {
        /// <summary>Mesmo limite do painel.</summary>
        public const int MaxChars = 500;
        public const int PollSeconds = 5;

        public static string Validate(string raw)
        {
            if (HelpDesk.Clean(raw, int.MaxValue).Length == 0) return "Escreva a mensagem.";
            return null;
        }

        /// <summary>Lê a lista "messages" da resposta do painel. Ignora o que não tiver id ou texto.</summary>
        public static List<ChatLine> Parse(Dictionary<string, object> d)
        {
            var list = new List<ChatLine>();
            object v;
            if (d == null || !d.TryGetValue("messages", out v) || !(v is System.Collections.IEnumerable) || v is string) return list;
            foreach (var x in (System.Collections.IEnumerable)v)
            {
                var o = x as Dictionary<string, object>;
                if (o == null) continue;
                var l = new ChatLine
                {
                    Id = Json.Long(o, "id"),
                    FromStore = Json.Str(o, "from") == "loja",
                    Author = HelpDesk.Clean(Json.Str(o, "author"), 60).Replace('\n', ' '),
                    Text = HelpDesk.Clean(Json.Str(o, "text"), MaxChars),
                };
                DateTime t;
                var at = Json.Str(o, "at");
                if (at.Length > 0 && DateTime.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) l.AtUtc = t;
                if (l.Id > 0 && l.Text.Length > 0) list.Add(l);
            }
            return list;
        }

        /// <summary>Quantas respostas da equipe esta máquina ainda não viu (campo "chat" da consulta de cada minuto; painel antigo = 0).</summary>
        public static int Pending(Dictionary<string, object> d)
        {
            var n = Json.Long(d, "chat");
            return n > 0 && n < 10000 ? (int)n : 0;
        }

        /// <summary>Junta as linhas novas às que a janela já mostra, sem repetir, em ordem de id. Devolve o maior id.</summary>
        public static long Merge(List<ChatLine> shown, IEnumerable<ChatLine> fresh)
        {
            var ids = new HashSet<long>();
            foreach (var l in shown) ids.Add(l.Id);
            foreach (var l in fresh) if (ids.Add(l.Id)) shown.Add(l);
            shown.Sort((a, b) => a.Id.CompareTo(b.Id));
            if (shown.Count > 300) shown.RemoveRange(0, shown.Count - 300);
            return shown.Count > 0 ? shown[shown.Count - 1].Id : 0;
        }

        /// <summary>Texto da conversa para a caixa da janela: "Você 14:02" ou "rogerio (suporte) 14:03", e a mensagem embaixo.</summary>
        public static string Render(IList<ChatLine> lines)
        {
            if (lines.Count == 0) return "Escreva abaixo o que está acontecendo. O suporte responde aqui mesmo.";
            var sb = new StringBuilder();
            foreach (var l in lines)
            {
                var who = l.FromStore ? "Você" : (l.Author.Length > 0 ? l.Author : "suporte") + " (suporte)";
                var when = l.AtUtc.HasValue ? " " + l.AtUtc.Value.ToLocalTime().ToString("dd/MM HH:mm") : "";
                if (sb.Length > 0) sb.Append("\r\n\r\n");
                sb.Append(who).Append(when).Append("\r\n").Append(l.Text.Replace("\n", "\r\n"));
            }
            return sb.ToString();
        }
    }
}
