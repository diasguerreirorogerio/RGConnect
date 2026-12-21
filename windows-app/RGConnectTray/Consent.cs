using System;
using System.Collections.Generic;

namespace RGConnectTray
{
    /// <summary>Pedido de acesso da equipe que veio do painel (app 1.17+): a loja precisa clicar em Permitir.</summary>
    public class ConsentOrder
    {
        public long Id;
        public string By = "";
        public string What = "";
        public string Reason = "";
        public int Seconds = 120;
    }

    /// <summary>
    /// Autorização da loja antes do acesso: a parte sem janelas. Só aparece em redes com a opção ligada no painel.
    /// Sem resposta em 2 minutos, o painel não libera o acesso. A resposta vai com o usuário do Windows que estava na máquina.
    /// </summary>
    public static class Consent
    {
        public const int MaxText = 200;

        public static ConsentOrder Parse(Dictionary<string, object> d)
        {
            var o = Json.Obj(d, "consent");
            if (o == null) return null;
            var r = new ConsentOrder
            {
                Id = Json.Long(o, "id"),
                By = Clean(Json.Str(o, "by"), 80),
                What = Clean(Json.Str(o, "what"), 80),
                Reason = Clean(Json.Str(o, "reason"), MaxText),
            };
            var s = Json.Long(o, "seconds");
            if (s >= 10 && s <= 600) r.Seconds = (int)s;
            return r.Id > 0 ? r : null;
        }

        /// <summary>Tira quebras e caracteres de controle (o texto vem do painel e vai para uma janela).</summary>
        public static string Clean(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var chars = new System.Text.StringBuilder();
            foreach (var c in s) chars.Append(char.IsControl(c) ? ' ' : c);
            var t = System.Text.RegularExpressions.Regex.Replace(chars.ToString(), @"\s+", " ").Trim();
            return t.Length > max ? t.Substring(0, max) : t;
        }

        public static string Question(ConsentOrder o)
        {
            var quem = string.IsNullOrEmpty(o.By) ? "O suporte" : "O suporte (" + o.By + ")";
            var como = string.IsNullOrEmpty(o.What) ? "remotamente" : o.What;
            return quem + " quer acessar este computador " + como + ". Permitir?";
        }

        public static string ReasonLine(ConsentOrder o)
        {
            return string.IsNullOrEmpty(o.Reason) ? "" : "Motivo informado: " + o.Reason;
        }
    }
}
