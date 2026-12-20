using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace RGConnectTray
{
    public class InvDisk { public string Name = ""; public long TotalMb; public long FreeMb; }
    public class InvNic { public string Mac = ""; public string LanIp = ""; public string Name = ""; public bool Wireless; }
    public class InvProgram { public string Name = ""; public string Version = ""; }
    /// <summary>Certificado digital ICP-Brasil (A1) instalado no Windows: só nome, CNPJ/CPF, validade e impressão digital.</summary>
    public class InvCert { public string Name = ""; public string Doc = ""; public DateTime NotAfterUtc; public string Thumb = ""; }

    /// <summary>O que o app informa ao painel sobre esta máquina (a cada 6 horas). Só exibição e o MAC do Wake-on-LAN.</summary>
    public class MachineInventory
    {
        public string Os = "";
        public string OsBuild = "";
        public string Cpu = "";
        public int Cores;
        public long RamMb;
        public string Manufacturer = "";
        public string Model = "";
        public List<InvDisk> Disks = new List<InvDisk>();
        public List<InvNic> Nics = new List<InvNic>();
        public List<InvProgram> Programs = new List<InvProgram>();
        public List<InvCert> Certs = new List<InvCert>();

        public Dictionary<string, object> ToPayload()
        {
            var d = new Dictionary<string, object>();
            d["os"] = Os; d["osBuild"] = OsBuild; d["cpu"] = Cpu; d["cores"] = Cores; d["ramMb"] = RamMb;
            d["manufacturer"] = Manufacturer; d["model"] = Model;
            d["disks"] = Disks.Select(x => (object)new Dictionary<string, object> { { "name", x.Name }, { "totalMb", x.TotalMb }, { "freeMb", x.FreeMb } }).ToList();
            d["nics"] = Nics.Select(x => (object)new Dictionary<string, object> { { "mac", x.Mac }, { "lanIp", x.LanIp }, { "name", x.Name }, { "wireless", x.Wireless } }).ToList();
            d["programs"] = Programs.Select(x => (object)new Dictionary<string, object> { { "name", x.Name }, { "version", x.Version } }).ToList();
            // app 1.12+: certificados digitais (o painel avisa 30 dias antes de vencer)
            d["certs"] = Certs.Select(x => (object)new Dictionary<string, object> {
                { "name", x.Name }, { "doc", x.Doc }, { "notAfter", x.NotAfterUtc.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture) }, { "thumb", x.Thumb } }).ToList();
            return d;
        }
    }

    /// <summary>Lê o inventário desta máquina. Cada parte é independente: o que falhar fica vazio, o resto segue.</summary>
    public static class Inventory
    {
        public const int MaxPrograms = 400;
        public const int MaxCerts = 20;

        public static MachineInventory Collect()
        {
            var inv = new MachineInventory();
            Try(() => ReadOs(inv));
            Try(() => ReadHardware(inv));
            Try(() => { inv.Cores = Environment.ProcessorCount; });
            Try(() => { inv.RamMb = TotalRamMb(); });
            Try(() => { inv.Disks = ReadDisks(); });
            Try(() => { inv.Nics = ReadNics(); });
            Try(() => { inv.Programs = CleanPrograms(ReadPrograms()); });
            Try(() => { inv.Certs = ReadCerts(); });
            return inv;
        }

        static void Try(Action a) { try { a(); } catch (Exception) { } }

        /// <summary>
        /// Nome do Windows. O registro do Windows 11 ainda diz "Windows 10" em ProductName; o que separa os dois é o build
        /// (22000 em diante é Windows 11).
        /// </summary>
        public static string OsName(string productName, int build)
        {
            var name = (productName ?? "").Trim();
            if (build >= 22000 && name.StartsWith("Windows 10", StringComparison.OrdinalIgnoreCase)) name = "Windows 11" + name.Substring(10);
            return name;
        }

        static void ReadOs(MachineInventory inv)
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) { inv.Os = Environment.OSVersion.VersionString; return; }
            using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion"))
            {
                if (k == null) return;
                int build;
                int.TryParse(Convert.ToString(k.GetValue("CurrentBuild") ?? "", CultureInfo.InvariantCulture), out build);
                var display = Convert.ToString(k.GetValue("DisplayVersion") ?? k.GetValue("ReleaseId") ?? "", CultureInfo.InvariantCulture);
                inv.Os = OsName(Convert.ToString(k.GetValue("ProductName") ?? "", CultureInfo.InvariantCulture), build) + (display.Length > 0 ? " " + display : "");
                var ubr = k.GetValue("UBR");
                inv.OsBuild = build > 0 ? build + (ubr is int ? "." + (int)ubr : "") : "";
            }
        }

        static void ReadHardware(MachineInventory inv)
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return;
            using (var k = Registry.LocalMachine.OpenSubKey(@"HARDWARE\DESCRIPTION\System\CentralProcessor\0"))
                if (k != null) inv.Cpu = Convert.ToString(k.GetValue("ProcessorNameString") ?? "", CultureInfo.InvariantCulture).Trim();
            using (var k = Registry.LocalMachine.OpenSubKey(@"HARDWARE\DESCRIPTION\System\BIOS"))
            {
                if (k == null) return;
                inv.Manufacturer = Convert.ToString(k.GetValue("SystemManufacturer") ?? "", CultureInfo.InvariantCulture).Trim();
                inv.Model = Convert.ToString(k.GetValue("SystemProductName") ?? "", CultureInfo.InvariantCulture).Trim();
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        class MemoryStatusEx
        {
            public uint dwLength = (uint)Marshal.SizeOf(typeof(MemoryStatusEx));
            public uint dwMemoryLoad;
            public ulong ullTotalPhys, ullAvailPhys, ullTotalPageFile, ullAvailPageFile, ullTotalVirtual, ullAvailVirtual, ullAvailExtendedVirtual;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool GlobalMemoryStatusEx([In, Out] MemoryStatusEx buffer);

        static long TotalRamMb()
        {
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return 0;
            var m = new MemoryStatusEx();
            return GlobalMemoryStatusEx(m) ? (long)(m.ullTotalPhys / (1024 * 1024)) : 0;
        }

        static List<InvDisk> ReadDisks()
        {
            var list = new List<InvDisk>();
            foreach (var d in DriveInfo.GetDrives())
            {
                try
                {
                    if (d.DriveType != DriveType.Fixed || !d.IsReady || d.TotalSize <= 0) continue;
                    list.Add(new InvDisk { Name = d.Name.TrimEnd('\\', '/'), TotalMb = d.TotalSize / (1024 * 1024), FreeMb = d.TotalFreeSpace / (1024 * 1024) });
                }
                catch (Exception) { }
            }
            return list;
        }

        /// <summary>Placas de rede físicas (com o mesmo filtro das redes locais: sem VPN, máquinas virtuais e loopback).</summary>
        static List<InvNic> ReadNics()
        {
            var list = new List<InvNic>();
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                try
                {
                    if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback || nic.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                    var desc = (nic.Description + " " + nic.Name).ToLowerInvariant();
                    if (desc.Contains("tailscale") || desc.Contains("wintun") || desc.Contains("hyper-v") || desc.Contains("virtualbox") ||
                        desc.Contains("vmware") || desc.Contains("wsl") || desc.Contains("bluetooth") || desc.Contains("virtual")) continue;
                    var mac = NormalizeMac(nic.GetPhysicalAddress().ToString());
                    if (mac.Length == 0 || list.Any(x => x.Mac == mac)) continue;
                    var ip = "";
                    foreach (var ua in nic.GetIPProperties().UnicastAddresses)
                        if (ua.Address.AddressFamily == AddressFamily.InterNetwork) { ip = ua.Address.ToString(); break; }
                    list.Add(new InvNic { Mac = mac, LanIp = ip, Name = nic.Description, Wireless = nic.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 });
                }
                catch (Exception) { }
            }
            return list;
        }

        /// <summary>MAC em AA:BB:CC:DD:EE:FF; vazio para zerado, todo F, multicast ou tamanho errado.</summary>
        public static string NormalizeMac(string raw)
        {
            var hex = new string((raw ?? "").ToUpperInvariant().Where(c => (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F')).ToArray());
            if (hex.Length != 12 || hex == "000000000000" || hex == "FFFFFFFFFFFF") return "";
            if ((Convert.ToInt32(hex.Substring(0, 2), 16) & 1) == 1) return "";
            return string.Join(":", Enumerable.Range(0, 6).Select(i => hex.Substring(i * 2, 2)));
        }

        /// <summary>Os bytes do MAC (para o pacote mágico). Null se o MAC não for válido.</summary>
        public static byte[] MacBytes(string mac)
        {
            var n = NormalizeMac(mac);
            if (n.Length == 0) return null;
            return n.Split(':').Select(x => Convert.ToByte(x, 16)).ToArray();
        }

        /// <summary>Programas das chaves de desinstalação (64 e 32 bits, e os do usuário), sem componentes nem atualizações.</summary>
        static List<InvProgram> ReadPrograms()
        {
            var list = new List<InvProgram>();
            if (Environment.OSVersion.Platform != PlatformID.Win32NT) return list;
            const string path = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
            var roots = new List<RegistryKey>();
            Try(() => roots.Add(RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64)));
            Try(() => roots.Add(RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry32)));
            Try(() => roots.Add(RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Default)));
            foreach (var root in roots)
            {
                try
                {
                    using (var u = root.OpenSubKey(path))
                    {
                        if (u == null) continue;
                        foreach (var sub in u.GetSubKeyNames())
                        {
                            try
                            {
                                using (var k = u.OpenSubKey(sub))
                                {
                                    if (k == null) continue;
                                    var sys = k.GetValue("SystemComponent");
                                    if (sys is int && (int)sys == 1) continue;
                                    if (k.GetValue("ParentKeyName") != null) continue;
                                    list.Add(new InvProgram
                                    {
                                        Name = Convert.ToString(k.GetValue("DisplayName") ?? "", CultureInfo.InvariantCulture),
                                        Version = Convert.ToString(k.GetValue("DisplayVersion") ?? "", CultureInfo.InvariantCulture),
                                    });
                                }
                            }
                            catch (Exception) { }
                        }
                    }
                }
                catch (Exception) { }
                finally { root.Dispose(); }
            }
            return list;
        }

        static readonly Regex CnRe = new Regex(@"(?:^|,\s*)CN=(?:""(?<q>[^""]*)""|(?<v>[^,]*))", RegexOptions.IgnoreCase);
        static readonly Regex DocRe = new Regex(@"^(?<nome>.*?)\s*:\s*(?<doc>\d{14}|\d{11})\s*$");

        /// <summary>
        /// Interpreta um certificado do Windows. Devolve null se não for ICP-Brasil (emissor ou titular citam ICP-Brasil, ou o nome
        /// termina em ":CNPJ"/":CPF", como nos e-CNPJ e e-CPF). Ex.: "CN=PADARIA BOM PAO LTDA:12345678000199, OU=..., O=ICP-Brasil".
        /// </summary>
        public static InvCert ParseIcp(string subject, string issuer, DateTime notAfterUtc, string thumb)
        {
            subject = subject ?? ""; issuer = issuer ?? "";
            var m = CnRe.Match(subject);
            var cn = m.Success ? (m.Groups["q"].Success ? m.Groups["q"].Value : m.Groups["v"].Value).Trim() : "";
            var d = DocRe.Match(cn);
            var icp = issuer.IndexOf("ICP-Brasil", StringComparison.OrdinalIgnoreCase) >= 0 || subject.IndexOf("ICP-Brasil", StringComparison.OrdinalIgnoreCase) >= 0 || d.Success;
            var t = Regex.Replace(thumb ?? "", "[^0-9A-Fa-f]", "").ToUpperInvariant();
            if (!icp || t.Length != 40) return null;
            var name = d.Success ? d.Groups["nome"].Value.Trim() : cn;
            if (name.Length > 120) name = name.Substring(0, 120);
            return new InvCert { Name = name, Doc = d.Success ? d.Groups["doc"].Value : "", NotAfterUtc = notAfterUtc.ToUniversalTime(), Thumb = t };
        }

        /// <summary>Certificados com chave privada nos repositórios "Pessoal" do usuário e da máquina, sem repetir, os que vencem antes primeiro.</summary>
        public static List<InvCert> ReadCerts()
        {
            var list = new List<InvCert>();
            var seen = new HashSet<string>();
            foreach (var loc in new[] { StoreLocation.CurrentUser, StoreLocation.LocalMachine })
            {
                X509Store store = null;
                try
                {
                    store = new X509Store(StoreName.My, loc);
                    store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
                    foreach (var c in store.Certificates)
                    {
                        try
                        {
                            if (!c.HasPrivateKey) continue;
                            var ic = ParseIcp(c.Subject, c.Issuer, c.NotAfter, c.Thumbprint);
                            if (ic != null && seen.Add(ic.Thumb)) list.Add(ic);
                        }
                        catch (Exception) { }
                    }
                }
                catch (Exception) { }
                finally { if (store != null) store.Close(); }
            }
            return list.OrderBy(x => x.NotAfterUtc).Take(MaxCerts).ToList();
        }

        /// <summary>Sem nome vazio, sem repetidos (sem diferenciar maiúsculas), sem "Update for"/"KB", em ordem, no máximo 400.</summary>
        public static List<InvProgram> CleanPrograms(IEnumerable<InvProgram> raw)
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var list = new List<InvProgram>();
            foreach (var p in raw ?? Enumerable.Empty<InvProgram>())
            {
                var name = (p == null ? "" : p.Name ?? "").Trim();
                if (name.Length == 0 || seen.Contains(name)) continue;
                if (name.StartsWith("Update for ", StringComparison.OrdinalIgnoreCase) || name.StartsWith("Security Update for ", StringComparison.OrdinalIgnoreCase)) continue;
                seen.Add(name);
                list.Add(new InvProgram { Name = name.Length > 120 ? name.Substring(0, 120) : name, Version = (p.Version ?? "").Trim() });
            }
            return list.OrderBy(x => x.Name, StringComparer.Create(new CultureInfo("pt-BR"), true)).Take(MaxPrograms).ToList();
        }
    }
}
