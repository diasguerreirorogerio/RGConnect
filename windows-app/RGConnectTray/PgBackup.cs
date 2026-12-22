using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace RGConnectTray
{
    /// <summary>Backup do banco desta máquina, ligado pelo administrador no painel (app 1.24+). Nunca traz a senha.</summary>
    public class PgBackupConfig
    {
        public string Db = "";
        public string User = "postgres";
        public int Port = 5432;
        public int Hour = 2;            // 1 a 5 (hora local)
        public string Server = "";      // IP do VPS na VPN
        public int ServerPort = FileTransfer.Port;

        /// <summary>Chave da senha guardada: trocar o banco, o usuário ou a porta pede a senha de novo.</summary>
        public string Key { get { return User + "@" + Port + "/" + Db; } }
    }

    public class PgBackupResult
    {
        public string Status = "falhou";   // feito, falhou, sem_senha, sem_pg_dump (como o painel espera)
        public long Bytes;
        public string File = "";
        public string Detail = "";
        public int DurationSec;
    }

    /// <summary>
    /// Roda o pg_dump no horário e manda o arquivo pela VPN para o serviço de arquivos do VPS, que cifra com age assim que chega.
    /// A senha do banco é digitada uma vez nesta máquina e fica cifrada pelo Windows (DPAPI, só este usuário do Windows abre); vai
    /// para o pg_dump pela variável PGPASSWORD, nunca pela linha de comando. O dump fica na pasta temporária só até ser enviado.
    /// </summary>
    public static class PgBackup
    {
        public const int DumpTimeoutSec = 3 * 3600;
        static readonly Regex NameRe = new Regex("^[A-Za-z_][A-Za-z0-9_$.-]{0,62}$");
        static readonly Regex VpnIpRe = new Regex("^100\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$");

        public static PgBackupConfig Parse(Dictionary<string, object> d)
        {
            var o = Json.Obj(d, "pgBackup");
            if (o == null) return null;
            var c = new PgBackupConfig
            {
                Db = (Json.Str(o, "db") ?? "").Trim(), User = (Json.Str(o, "user") ?? "").Trim(), Port = (int)Json.Long(o, "port"),
                Hour = (int)Json.Long(o, "hour"), Server = (Json.Str(o, "server") ?? "").Trim(), ServerPort = (int)Json.Long(o, "serverPort"),
            };
            if (!NameRe.IsMatch(c.Db) || !NameRe.IsMatch(c.User)) return null;
            if (c.Port < 1 || c.Port > 65535 || c.Hour < 1 || c.Hour > 5) return null;
            if (!VpnIpRe.IsMatch(c.Server) || c.ServerPort != FileTransfer.Port) return null;
            return c;
        }

        /// <summary>Hora de fazer o backup: na hora marcada, uma vez por dia.</summary>
        public static bool Due(PgBackupConfig c, DateTime nowLocal, string lastRunDay)
        {
            return c != null && nowLocal.Hour == c.Hour && lastRunDay != Day(nowLocal);
        }

        public static string Day(DateTime t) { return t.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture); }

        /// <summary>
        /// O pg_dump mais novo instalado (PostgreSQL\VERSÃO\bin\pg_dump.exe dentro das pastas de programas). null se não houver.
        /// </summary>
        public static string FindPgDump(IEnumerable<string> programDirs)
        {
            var found = new List<KeyValuePair<double, string>>();
            foreach (var pf in programDirs.Where(x => !string.IsNullOrEmpty(x)).Distinct())
            {
                var root = Path.Combine(pf, "PostgreSQL");
                if (!Directory.Exists(root)) continue;
                foreach (var dir in Directory.GetDirectories(root))
                {
                    var exe = Path.Combine(dir, "bin", "pg_dump.exe");
                    double v;
                    if (File.Exists(exe) && double.TryParse(Path.GetFileName(dir), NumberStyles.Float, CultureInfo.InvariantCulture, out v)) found.Add(new KeyValuePair<double, string>(v, exe));
                }
            }
            return found.OrderByDescending(x => x.Key).Select(x => x.Value).FirstOrDefault();
        }

        public static string FindPgDump()
        {
            return FindPgDump(new[] {
                Environment.GetEnvironmentVariable("ProgramW6432"), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            });
        }

        /// <summary>Parâmetros do pg_dump: formato próprio (comprimido), sem perguntar senha (ela vai por PGPASSWORD).</summary>
        public static string DumpArgs(PgBackupConfig c, string outPath)
        {
            return "-h 127.0.0.1 -p " + c.Port + " -U " + c.User + " -F c -Z 6 --no-password -f \"" + outPath + "\" " + c.Db;
        }

        // ---------- senha guardada (DPAPI) ----------

        static string Dir { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "RGConnect"); } }
        public static string SecretPath { get { return Path.Combine(Dir, "backup-banco.dat"); } }
        public static string LastRunPath { get { return Path.Combine(Dir, "backup-banco-ultimo.txt"); } }
        /// <summary>Guarda a senha cifrada. `protect` cifra (no Windows, DPAPI); separado para os testes.</summary>
        public static void SaveSecret(string path, string key, string password, Func<byte[], byte[]> protect)
        {
            var d = new Dictionary<string, object>();
            d["key"] = key;
            d["secret"] = Convert.ToBase64String(protect(Encoding.UTF8.GetBytes(password)));
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            var tmp = path + ".novo";
            File.WriteAllText(tmp, Json.Serialize(d), Encoding.UTF8);
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }

        /// <summary>A senha guardada para esta configuração, ou null (não guardada, de outro banco ou não abre).</summary>
        public static string LoadSecret(string path, string key, Func<byte[], byte[]> unprotect)
        {
            try
            {
                if (!File.Exists(path)) return null;
                var d = Json.Parse(File.ReadAllText(path, Encoding.UTF8));
                if (d == null || Json.Str(d, "key") != key) return null;
                return Encoding.UTF8.GetString(unprotect(Convert.FromBase64String(Json.Str(d, "secret") ?? "")));
            }
            catch (Exception) { return null; }
        }

        public static void SaveSecret(PgBackupConfig c, string password) { SaveSecret(SecretPath, c.Key, password, Dpapi.Protect); }
        public static string LoadSecret(PgBackupConfig c) { return LoadSecret(SecretPath, c.Key, Dpapi.Unprotect); }

        public static string LastRunDay()
        {
            try { return File.Exists(LastRunPath) ? File.ReadAllText(LastRunPath).Trim() : ""; } catch (Exception) { return ""; }
        }

        public static void SetLastRunDay(string day)
        {
            try { Directory.CreateDirectory(Dir); File.WriteAllText(LastRunPath, day); } catch (Exception) { }
        }

        // ---------- rodar ----------

        /// <summary>Faz o dump e manda para o VPS. Nunca lança.</summary>
        public static PgBackupResult Run(PgBackupConfig c, string password, string fromName)
        {
            var sw = Stopwatch.StartNew();
            Func<PgBackupResult, PgBackupResult> done = r => { r.DurationSec = (int)sw.Elapsed.TotalSeconds; return r; };
            if (string.IsNullOrEmpty(password)) return done(new PgBackupResult { Status = "sem_senha", Detail = "ninguém digitou a senha do banco nesta máquina (menu do RGConnect na bandeja)" });
            var pgDump = FindPgDump();
            if (pgDump == null) return done(new PgBackupResult { Status = "sem_pg_dump", Detail = "não achei o pg_dump.exe em Arquivos de Programas\\PostgreSQL" });
            string tmp = null;
            try
            {
                var dir = Path.Combine(Path.GetTempPath(), "RGConnect");
                Directory.CreateDirectory(dir);
                tmp = Path.Combine(dir, "backup-" + c.Db + "-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ".dump");
                var psi = new ProcessStartInfo(pgDump, DumpArgs(c, tmp))
                {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true,
                    StandardErrorEncoding = Encoding.UTF8,
                };
                psi.EnvironmentVariables["PGPASSWORD"] = password;
                psi.EnvironmentVariables["PGCONNECT_TIMEOUT"] = "20";
                var err = new StringBuilder();
                using (var p = new Process { StartInfo = psi })
                {
                    p.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (err) { if (err.Length < 2000) err.AppendLine(e.Data); } };
                    p.OutputDataReceived += (s, e) => { };
                    p.Start();
                    p.BeginErrorReadLine();
                    p.BeginOutputReadLine();
                    if (!p.WaitForExit(DumpTimeoutSec * 1000))
                    {
                        try { p.Kill(); } catch (Exception) { }
                        return done(new PgBackupResult { Status = "falhou", Detail = "o pg_dump passou de 3 horas" });
                    }
                    p.WaitForExit();
                    if (p.ExitCode != 0)
                    {
                        string msg;
                        lock (err) msg = err.ToString().Trim();
                        return done(new PgBackupResult { Status = "falhou", Detail = "pg_dump: " + (msg.Length > 0 ? Cut(msg, 300) : "terminou com o código " + p.ExitCode) });
                    }
                }
                var size = new FileInfo(tmp).Length;
                if (size == 0) return done(new PgBackupResult { Status = "falhou", Detail = "o pg_dump gerou um arquivo vazio" });
                if (size > FileTransfer.MaxBytes) return done(new PgBackupResult { Status = "falhou", Detail = "o backup passa de 4 GB" });
                string saved;
                try { saved = FileTransfer.Send(c.Server, c.ServerPort, tmp, fromName, null, "pgbackup", c.Db); }
                catch (TransferException e)
                {
                    var m = e.Message.StartsWith("A máquina não respondeu") ? "o servidor não respondeu pela VPN (serviço de arquivos ligado no VPS?)" : e.Message;
                    return done(new PgBackupResult { Status = "falhou", Bytes = size, Detail = "envio: " + m });
                }
                return done(new PgBackupResult { Status = "feito", Bytes = size, File = saved });
            }
            catch (Win32Exception e) { return done(new PgBackupResult { Status = "falhou", Detail = "não deu para rodar o pg_dump: " + e.Message }); }
            catch (Exception e) { return done(new PgBackupResult { Status = "falhou", Detail = e.Message }); }
            finally { try { if (tmp != null && File.Exists(tmp)) File.Delete(tmp); } catch (Exception) { } }
        }

        static string Cut(string s, int max) { s = s.Replace("\r", " ").Replace("\n", " "); return s.Length <= max ? s : s.Substring(0, max) + "..."; }
    }

    /// <summary>Cifra do Windows (DPAPI), só para o usuário atual do Windows.</summary>
    static class Dpapi
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct Blob { public int Size; public IntPtr Data; }

        [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CryptProtectData(ref Blob input, string desc, ref Blob entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);

        [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CryptUnprotectData(ref Blob input, IntPtr desc, ref Blob entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);

        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr mem);

        const int UiForbidden = 0x1;
        static readonly byte[] Entropy = Encoding.UTF8.GetBytes("RGConnect backup do banco");

        public static byte[] Protect(byte[] data) { return Call(data, true); }
        public static byte[] Unprotect(byte[] data) { return Call(data, false); }

        static byte[] Call(byte[] data, bool protect)
        {
            var hIn = GCHandle.Alloc(data, GCHandleType.Pinned);
            var hEnt = GCHandle.Alloc(Entropy, GCHandleType.Pinned);
            try
            {
                var input = new Blob { Size = data.Length, Data = hIn.AddrOfPinnedObject() };
                var ent = new Blob { Size = Entropy.Length, Data = hEnt.AddrOfPinnedObject() };
                Blob output;
                var ok = protect
                    ? CryptProtectData(ref input, "RGConnect", ref ent, IntPtr.Zero, IntPtr.Zero, UiForbidden, out output)
                    : CryptUnprotectData(ref input, IntPtr.Zero, ref ent, IntPtr.Zero, IntPtr.Zero, UiForbidden, out output);
                if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
                try
                {
                    var r = new byte[output.Size];
                    Marshal.Copy(output.Data, r, 0, output.Size);
                    return r;
                }
                finally { LocalFree(output.Data); }
            }
            finally { hIn.Free(); hEnt.Free(); }
        }
    }
}
