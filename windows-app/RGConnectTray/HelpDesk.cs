using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;

namespace RGConnectTray
{
    /// <summary>Mensagem que o suporte mandou pelo painel para aparecer na tela desta máquina.</summary>
    public class SupportMessage
    {
        public long Id;
        public string Text = "";
        public string By = "";
        public DateTime? AtUtc;
    }

    /// <summary>
    /// Pedir ajuda pelo app e mensagens do suporte na tela. Só a parte sem janelas, para ser testada no Linux.
    /// O pedido de ajuda é autodeclarado: o painel mostra como "informado pelo app" e nunca decide acesso por ele.
    /// </summary>
    public static class HelpDesk
    {
        /// <summary>Mesmo limite do painel.</summary>
        public const int MaxChars = 300;

        /// <summary>Tira caracteres de controle (menos a quebra de linha), junta espaços e corta no limite.</summary>
        public static string Clean(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder();
            foreach (var ch in s.Replace("\r\n", "\n").Replace('\r', '\n'))
            {
                if (ch == '\n' || ch == '\t' || ch == ' ') { sb.Append(ch == '\t' ? ' ' : ch); continue; }
                var cat = char.GetUnicodeCategory(ch);
                if (cat == UnicodeCategory.Control || cat == UnicodeCategory.Format) continue;
                sb.Append(ch);
            }
            var lines = sb.ToString().Split('\n').Select(l => string.Join(" ", l.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries)));
            var text = string.Join("\n", lines).Trim('\n', ' ');
            while (text.Contains("\n\n\n")) text = text.Replace("\n\n\n", "\n\n");
            var cps = new List<string>();
            var e = StringInfo.GetTextElementEnumerator(text);
            while (e.MoveNext()) cps.Add((string)e.Current);
            return cps.Count > max ? string.Concat(cps.Take(max)).TrimEnd() : text;
        }

        /// <summary>Confere o texto do pedido antes de mandar. Devolve o erro para mostrar, ou null.</summary>
        public static string Validate(string raw)
        {
            if (Clean(raw, int.MaxValue).Length == 0) return "Escreva em poucas palavras o que está acontecendo.";
            return null;
        }

        /// <summary>Lê as mensagens que vieram junto da consulta ao painel. Ignora o que não tiver id ou texto.</summary>
        public static List<SupportMessage> ParseMessages(Dictionary<string, object> d)
        {
            var list = new List<SupportMessage>();
            object v;
            if (d == null || !d.TryGetValue("messages", out v) || !(v is System.Collections.IEnumerable) || v is string) return list;
            foreach (var x in (System.Collections.IEnumerable)v)
            {
                var o = x as Dictionary<string, object>;
                if (o == null) continue;
                var m = new SupportMessage { Id = Json.Long(o, "id"), Text = Clean(Json.Str(o, "text"), MaxChars), By = Clean(Json.Str(o, "by"), 60).Replace('\n', ' ') };
                DateTime t;
                var at = Json.Str(o, "at");
                if (at.Length > 0 && DateTime.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) m.AtUtc = t;
                if (m.Id > 0 && m.Text.Length > 0) list.Add(m);
            }
            return list;
        }

        /// <summary>Linha de cima da janela da mensagem: quem mandou e a hora local.</summary>
        public static string Header(SupportMessage m)
        {
            var who = m.By.Length > 0 ? m.By : "suporte";
            return m.AtUtc.HasValue ? "Enviada por " + who + " às " + m.AtUtc.Value.ToLocalTime().ToString("HH:mm") : "Enviada por " + who;
        }
    }
}
