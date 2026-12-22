using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;

namespace RGConnectTray
{
    /// <summary>Um erro do Windows que vale contar ao suporte (programa que travou, desligamento inesperado, tela azul, disco).</summary>
    public class WinEvent
    {
        public DateTime AtUtc;
        public string Kind = "";      // travou, nao_responde, dotnet, desligou, tela_azul, disco
        public string App = "";       // programa (só para travou, nao_responde e dotnet)
        public string Detail = "";

        public Dictionary<string, object> ToPayload()
        {
            return new Dictionary<string, object> {
                { "at", AtUtc.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture) }, { "kind", Kind }, { "app", App }, { "detail", Detail } };
        }
    }

    /// <summary>
    /// Erros do Windows e do PDV pelo log de eventos (app 1.20). A cada 15 minutos o app lê os logs Aplicativo e Sistema (o usuário comum
    /// pode ler os dois, sem administrador) desde a última leitura e manda ao painel só os tipos abaixo, sem o texto completo do evento.
    /// Autodeclarado: o painel só mostra e avisa.
    /// </summary>
    public static class WinEvents
    {
        public const int MaxPerReport = 50;
        public const int MaxScan = 3000;        // entradas lidas do fim de cada log por vez (logs grandes)
        public const int IntervalMinutes = 15;
        public static readonly TimeSpan FirstLookBack = TimeSpan.FromHours(24);

        /// <summary>
        /// Classifica um evento do log. eventId é o número que o Visualizador de Eventos mostra. Devolve null para o que não interessa.
        /// strings: os parâmetros do evento (ReplacementStrings); message: o texto, usado só para achar o nome do programa no .NET.
        /// </summary>
        public static WinEvent Classify(string log, string source, long eventId, string[] strings, string message, DateTime atUtc)
        {
            var src = (source ?? "").Trim();
            var lg = (log ?? "").Trim();
            Func<int, string> s = i => strings != null && strings.Length > i ? (strings[i] ?? "").Trim() : "";
            WinEvent e = null;
            if (lg == "Application")
            {
                if (src == "Application Error" && eventId == 1000)
                    e = new WinEvent { Kind = "travou", App = AppName(s(0)), Detail = s(6).Length > 0 ? "módulo " + AppName(s(3)) + ", código " + s(6) : "" };
                else if (src == "Application Hang" && eventId == 1002)
                    e = new WinEvent { Kind = "nao_responde", App = AppName(s(0)) };
                else if (src == ".NET Runtime" && eventId == 1026)
                {
                    var m = Regex.Match(message ?? "", @"(?:Application|Aplicativo):\s*([^\r\n]+)");
                    var ex = Regex.Match(message ?? "", @"(?:Exception Info|Informações da Exceção):\s*([^\r\n]+)");
                    e = new WinEvent { Kind = "dotnet", App = AppName(m.Success ? m.Groups[1].Value : ""), Detail = ex.Success ? ex.Groups[1].Value.Trim() : "" };
                }
            }
            else if (lg == "System")
            {
                if ((src == "Microsoft-Windows-Kernel-Power" && eventId == 41) || (src == "EventLog" && eventId == 6008))
                    e = new WinEvent { Kind = "desligou", Detail = eventId == 41 ? "o Windows reiniciou sem desligar direito (queda de energia, travamento ou botão)" : "o desligamento anterior foi inesperado" };
                else if ((src == "Microsoft-Windows-WER-SystemErrorReporting" || src == "BugCheck") && eventId == 1001)
                    e = new WinEvent { Kind = "tela_azul", Detail = s(0).Length > 0 ? "código " + s(0) : "" };
                else if ((src == "disk" && (eventId == 7 || eventId == 51 || eventId == 153)) || (src == "Ntfs" && eventId == 55))
                    e = new WinEvent { Kind = "disco", Detail = (src == "Ntfs" ? "sistema de arquivos corrompido" : eventId == 7 ? "setor defeituoso" : eventId == 153 ? "operação de disco repetida" : "erro ao gravar no disco") + (s(0).Length > 0 && src == "disk" ? " em " + s(0) : "") };
            }
            if (e == null) return null;
            e.AtUtc = atUtc;
            e.App = Cut(e.App, 80);
            e.Detail = Cut(e.Detail, 200);
            return e;
        }

        /// <summary>Só o nome do programa (sem pasta), em minúsculas não; corta o que não for nome de arquivo.</summary>
        public static string AppName(string raw)
        {
            var t = (raw ?? "").Trim();
            var slash = Math.Max(t.LastIndexOf('\\'), t.LastIndexOf('/'));
            if (slash >= 0) t = t.Substring(slash + 1);
            return Cut(new string(t.Where(ch => !char.IsControl(ch)).ToArray()), 80);
        }

        static string Cut(string s, int max)
        {
            var t = (s ?? "").Replace('\r', ' ').Replace('\n', ' ').Trim();
            return t.Length > max ? t.Substring(0, max) : t;
        }

        /// <summary>Tira repetidos (mesmo tipo, programa e minuto) e fica com os mais novos, até o limite do envio.</summary>
        public static List<WinEvent> Dedupe(IEnumerable<WinEvent> events)
        {
            var seen = new HashSet<string>();
            var list = new List<WinEvent>();
            foreach (var e in events.OrderByDescending(x => x.AtUtc))
            {
                var k = e.Kind + "|" + e.App.ToLowerInvariant() + "|" + e.AtUtc.ToString("yyyyMMddHHmm", CultureInfo.InvariantCulture);
                if (seen.Add(k)) list.Add(e);
                if (list.Count >= MaxPerReport) break;
            }
            list.Reverse();
            return list;
        }

        /// <summary>Lê os eventos dos logs Aplicativo e Sistema mais novos que sinceUtc (só no Windows; no Linux volta vazio).</summary>
        public static List<WinEvent> Read(DateTime sinceUtc)
        {
            var found = new List<WinEvent>();
            foreach (var name in new[] { "Application", "System" })
            {
                try
                {
                    using (var log = new EventLog(name))
                    {
                        var entries = log.Entries;
                        int n = entries.Count;
                        for (int i = n - 1, k = 0; i >= 0 && k < MaxScan; i--, k++)
                        {
                            EventLogEntry en;
                            try { en = entries[i]; } catch (Exception) { continue; }
                            var at = en.TimeGenerated.ToUniversalTime();
                            if (at <= sinceUtc) break;
                            var id = en.InstanceId & 0xFFFF;
                            string message = null;
                            if (en.Source == ".NET Runtime") { try { message = en.Message; } catch (Exception) { } }
                            var ev = Classify(name, en.Source, id, en.ReplacementStrings, message, at);
                            if (ev != null) found.Add(ev);
                        }
                    }
                }
                catch (Exception) { }
            }
            return Dedupe(found);
        }
    }
}
