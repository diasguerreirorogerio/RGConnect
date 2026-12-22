using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;

namespace RGConnectTray
{
    public class JoinResult
    {
        public string Network;
        public string NetworkName;
        public string Hostname;
        public string Fqdn;
        public string LoginServer;
        public string AuthKey;
        public int SiteId;
        public bool Pending;
        public long RequestId;
        public string Token;
    }

    public class PanelInfo
    {
        public string LoginServer = "";
        public string PublicUrl = "";
    }

    public class PanelException : Exception
    {
        public PanelException(string message) : base(message) { }
    }

    /// <summary>Chamadas à API pública do painel RGConnect.</summary>
    public static class PanelApi
    {
        static PanelApi()
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
        }

        static Dictionary<string, object> Call(string method, string url, object body)
        {
            return Call(method, url, body, null);
        }

        static Dictionary<string, object> Call(string method, string url, object body, Dictionary<string, string> headers)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            if (headers != null) foreach (var h in headers) req.Headers[h.Key] = h.Value;
            req.Method = method;
            req.Timeout = 20000;
            req.UserAgent = "RGConnect-Windows/1.0";
            req.Accept = "application/json";
            if (body != null)
            {
                var bytes = Encoding.UTF8.GetBytes(Json.Serialize(body));
                req.ContentType = "application/json; charset=utf-8";
                req.ContentLength = bytes.Length;
                using (var s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
            }
            try
            {
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    return Json.Parse(sr.ReadToEnd());
            }
            catch (WebException e)
            {
                var r = e.Response as HttpWebResponse;
                if (r != null)
                {
                    using (var sr = new StreamReader(r.GetResponseStream(), Encoding.UTF8))
                    {
                        var text = sr.ReadToEnd();
                        try
                        {
                            var d = Json.Parse(text);
                            var msg = Json.Str(d, "error");
                            if (msg.Length > 0) throw new PanelException(msg);
                        }
                        catch (PanelException) { throw; }
                        catch { }
                        throw new PanelException("O servidor respondeu com erro " + (int)r.StatusCode + ".");
                    }
                }
                throw new PanelException("Não foi possível falar com o servidor: " + e.Message);
            }
        }

        /// <summary>
        /// Informa ao painel a versão deste app e o IP desta máquina na VPN (aparece na lista de máquinas, para saber
        /// quem está desatualizado). É autodeclarado e só informativo; quem chama ignora os erros.
        /// </summary>
        public static void ReportVersion(string panelUrl, string ip, string version)
        {
            ReportVersion(panelUrl, ip, version, null);
        }

