using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace RGConnectTray
{
    public class UpdateInfo
    {
        public string Version;
        public string Sha256;
        public string Url;
        public string Signature = "";   // base64, RSA-SHA256 sobre "RGConnect|versão|sha256" (opcional)
    }

    /// <summary>
    /// Atualização automática: o painel publica a versão e o hash do RGConnect.exe em /api/public/app.
    /// O app baixa o exe novo, confere o hash (sem o bloco de configuração que o painel acrescenta no final),
    /// troca o arquivo instalado e reabre.
    /// </summary>
    public static class Updater
    {
        static readonly byte[] Marker = Encoding.UTF8.GetBytes("\n" + AppConfig.Marker);

        public static string OldExe { get { return Path.Combine(SelfInstall.InstallDir, "RGConnect.old.exe"); } }

        public static bool IsNewer(string remote, string local)
        {
            Version a, b;
            if (!System.Version.TryParse(remote ?? "", out a) || !System.Version.TryParse(local ?? "", out b)) return false;
            return a > b;
        }

        /// <summary>Retorna a versão nova disponível, ou null.</summary>
        public static UpdateInfo Check(string panelUrl)
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            var req = (HttpWebRequest)WebRequest.Create(panelUrl + "/api/public/app");
            req.Timeout = 15000;
            req.UserAgent = "RGConnect-Windows/" + AppInfo.Version;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                var d = Json.Parse(sr.ReadToEnd());
                var info = new UpdateInfo { Version = Json.Str(d, "version"), Sha256 = Json.Str(d, "sha256").ToLowerInvariant(), Url = Json.Str(d, "url") };
                if (info.Url.Length == 0) info.Url = "/download/RGConnect.exe";
                info.Signature = Json.Str(d, "signature");
                return IsNewer(info.Version, AppInfo.Version) && info.Sha256.Length == 64 ? info : null;
            }
        }

        /// <summary>Texto assinado para cada versão: amarra a versão ao hash do exe.</summary>
        public static string SignedMessage(string version, string sha256)
        {
            return "RGConnect|" + (version ?? "") + "|" + (sha256 ?? "").ToLowerInvariant();
        }

        /// <summary>
        /// Confere a assinatura publicada pelo painel com a chave pública embutida no app. Sem chave, sem assinatura ou
        /// assinatura errada = false (o app volta a perguntar antes de atualizar).
        /// </summary>
        public static bool VerifySignature(UpdateInfo info, string publicKeyXml)
        {
            if (info == null || string.IsNullOrEmpty(publicKeyXml) || string.IsNullOrEmpty(info.Signature)) return false;
            try
            {
                var sig = Convert.FromBase64String(info.Signature.Trim());
                var data = Encoding.UTF8.GetBytes(SignedMessage(info.Version, info.Sha256));
                using (var rsa = new RSACryptoServiceProvider())
                {
                    rsa.PersistKeyInCsp = false;
                    rsa.FromXmlString(publicKeyXml);
                    return rsa.VerifyData(data, sig, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
                }
            }
            catch (Exception) { return false; }
        }

        /// <summary>Pode atualizar sem perguntar? Só com a opção ligada e a versão assinada pela chave embutida.</summary>
        public static bool CanInstallSilently(UpdateInfo info, bool autoUpdate, string publicKeyXml)
        {
            return autoUpdate && info != null && IsNewer(info.Version, AppInfo.Version) && VerifySignature(info, publicKeyXml);
        }

        /// <summary>Confere o hash do exe baixado, ignorando o bloco de configuração do final.</summary>
        public static bool VerifyDownload(byte[] data, string expectedSha256)
        {
            int end = LastIndexOf(data, Marker);
            if (end < 0) end = data.Length;
            using (var sha = SHA256.Create())
            {
                var hash = sha.ComputeHash(data, 0, end);
                var hex = BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
                return hex == expectedSha256;
            }
        }

        static int LastIndexOf(byte[] data, byte[] pattern)
        {
            for (int i = data.Length - pattern.Length; i >= Math.Max(0, data.Length - 8192); i--)
            {
                int j = 0;
                while (j < pattern.Length && data[i + j] == pattern[j]) j++;
                if (j == pattern.Length) return i;
            }
            return -1;
        }

        /// <summary>Baixa, confere e instala. Em caso de sucesso, abre a versão nova (o chamador deve encerrar).</summary>
        public static void DownloadAndInstall(string panelUrl, UpdateInfo info)
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            byte[] data;
            using (var wc = new WebClient())
            {
                wc.Headers[HttpRequestHeader.UserAgent] = "RGConnect-Windows/" + AppInfo.Version;
                data = wc.DownloadData(panelUrl + info.Url);
            }
            if (data.Length < 1024 || data[0] != (byte)'M' || data[1] != (byte)'Z')
                throw new Exception("O arquivo baixado não é um executável válido.");
            if (!VerifyDownload(data, info.Sha256))
                throw new Exception("O arquivo baixado não confere com o publicado pelo servidor (hash diferente). Tente de novo.");

            Directory.CreateDirectory(SelfInstall.InstallDir);
            var target = SelfInstall.InstalledExe;
            var tmp = target + ".new";
            File.WriteAllBytes(tmp, data);

            // O Windows não deixa sobrescrever um exe em execução, mas deixa renomear.
            try { if (File.Exists(OldExe)) File.Delete(OldExe); } catch { }
            if (File.Exists(target)) File.Move(target, OldExe);
            File.Move(tmp, target);

            Process.Start(target, "--updated");
        }

        /// <summary>Apaga a versão anterior deixada pela atualização.</summary>
        public static void CleanupOld()
        {
            for (int i = 0; i < 5; i++)
            {
                try { if (File.Exists(OldExe)) File.Delete(OldExe); return; }
                catch { System.Threading.Thread.Sleep(1000); }
            }
        }
    }
}
