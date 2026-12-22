using System;
using System.Diagnostics;
using System.IO;
using System.Net;

namespace RGConnectTray
{
    public class SpeedResult
    {
        public double DownMbps = -1;
        public double UpMbps = -1;
    }

    /// <summary>
    /// Teste de velocidade da internet desta máquina (app 1.14+). Só roda quando o painel pede (uma máquina por loja, de madrugada,
    /// ou "Testar velocidade agora"). Baixa até 25 MB e envia 10 MB a um servidor público de teste (Cloudflare), com limite de tempo,
    /// e manda o resultado ao painel. Não usa a VPN: mede a internet da loja.
    /// </summary>
    public static class SpeedTest
    {
        public const string DownUrl = "https://speed.cloudflare.com/__down?bytes=25000000";
        public const string UpUrl = "https://speed.cloudflare.com/__up";
        public const long DownBytes = 25000000;
        public const int UpBytes = 10000000;
        public const int TimeoutMs = 30000;

        /// <summary>Megabits por segundo, com uma casa decimal. -1 se não deu para medir.</summary>
        public static double Mbps(long bytes, double seconds)
        {
            if (bytes <= 0 || seconds <= 0) return -1;
            return Math.Round(bytes * 8 / seconds / 1e6, 1);
        }

        /// <summary>Baixa até `maxBytes` (ou até acabar o tempo) e devolve a velocidade. -1 se falhar logo no começo.</summary>
        public static double Download(string url, long maxBytes, int timeoutMs)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.UserAgent = "RGConnect-Windows/" + AppInfo.Version;
                req.Proxy = WebRequest.DefaultWebProxy;
                var sw = Stopwatch.StartNew();
                long total = 0;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var s = resp.GetResponseStream())
                {
                    var buf = new byte[64 * 1024];
                    int n;
                    while (total < maxBytes && sw.ElapsedMilliseconds < timeoutMs && (n = s.Read(buf, 0, buf.Length)) > 0) total += n;
                }
                return Mbps(total, sw.Elapsed.TotalSeconds);
            }
            catch (Exception) { return -1; }
        }

        /// <summary>Envia `bytes` zeros e devolve a velocidade de envio. -1 se falhar.</summary>
        public static double Upload(string url, int bytes, int timeoutMs)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.UserAgent = "RGConnect-Windows/" + AppInfo.Version;
                req.ContentType = "application/octet-stream";
                req.ContentLength = bytes;
                req.AllowWriteStreamBuffering = false;
                var buf = new byte[64 * 1024];
                var sw = Stopwatch.StartNew();
                using (var s = req.GetRequestStream())
                {
                    int left = bytes;
                    while (left > 0)
                    {
                        int n = Math.Min(buf.Length, left);
                        s.Write(buf, 0, n);
                        left -= n;
                    }
                }
                using (var resp = (HttpWebResponse)req.GetResponse()) { }
                return Mbps(bytes, sw.Elapsed.TotalSeconds);
            }
            catch (Exception) { return -1; }
        }

        public static SpeedResult Run()
        {
            return Run(DownUrl, UpUrl);
        }

        public static SpeedResult Run(string downUrl, string upUrl)
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            var r = new SpeedResult();
            r.DownMbps = Download(downUrl, DownBytes, TimeoutMs);
            r.UpMbps = Upload(upUrl, UpBytes, TimeoutMs);
            return r;
        }
    }
}
