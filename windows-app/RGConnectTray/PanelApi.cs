using System;
using System.Collections.Generic;
using System.IO;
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
