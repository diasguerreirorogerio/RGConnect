using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace RGConnectTray
{
    /// <summary>Cabeçalho de um envio: nome do arquivo, tamanho, SHA-256 e o nome da máquina que manda.</summary>
    public class TransferHeader
    {
        public string Name = "";
        public long Size;
        public string Sha256 = "";
        public string From = "";
        public string Kind = "";   // "pgbackup" = backup do banco para o serviço de arquivos do VPS (app 1.24)
        public string Db = "";
    }

    public class TransferException : Exception
    {
        public TransferException(string message) : base(message) { }
    }

    /// <summary>
    /// Envio de arquivos direto pela VPN, de uma máquina para outra, sem passar pelo painel.
    ///
    /// Quem recebe escuta só no próprio IP da VPN e só aceita quem é de OUTRA rede (a de suporte ou uma rede ligada a esta):
    /// a VPN (WireGuard) garante de qual máquina veio a conexão, e a política do painel define quem alcança quem. Máquinas da
    /// mesma loja não mandam arquivos umas para as outras. O arquivo vai para Documentos\Arquivos RGConnect, nunca substitui
    /// outro e fica marcado como "veio de fora" (o Windows avisa antes de abrir um programa recebido).
    ///
    /// Protocolo (uma linha de texto de cada lado, depois os bytes):
    ///   quem manda:   RGCF1 {"name":..,"size":..,"sha256":..,"from":..}\n
    ///   quem recebe:  OK\n            ou  NO motivo\n
    ///   quem manda:   os bytes do arquivo
    ///   quem recebe:  DONE nome-salvo\n  ou  NO motivo\n
    /// </summary>
    public static class FileTransfer
    {
        public const int Port = 41680;
        public const long MaxBytes = 4L * 1024 * 1024 * 1024;         // 4 GB
        public const long SpareBytes = 200L * 1024 * 1024;            // deixa pelo menos 200 MB livres no disco
        public const string Magic = "RGCF1 ";
        public const string FirewallRule = "RGConnect - receber arquivos";
        const int MaxLine = 4096;
        const int MaxName = 120;

        public static string DefaultFolder
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "Arquivos RGConnect"); }
        }

        static readonly HashSet<string> Reserved = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
            "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        };

        /// <summary>
        /// Nome seguro para gravar: só o nome (sem pastas), sem caracteres proibidos no Windows, sem nome reservado, até 120
        /// caracteres. Vazio ou inválido vira "arquivo".
        /// </summary>
        public static string SafeName(string raw)
        {
            var s = (raw ?? "").Replace('\\', '/');
            var slash = s.LastIndexOf('/');
            if (slash >= 0) s = s.Substring(slash + 1);
            var bad = new HashSet<char>("<>:\"|?*");
            var sb = new StringBuilder();
            foreach (var c in s) sb.Append(c < 32 || bad.Contains(c) ? '_' : c);
            s = sb.ToString().Trim().TrimEnd('.', ' ');
            if (s.Length > MaxName)
            {
                var ext = Path.GetExtension(s);
                if (ext.Length > 16) ext = "";
                s = s.Substring(0, MaxName - ext.Length).TrimEnd('.', ' ') + ext;
            }
            var stem = s.Split('.')[0];
            if (s.Length == 0 || s.Trim('.').Length == 0) return "arquivo";
            if (Reserved.Contains(stem)) s = "_" + s;
            return s;
        }

        /// <summary>Caminho livre na pasta: "nome.ext", "nome (2).ext", "nome (3).ext"...</summary>
        public static string UniquePath(string dir, string name)
        {
            var p = Path.Combine(dir, name);
            if (!File.Exists(p) && !Directory.Exists(p)) return p;
            var stem = Path.GetFileNameWithoutExtension(name);
            var ext = Path.GetExtension(name);
            for (int i = 2; i < 10000; i++)
            {
                p = Path.Combine(dir, stem + " (" + i + ")" + ext);
                if (!File.Exists(p) && !Directory.Exists(p)) return p;
            }
            return Path.Combine(dir, stem + " (" + Guid.NewGuid().ToString("N").Substring(0, 8) + ")" + ext);
        }

        public static string BuildHeader(TransferHeader h)
        {
            var d = new Dictionary<string, object>();
            d["name"] = h.Name;
            d["size"] = h.Size;
            d["sha256"] = h.Sha256;
            d["from"] = h.From;
            if (!string.IsNullOrEmpty(h.Kind)) d["kind"] = h.Kind;
            if (!string.IsNullOrEmpty(h.Db)) d["db"] = h.Db;
            return Magic + Json.Serialize(d) + "\n";
        }

        /// <summary>Lê o cabeçalho; null se não for um envio do RGConnect ou se algo estiver fora do esperado.</summary>
        public static TransferHeader ParseHeader(string line)
        {
            if (line == null || !line.StartsWith(Magic, StringComparison.Ordinal)) return null;
            Dictionary<string, object> d;
            try { d = Json.Parse(line.Substring(Magic.Length)); } catch { return null; }
            if (d == null) return null;
            var h = new TransferHeader
            {
                Name = Json.Str(d, "name"),
                Size = Json.Long(d, "size"),
                Sha256 = Json.Str(d, "sha256").ToLowerInvariant(),
                From = Json.Str(d, "from"),
            };
            if (h.Name.Length == 0 || h.Size < 0) return null;
            if (h.Sha256.Length != 64 || h.Sha256.Any(c => !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))) return null;
            if (h.From.Length > 100) h.From = h.From.Substring(0, 100);
            return h;
        }

        /// <summary>
        /// Quem pode mandar arquivo para esta máquina: só uma máquina conhecida da VPN que é de outra rede (suporte ou rede
        /// ligada). Devolve null se pode, ou o motivo da recusa.
        /// </summary>
        public static string CheckSender(string remoteIp, Status st)
        {
            if (st == null || !st.Connected) return "a VPN desta máquina está desligada";
            if (string.IsNullOrEmpty(st.SelfUserId)) return "esta máquina ainda não sabe em que rede está";
            var peer = st.Peers.FirstOrDefault(p => p.IPv4 == remoteIp);
            if (peer == null) return "não é uma máquina da VPN";
            if (string.IsNullOrEmpty(peer.UserId) || peer.UserId == st.SelfUserId) return "só a equipe de suporte pode mandar arquivos para esta máquina";
            return null;
        }

        /// <summary>Script (rodado como administrador) que libera a porta só para a faixa da VPN e só para este programa.</summary>
        public static string FirewallScript(string exePath)
        {
            var exe = (exePath ?? "").Replace("\"", "");
            return "netsh advfirewall firewall delete rule name=\"" + FirewallRule + "\" >nul 2>&1 & " +
                   "netsh advfirewall firewall add rule name=\"" + FirewallRule + "\" dir=in action=allow protocol=TCP localport=" + Port +
                   " remoteip=100.64.0.0/10 program=\"" + exe + "\" profile=any";
        }

        public static string Sha256File(string path)
        {
            using (var sha = SHA256.Create())
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                return Hex(sha.ComputeHash(fs));
        }

        static string Hex(byte[] b)
        {
            var sb = new StringBuilder(b.Length * 2);
            foreach (var x in b) sb.Append(x.ToString("x2"));
            return sb.ToString();
        }

        /// <summary>Lê uma linha (até \n) sem consumir nada depois dela. null se a conexão fechar ou a linha for longa demais.</summary>
        public static string ReadLine(Stream s)
        {
            var buf = new List<byte>();
            while (buf.Count <= MaxLine)
            {
                int b = s.ReadByte();
                if (b < 0) return null;
                if (b == '\n') return Encoding.UTF8.GetString(buf.ToArray()).TrimEnd('\r');
                buf.Add((byte)b);
            }
            return null;
        }

        static void WriteLine(Stream s, string line)
        {
            var b = Encoding.UTF8.GetBytes(line + "\n");
            s.Write(b, 0, b.Length);
            s.Flush();
        }

        /// <summary>
        /// Manda um arquivo para outra máquina. `progress` recebe (enviados, total). Devolve o nome com que o arquivo foi salvo.
        /// Os erros saem como TransferException com uma mensagem para mostrar à pessoa.
        /// </summary>
        public static string Send(string host, int port, string path, string fromName, Action<long, long> progress, string kind = null, string db = null)
        {
            var fi = new FileInfo(path);
            if (!fi.Exists) throw new TransferException("O arquivo não foi encontrado.");
            if (fi.Length > MaxBytes) throw new TransferException("O arquivo passa de 4 GB.");
            var header = new TransferHeader { Name = fi.Name, Size = fi.Length, Sha256 = Sha256File(path), From = fromName ?? "", Kind = kind ?? "", Db = db ?? "" };

            using (var client = new TcpClient())
            {
                try
                {
                    var ar = client.BeginConnect(host, port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(8000)) throw new SocketException((int)SocketError.TimedOut);
                    client.EndConnect(ar);
                }
                catch (SocketException)
                {
                    throw new TransferException("A máquina não respondeu. Ela precisa estar online, com o RGConnect 1.7.0 ou mais novo " +
                        "e com \"Receber arquivos do suporte\" ligado nas Configurações.");
                }
                client.ReceiveTimeout = 120000;
                client.SendTimeout = 120000;
                using (var ns = client.GetStream())
                {
                    try
                    {
                        WriteLine(ns, BuildHeader(header).TrimEnd('\n'));
                        var answer = ReadLine(ns);
                        if (answer == null) throw new TransferException("A máquina fechou a conexão sem responder.");
                        if (answer.StartsWith("NO ")) throw new TransferException("A máquina recusou: " + answer.Substring(3) + ".");
                        if (answer != "OK") throw new TransferException("Resposta inesperada da máquina.");

                        var buf = new byte[81920];
                        long sent = 0;
                        using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                        {
                            int n;
                            while (sent < header.Size && (n = fs.Read(buf, 0, (int)Math.Min(buf.Length, header.Size - sent))) > 0)
                            {
                                ns.Write(buf, 0, n);
                                sent += n;
                                if (progress != null) progress(sent, header.Size);
                            }
                        }
                        if (sent != header.Size) throw new TransferException("O arquivo mudou enquanto era enviado. Tente de novo.");
                        ns.Flush();
                        var done = ReadLine(ns);
                        if (done != null && done.StartsWith("DONE ")) return done.Substring(5);
                        if (done != null && done.StartsWith("NO ")) throw new TransferException("A máquina recusou: " + done.Substring(3) + ".");
                        throw new TransferException("A máquina não confirmou o recebimento.");
                    }
                    catch (IOException)
                    {
                        throw new TransferException("A conexão caiu durante o envio. Tente de novo.");
                    }
                }
            }
        }

        // ---------- marca "veio de fora" (Zone.Identifier), como num download ----------

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sec, uint disposition, uint flags, IntPtr template);

        /// <summary>Marca o arquivo como vindo da internet (o Windows avisa antes de abrir um programa). Fora do Windows, não faz nada.</summary>
        public static void MarkFromOutside(string path)
        {
            try
            {
                if (Environment.OSVersion.Platform != PlatformID.Win32NT) return;
                using (var h = CreateFileW(path + ":Zone.Identifier", 0x40000000 /* GENERIC_WRITE */, 0, IntPtr.Zero, 2 /* CREATE_ALWAYS */, 0, IntPtr.Zero))
                {
                    if (h.IsInvalid) return;
                    using (var fs = new FileStream(h, FileAccess.Write))
                    {
                        var b = Encoding.ASCII.GetBytes("[ZoneTransfer]\r\nZoneId=3\r\n");
                        fs.Write(b, 0, b.Length);
                    }
                }
            }
            catch { }
        }
    }

    /// <summary>
    /// Recebe arquivos numa porta do IP da VPN. Cada conexão é conferida (quem manda) antes de ler qualquer coisa. Até dois
    /// envios ao mesmo tempo. O arquivo é gravado como ".parcial" e só ganha o nome final depois de conferido o SHA-256.
    /// </summary>
    public class FileReceiver : IDisposable
    {
        readonly TcpListener listener;
        readonly string folder;
        readonly Func<string, string> checkSender;
        readonly Action<TransferHeader, string> onReceived;
        readonly Action<string, string> onRejected;
        readonly SemaphoreSlim slots = new SemaphoreSlim(2, 2);
        volatile bool stopped;

        public IPAddress Address { get; private set; }
        public int Port { get { return ((IPEndPoint)listener.LocalEndpoint).Port; } }

        /// <param name="checkSender">IP de quem conecta → null se pode mandar, ou o motivo da recusa.</param>
        /// <param name="onReceived">chamado (fora da tela) com o cabeçalho e o caminho salvo.</param>
        /// <param name="onRejected">chamado (fora da tela) com o IP e o motivo, para registro.</param>
        public FileReceiver(IPAddress address, int port, string folder, Func<string, string> checkSender,
            Action<TransferHeader, string> onReceived, Action<string, string> onRejected)
        {
            Address = address;
            this.folder = folder;
            this.checkSender = checkSender;
            this.onReceived = onReceived;
            this.onRejected = onRejected;
            listener = new TcpListener(address, port);
        }

        public void Start()
        {
            listener.Start(8);
            var t = new Thread(AcceptLoop) { IsBackground = true, Name = "RGConnect-arquivos" };
            t.Start();
        }

        void AcceptLoop()
        {
            while (!stopped)
            {
                TcpClient c;
                try { c = listener.AcceptTcpClient(); }
                catch { if (stopped) return; Thread.Sleep(500); continue; }
                ThreadPool.QueueUserWorkItem(_ => Handle(c));
            }
        }

        static void Reply(Stream s, string line)
        {
            try { var b = Encoding.UTF8.GetBytes(line + "\n"); s.Write(b, 0, b.Length); s.Flush(); } catch { }
        }

        void Reject(string ip, Stream s, string why)
        {
            Reply(s, "NO " + why);
            if (onRejected != null) try { onRejected(ip, why); } catch { }
        }

        void Handle(TcpClient c)
        {
            using (c)
            {
                string ip = "";
                try { ip = ((IPEndPoint)c.Client.RemoteEndPoint).Address.ToString(); } catch { }
                if (ip.StartsWith("::ffff:")) ip = ip.Substring(7);
                c.ReceiveTimeout = 60000;
                c.SendTimeout = 60000;
                NetworkStream ns;
                try { ns = c.GetStream(); } catch { return; }
                using (ns)
                {
                    // quem manda é conferido antes de ler qualquer coisa
                    var why = checkSender(ip);
                    if (why != null) { Reject(ip, ns, why); return; }
                    if (!slots.Wait(0)) { Reject(ip, ns, "esta máquina já está recebendo outros arquivos; tente daqui a pouco"); return; }
                    try { Receive(ip, ns); }
                    finally { slots.Release(); }
                }
            }
        }

        void Receive(string ip, NetworkStream ns)
        {
            string line;
            try { line = FileTransfer.ReadLine(ns); } catch { return; }
            var h = FileTransfer.ParseHeader(line);
            if (h == null) { Reject(ip, ns, "envio inválido"); return; }
            if (h.Size > FileTransfer.MaxBytes) { Reject(ip, ns, "o arquivo passa de 4 GB"); return; }
            try
            {
                Directory.CreateDirectory(folder);
                var free = new DriveInfo(Path.GetPathRoot(Path.GetFullPath(folder))).AvailableFreeSpace;
                if (free < h.Size + FileTransfer.SpareBytes) { Reject(ip, ns, "não há espaço livre suficiente no disco"); return; }
            }
            catch (Exception) { Reject(ip, ns, "não foi possível usar a pasta de arquivos recebidos"); return; }

            var name = FileTransfer.SafeName(h.Name);
            var temp = Path.Combine(folder, "." + Guid.NewGuid().ToString("N") + ".parcial");
            var ok = false;
            try
            {
                Reply(ns, "OK");
                using (var sha = SHA256.Create())
                {
                    using (var fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    {
                        var buf = new byte[81920];
                        long got = 0;
                        while (got < h.Size)
                        {
                            int n = ns.Read(buf, 0, (int)Math.Min(buf.Length, h.Size - got));
                            if (n <= 0) return;   // a conexão caiu: o parcial é apagado abaixo
                            fs.Write(buf, 0, n);
                            sha.TransformBlock(buf, 0, n, null, 0);
                            got += n;
                        }
                    }
                    sha.TransformFinalBlock(new byte[0], 0, 0);
                    var hex = string.Concat(sha.Hash.Select(b => b.ToString("x2")));
                    if (hex != h.Sha256) { Reject(ip, ns, "o arquivo chegou diferente do enviado"); return; }
                }
                var final = FileTransfer.UniquePath(folder, name);
                File.Move(temp, final);
                ok = true;
                FileTransfer.MarkFromOutside(final);
                Reply(ns, "DONE " + Path.GetFileName(final));
                if (onReceived != null) try { onReceived(h, final); } catch { }
            }
            catch (Exception) { if (!ok) Reject(ip, ns, "não foi possível gravar o arquivo"); }
            finally
            {
                if (!ok) try { File.Delete(temp); } catch { }
            }
        }

        public void Stop()
        {
            stopped = true;
            try { listener.Stop(); } catch { }
        }

        public void Dispose() { Stop(); }
    }
}
