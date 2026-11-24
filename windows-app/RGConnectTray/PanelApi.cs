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
            var req = (HttpWebRequest)WebRequest.Create(url);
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

        public static string GetLoginServer(string panelUrl)
        {
            var d = Call("GET", panelUrl + "/api/public/info", null);
            return Json.Str(d, "loginServer").TrimEnd('/');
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
            var d = Call("POST", panelUrl + "/api/join", body);
            return new JoinResult
            {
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
