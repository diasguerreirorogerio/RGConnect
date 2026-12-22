using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace RGConnectTray
{
    /// <summary>
    /// Configuração do app. O painel acrescenta ao final do RGConnect.exe baixado um bloco
    /// "#RGCONNECT-CONFIG#{json}" com o endereço do painel e do servidor de controle,
    /// então o usuário não precisa digitar nada. Também é possível trocar o servidor pelo menu.
    /// </summary>
    public class AppConfig
    {
        public const string Marker = "#RGCONNECT-CONFIG#";
        public const string DefaultPanelUrl = "https://vpn.179.66.139.189.sslip.io";

        public string PanelUrl = DefaultPanelUrl;
        public string LoginServer = "";
        public bool NotifyPeers = true;
        /// <summary>Rede em que esta máquina entrou pelo app e o site ID dela (para compartilhar a rede local sem conflito).</summary>
        public string SiteNetwork = "";
        public int SiteId;
        /// <summary>Sub-redes anunciadas por esta máquina pelo app (o tailscale set substitui a lista inteira).</summary>
        public string SharedRoutes = "";
        /// <summary>Religar sozinho quando a VPN ficar desligada sem a pessoa ter pedido.</summary>
        public bool AutoReconnect = true;
        /// <summary>Instalar versões novas sem perguntar (só quando assinadas com a chave embutida no app).</summary>
        public bool AutoUpdate = true;
        /// <summary>Receber arquivos mandados pela equipe de suporte, direto pela VPN (liga a porta 41680 no firewall).</summary>
        public bool ReceiveFiles;
        /// <summary>A pessoa desligou pelo app (não religar sozinho até ela ligar de novo).</summary>
        public bool UserOff;
        /// <summary>Convite embutido pelo painel no download (não é salvo).</summary>
        public string EmbeddedInvite = "";

        static string Dir
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "RGConnect"); }
        }

        static string FilePath
        {
            get { return Path.Combine(Dir, "config.json"); }
        }

        public static AppConfig Load()
        {
            var cfg = new AppConfig();
            var js = new JavaScriptSerializer();

            // 1) configuração embutida no exe pelo painel
            try
            {
                var embedded = ReadEmbedded();
                if (embedded != null)
                {
                    var d = js.Deserialize<Dictionary<string, object>>(embedded);
                    object v;
                    if (d.TryGetValue("panelUrl", out v) && v is string) cfg.PanelUrl = (string)v;
                    if (d.TryGetValue("loginServer", out v) && v is string) cfg.LoginServer = (string)v;
                    if (d.TryGetValue("invite", out v) && v is string) cfg.EmbeddedInvite = ((string)v).Trim().ToUpperInvariant();
                }
            }
            catch { }

            // 2) configuração salva pelo usuário tem prioridade
            try
            {
                if (File.Exists(FilePath))
                {
                    var d = js.Deserialize<Dictionary<string, object>>(File.ReadAllText(FilePath, Encoding.UTF8));
                    object v;
                    if (d.TryGetValue("panelUrl", out v) && v is string && ((string)v).Length > 0) cfg.PanelUrl = (string)v;
                    if (d.TryGetValue("loginServer", out v) && v is string && ((string)v).Length > 0) cfg.LoginServer = (string)v;
                    if (d.TryGetValue("notifyPeers", out v) && v is bool) cfg.NotifyPeers = (bool)v;
                    if (d.TryGetValue("siteNetwork", out v) && v is string) cfg.SiteNetwork = (string)v;
                    if (d.TryGetValue("siteId", out v) && v is int) cfg.SiteId = (int)v;
                    if (d.TryGetValue("sharedRoutes", out v) && v is string) cfg.SharedRoutes = (string)v;
                    if (d.TryGetValue("autoReconnect", out v) && v is bool) cfg.AutoReconnect = (bool)v;
                    if (d.TryGetValue("autoUpdate", out v) && v is bool) cfg.AutoUpdate = (bool)v;
                    if (d.TryGetValue("userOff", out v) && v is bool) cfg.UserOff = (bool)v;
                    if (d.TryGetValue("receiveFiles", out v) && v is bool) cfg.ReceiveFiles = (bool)v;
                }
            }
            catch { }

            cfg.PanelUrl = cfg.PanelUrl.TrimEnd('/');
            cfg.LoginServer = (cfg.LoginServer ?? "").TrimEnd('/');
            return cfg;
        }

        public void Save()
        {
            try
            {
                Directory.CreateDirectory(Dir);
                var js = new JavaScriptSerializer();
                var d = new Dictionary<string, object>();
                d["panelUrl"] = PanelUrl;
                d["loginServer"] = LoginServer;
                d["notifyPeers"] = NotifyPeers;
                d["siteNetwork"] = SiteNetwork;
                d["siteId"] = SiteId;
                d["sharedRoutes"] = SharedRoutes;
                d["autoReconnect"] = AutoReconnect;
                d["autoUpdate"] = AutoUpdate;
                d["userOff"] = UserOff;
                d["receiveFiles"] = ReceiveFiles;
                File.WriteAllText(FilePath, js.Serialize(d), Encoding.UTF8);
            }
            catch { }
        }

        static string ReadEmbedded()
        {
            var exe = System.Reflection.Assembly.GetExecutingAssembly().Location;
            using (var fs = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                int len = (int)Math.Min(4096, fs.Length);
                fs.Seek(-len, SeekOrigin.End);
                var buf = new byte[len];
                int read = 0;
                while (read < len)
                {
                    int r = fs.Read(buf, read, len - read);
                    if (r <= 0) break;
                    read += r;
                }
                var tail = Encoding.UTF8.GetString(buf, 0, read);
                int i = tail.LastIndexOf(Marker, StringComparison.Ordinal);
                if (i < 0) return null;
                var json = tail.Substring(i + Marker.Length).Trim('\0', '\r', '\n', ' ');
                return json.StartsWith("{") ? json : null;
            }
        }
    }
}