        /// <summary>
        /// Com `health` (códigos curtos da verificação, como "dns" ou "servidor_antigo"), o painel mostra selos na lista de máquinas.
        /// Lista vazia = "tudo certo"; null = não informa (o painel mantém o que tinha).
        /// </summary>
        public static void ReportVersion(string panelUrl, string ip, string version, IList<string> health)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["version"] = version;
            if (health != null) body["health"] = new List<string>(health);
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/report", body);
        }

        /// <summary>
        /// Envia ao painel as conexões desta máquina com outras (registro de sessões). Autodeclarado: o painel confere se os
        /// IPs são de máquinas conhecidas e só mostra.
        /// </summary>
        public static void ReportSessions(string panelUrl, string ip, IList<ConnSession> sessions)
        {
            var list = new List<object>();
            foreach (var s in sessions)
            {
                var item = new Dictionary<string, object>();
                item["peer"] = s.PeerIp;
                item["start"] = ConnTracker.Iso(s.Start);
                item["end"] = ConnTracker.Iso(s.End);
                list.Add(item);
            }
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["sessions"] = list;
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/sessions", body);
        }

        /// <summary>Envia o inventário desta máquina (sistema, discos, placas de rede, programas). Autodeclarado: só exibição.</summary>
        public static void ReportInventory(string panelUrl, string ip, MachineInventory inv)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["inventory"] = inv.ToPayload();
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/inventory", body);
        }

        /// <summary>Envia o uso do processador, da memória e o tempo ligado (a cada 5 minutos). Autodeclarado: só exibição.</summary>
        public static void ReportMetrics(string panelUrl, string ip, MachineMetrics m)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["metrics"] = m.ToPayload();
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/metrics", body);
        }

        /// <summary>Um pedido de Wake-on-LAN: os MACs de uma máquina desta rede que alguém da equipe quer ligar.</summary>
        public class WakeOrder { public long Id; public List<string> Macs = new List<string>(); }

        /// <summary>Resposta da consulta de cada minuto: máquinas para ligar e até quando o suporte pode usar a internet desta.</summary>
        public class AppOrders { public List<WakeOrder> Wake = new List<WakeOrder>(); public DateTime? ExitUntil; public List<SupportMessage> Messages = new List<SupportMessage>(); public List<LanCheckItem> Checks = new List<LanCheckItem>(); public bool SpeedTest; public RebootOrder Reboot; public ScreenshotOrder Screenshot; public ConsentOrder Consent; public QuickOrder Action; public int Chat; public int Peripherals; public ScriptOrder Script; public InstallOrder Install; public PgBackupConfig PgBackup; }

        /// <summary>Pergunta ao painel se há alguma máquina desta rede para ligar e se a saída para a internet está liberada.</summary>
        public static AppOrders PollWake(string panelUrl, string ip)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            return ParseOrders(Call("POST", panelUrl.TrimEnd('/') + "/api/app/wake", body));
        }

        /// <summary>Lê a resposta da consulta de cada minuto (separado para os testes).</summary>
        public static AppOrders ParseOrders(Dictionary<string, object> d)
        {
            return new AppOrders { Wake = ParseWake(d), ExitUntil = ExitNode.ParseUntil(d), Messages = HelpDesk.ParseMessages(d), Checks = LanCheck.Parse(d), SpeedTest = Json.Bool(d, "speedTest"), Reboot = RGConnectTray.Reboot.Parse(d), Screenshot = RGConnectTray.Screenshot.Parse(d), Consent = RGConnectTray.Consent.Parse(d), Action = QuickActions.Parse(d), Chat = RGConnectTray.Chat.Pending(d), Peripherals = RGConnectTray.Peripherals.Mode(d), Script = ScriptRunner.Parse(d), Install = Installer.Parse(d), PgBackup = RGConnectTray.PgBackup.Parse(d) };
        }

        /// <summary>
        /// Pede ajuda ao suporte: o painel avisa no Telegram e no WhatsApp com o nome desta máquina.
        /// Erro do painel (por exemplo, pedido repetido em menos de 5 minutos) vem como PanelException com a explicação.
        /// </summary>
        /// <summary>Resultado de um script aprovado (app 1.22): situação, código de saída, saída (até 64 KB) e o usuário do Windows.</summary>
        public static void ReportScript(string panelUrl, string ip, long id, ScriptResult r, string user)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["id"] = id;
            body["status"] = r.Status;
            if (r.ExitCode.HasValue) body["exitCode"] = r.ExitCode.Value;
            body["output"] = ScriptRunner.Cut(r.Output);
            body["user"] = user ?? "";
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/script", body);
        }

        /// <summary>Resultado do backup do banco (app 1.24): situação, tamanho, nome no VPS, detalhe e duração. Sem senha nenhuma.</summary>
        public static void ReportPgBackup(string panelUrl, string ip, PgBackupResult r)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["status"] = r.Status;
            body["bytes"] = r.Bytes;
            body["file"] = r.File ?? "";
            body["detail"] = r.Detail ?? "";
            body["durationSec"] = r.DurationSec;
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/pgbackup", body);
        }

        /// <summary>Resultado de uma instalação (app 1.23): situação, código de saída, detalhe e o usuário do Windows.</summary>
        public static void ReportInstall(string panelUrl, string ip, long id, InstallResult r, string user)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["id"] = id;
            body["status"] = r.Status;
            if (r.ExitCode.HasValue) body["exitCode"] = r.ExitCode.Value;
            body["detail"] = r.Detail ?? "";
            body["user"] = user ?? "";
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/install", body);
        }

        /// <summary>Periféricos ligados agora (impressoras, portas COM, USB), app 1.21. Quem chama ignora os erros.</summary>
        public static void ReportPeripherals(string panelUrl, string ip, IList<Peripheral> devices)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["devices"] = devices.Take(Peripherals.MaxDevices).Select(x => (object)x.ToPayload()).ToList();
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/peripherals", body);
        }

        /// <summary>Erros do Windows lidos do log de eventos desde a última vez (app 1.20). Quem chama ignora os erros.</summary>
        public static void ReportEvents(string panelUrl, string ip, IList<WinEvent> events)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["events"] = events.Take(WinEvents.MaxPerReport).Select(e => (object)e.ToPayload()).ToList();
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/events", body);
        }

        /// <summary>Manda uma linha do chat com o suporte (com o usuário do Windows de quem escreveu).</summary>
        public static void ChatSend(string panelUrl, string ip, string text, string user)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["text"] = HelpDesk.Clean(text, Chat.MaxChars);
            body["user"] = user ?? "";
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/chat", body);
        }

        /// <summary>Conversa desta máquina depois do id `after` (0 = as últimas 50).</summary>
        public static List<ChatLine> ChatPoll(string panelUrl, string ip, long after)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["after"] = after;
            return Chat.Parse(Call("POST", panelUrl.TrimEnd('/') + "/api/app/chat/poll", body));
        }

        public static void RequestHelp(string panelUrl, string ip, string text)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["text"] = HelpDesk.Clean(text, HelpDesk.MaxChars);
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/help", body);
        }

        /// <summary>Resposta do print: a imagem (JPEG) se a loja aceitou, ou o motivo ("recusou", "sem_resposta"). Vai junto o usuário do Windows.</summary>
        public static void ReportScreenshot(string panelUrl, string ip, long id, byte[] jpeg, string reason, string user)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip; body["id"] = id; body["user"] = user ?? "";
            if (jpeg != null) { body["ok"] = true; body["image"] = Convert.ToBase64String(jpeg); }
            else { body["ok"] = false; body["reason"] = reason; }
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/screenshot", body);
        }

        /// <summary>Resultado da ação rápida: "feito", "falhou" ou "sem_preparo", com um detalhe curto.</summary>
        public static void ReportAction(string panelUrl, string ip, long id, QuickResult r)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip; body["id"] = id; body["status"] = r.Status; body["detail"] = r.Detail ?? "";
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/action", body);
        }

        /// <summary>Resposta da loja ao pedido de acesso: permitiu (ok) ou o motivo ("negou", "sem_resposta"), com o usuário do Windows.</summary>
        public static void ReportConsent(string panelUrl, string ip, long id, bool ok, string reason, string user)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip; body["id"] = id; body["ok"] = ok; body["user"] = user ?? "";
            if (!ok) body["reason"] = reason;
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/consent", body);
        }

        /// <summary>Conta ao painel o que aconteceu com o reinício: "adiado" ou "reiniciando".</summary>
        public static void ReportReboot(string panelUrl, string ip, long id, string ev)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip; body["id"] = id; body["event"] = ev;
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/reboot", body);
        }

        /// <summary>Manda ao painel o resultado do teste de velocidade da internet (Mbps; -1 = não mediu).</summary>
        public static void ReportSpeed(string panelUrl, string ip, SpeedResult r)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            if (r.DownMbps >= 0) body["down"] = r.DownMbps;
            if (r.UpMbps >= 0) body["up"] = r.UpMbps;
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/speed", body);
        }

        /// <summary>Manda ao painel o resultado dos testes dos aparelhos da rede local (informado pelo app).</summary>
        public static void ReportChecks(string panelUrl, string ip, List<LanCheckResult> results)
        {
            var body = new Dictionary<string, object>();
            body["ip"] = ip;
            body["results"] = LanCheck.ToJson(results);
            Call("POST", panelUrl.TrimEnd('/') + "/api/app/checks", body);
        }

        public static List<WakeOrder> ParseWake(Dictionary<string, object> d)
        {
            var list = new List<WakeOrder>();
            object v;
            if (d == null || !d.TryGetValue("wake", out v) || !(v is System.Collections.IEnumerable) || v is string) return list;
            foreach (var x in (System.Collections.IEnumerable)v)
            {
                var o = x as Dictionary<string, object>;
                if (o == null) continue;
                var w = new WakeOrder { Id = Json.Long(o, "id") };
                foreach (var m in Json.StrList(o, "macs")) if (Inventory.NormalizeMac(m).Length > 0) w.Macs.Add(Inventory.NormalizeMac(m));
                if (w.Id > 0 && w.Macs.Count > 0) list.Add(w);
            }
            return list;
        }

        public static string GetLoginServer(string panelUrl)
        {
            return GetInfo(panelUrl).LoginServer;
        }

        /// <summary>O que o painel anuncia: o servidor de controle e o próprio endereço público.</summary>
        public static PanelInfo GetInfo(string panelUrl)
        {
            var d = Call("GET", panelUrl.TrimEnd('/') + "/api/public/info", null);
            return new PanelInfo { LoginServer = Json.Str(d, "loginServer").TrimEnd('/'), PublicUrl = Json.Str(d, "publicUrl").TrimEnd('/') };
        }

        public static string InviteNetwork(string panelUrl, string code)
        {
            var d = Call("GET", panelUrl + "/api/public/invite/" + Uri.EscapeDataString(code), null);
            return Json.Str(d, "network");
        }

        public static JoinResult Join(string panelUrl, string network, string password, string invite, string hostname)
        {
            var body = new Dictionary<string, object>();
            if (!string.IsNullOrEmpty(invite)) body["invite"] = invite;
            else
            {
                body["network"] = network;
                body["password"] = password;
            }
            body["hostname"] = hostname;
            return ToResult(Call("POST", panelUrl + "/api/join", body, null));
        }

        /// <summary>Consulta um pedido de entrada que aguarda aprovação.</summary>
        public static JoinResult JoinStatus(string panelUrl, long requestId, string token)
        {
            var headers = new Dictionary<string, string> { { "X-Join-Token", token } };
            var r = ToResult(Call("GET", panelUrl + "/api/join/requests/" + requestId, null, headers));
            if (r.Pending) { r.RequestId = requestId; r.Token = token; }
            return r;
        }

        static JoinResult ToResult(Dictionary<string, object> d)
        {
            int site;
            long req;
            int.TryParse(Json.Str(d, "siteId"), out site);
            long.TryParse(Json.Str(d, "requestId"), out req);
            return new JoinResult
            {
                Pending = Json.Bool(d, "pending"),
                RequestId = req,
                Token = Json.Str(d, "token"),
                SiteId = site,
                Network = Json.Str(d, "network"),
                NetworkName = Json.Str(d, "networkName"),
                Hostname = Json.Str(d, "hostname"),
                Fqdn = Json.Str(d, "fqdn"),
                LoginServer = Json.Str(d, "loginServer"),
                AuthKey = Json.Str(d, "authKey"),
            };
        }
    }
}
