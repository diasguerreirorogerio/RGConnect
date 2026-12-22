using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

namespace RGConnectTray
{
    /// <summary>Um periférico visto agora: impressora, porta COM (pinpad, balança) ou aparelho USB.</summary>
    public class Peripheral
    {
        public string Kind = "";   // impressora, porta_com, usb
        public string Key = "";    // estável entre leituras: "impressora:Nome", "com:COM3", "usb:VID_xxxx&PID_yyyy\serial"
        public string Name = "";
        public bool Ok = true;     // impressora: false quando o Windows marca como offline

        public Dictionary<string, object> ToPayload()
        {
            return new Dictionary<string, object> { { "kind", Kind }, { "key", Key }, { "name", Name }, { "ok", Ok } };
        }
    }

    /// <summary>
    /// Periféricos do caixa (app 1.21): só leitura, sem administrador. O app manda ao painel a lista do que está ligado agora (a cada
    /// 30 minutos, ou a cada 2 minutos numa máquina com algum aparelho vigiado); o painel avisa quando um aparelho marcado some por mais
    /// de 5 minutos e quando volta. Autodeclarado: só exibe e avisa.
    /// </summary>
    public static class Peripherals
    {
        public const int MaxDevices = 100;
        public const int DefaultMinutes = 30;
        public const int WatchedSeconds = 120;

        /// <summary>Campo "peripherals" da consulta de cada minuto: 0 nada especial, 1 máquina vigiada (a cada 2 min), 2 mandar agora.</summary>
        public static int Mode(Dictionary<string, object> d)
        {
            var n = Json.Long(d, "peripherals");
            return n == 1 || n == 2 ? (int)n : 0;
        }

        static string Clean(string s, int max)
        {
            var t = new string((s ?? "").Where(ch => !char.IsControl(ch)).ToArray()).Trim();
            return t.Length > max ? t.Substring(0, max) : t;
        }

        /// <summary>Monta a lista a partir do que foi lido (separado da leitura para testar no Linux): sem repetidos, nomes limpos, no máximo 100.</summary>
        public static List<Peripheral> Build(IEnumerable<KeyValuePair<string, bool>> printers, IEnumerable<string> comPorts, IEnumerable<KeyValuePair<string, string>> usb)
        {
            var list = new List<Peripheral>();
            var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Action<Peripheral> add = p => { if (p.Key.Length > 0 && list.Count < MaxDevices && keys.Add(p.Key)) list.Add(p); };
            foreach (var pr in printers ?? Enumerable.Empty<KeyValuePair<string, bool>>())
            {
                var n = Clean(pr.Key, 120);
                if (n.Length > 0) add(new Peripheral { Kind = "impressora", Key = "impressora:" + n, Name = n, Ok = pr.Value });
            }
            foreach (var c in (comPorts ?? Enumerable.Empty<string>()).OrderBy(x => x, StringComparer.OrdinalIgnoreCase))
            {
                var n = Clean(c, 20).ToUpperInvariant();
                if (System.Text.RegularExpressions.Regex.IsMatch(n, @"^COM\d{1,3}$")) add(new Peripheral { Kind = "porta_com", Key = "com:" + n, Name = n });
            }
            foreach (var u in usb ?? Enumerable.Empty<KeyValuePair<string, string>>())
            {
                var id = Clean(u.Key, 200);
                // hubs e o controlador raiz não são aparelhos do caixa
                if (id.Length == 0 || id.StartsWith("USB\\ROOT_HUB", StringComparison.OrdinalIgnoreCase)) continue;
                var name = Clean(u.Value, 120);
                if (name.IndexOf("hub", StringComparison.OrdinalIgnoreCase) >= 0 && name.IndexOf("usb", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                add(new Peripheral { Kind = "usb", Key = "usb:" + id, Name = name.Length > 0 ? name : id });
            }
            return list;
        }

        /// <summary>Lê o que está ligado agora (só no Windows; no Linux volta vazio). Cada parte é independente.</summary>
        public static List<Peripheral> Collect()
        {
            var printers = new List<KeyValuePair<string, bool>>();
            var com = new List<string>();
            var usb = new List<KeyValuePair<string, string>>();
            try { printers = ReadPrinters(); } catch (Exception) { }
            try { com = System.IO.Ports.SerialPort.GetPortNames().ToList(); } catch (Exception) { }
            try { usb = ReadUsb(); } catch (Exception) { }
            return Build(printers, com, usb);
        }

        // ---------- impressoras (winspool, nível 2: nome, atributos e situação) ----------

        const uint PRINTER_ENUM_LOCAL = 0x2, PRINTER_ENUM_CONNECTIONS = 0x4;
        const uint PRINTER_ATTRIBUTE_WORK_OFFLINE = 0x400;
        const uint PRINTER_STATUS_OFFLINE = 0x80, PRINTER_STATUS_NOT_AVAILABLE = 0x1000;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct PRINTER_INFO_2
        {
            public string pServerName, pPrinterName, pShareName, pPortName, pDriverName, pComment, pLocation;
            public IntPtr pDevMode;
            public string pSepFile, pPrintProcessor, pDatatype, pParameters;
            public IntPtr pSecurityDescriptor;
            public uint Attributes, Priority, DefaultPriority, StartTime, UntilTime, Status, cJobs, AveragePPM;
        }

        [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool EnumPrinters(uint flags, string name, uint level, IntPtr buf, uint cbBuf, out uint needed, out uint returned);

        static List<KeyValuePair<string, bool>> ReadPrinters()
        {
            var list = new List<KeyValuePair<string, bool>>();
            uint needed, returned;
            EnumPrinters(PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS, null, 2, IntPtr.Zero, 0, out needed, out returned);
            if (needed == 0) return list;
            var buf = Marshal.AllocHGlobal((int)needed);
            try
            {
                if (!EnumPrinters(PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS, null, 2, buf, needed, out needed, out returned)) return list;
                var size = Marshal.SizeOf(typeof(PRINTER_INFO_2));
                for (int i = 0; i < returned; i++)
                {
                    var pi = (PRINTER_INFO_2)Marshal.PtrToStructure(new IntPtr(buf.ToInt64() + i * size), typeof(PRINTER_INFO_2));
                    var ok = (pi.Attributes & PRINTER_ATTRIBUTE_WORK_OFFLINE) == 0 && (pi.Status & (PRINTER_STATUS_OFFLINE | PRINTER_STATUS_NOT_AVAILABLE)) == 0;
                    list.Add(new KeyValuePair<string, bool>(pi.pPrinterName ?? "", ok));
                }
            }
            finally { Marshal.FreeHGlobal(buf); }
            return list;
        }

        // ---------- aparelhos USB presentes (SetupAPI) ----------

        const uint DIGCF_PRESENT = 0x2, DIGCF_ALLCLASSES = 0x4;
        const uint SPDRP_DEVICEDESC = 0x0, SPDRP_FRIENDLYNAME = 0xC;

        [StructLayout(LayoutKind.Sequential)]
        struct SP_DEVINFO_DATA { public uint cbSize; public Guid ClassGuid; public uint DevInst; public IntPtr Reserved; }

        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr SetupDiGetClassDevs(IntPtr classGuid, string enumerator, IntPtr hwnd, uint flags);
        [DllImport("setupapi.dll", SetLastError = true)]
        static extern bool SetupDiEnumDeviceInfo(IntPtr set, uint index, ref SP_DEVINFO_DATA data);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool SetupDiGetDeviceRegistryProperty(IntPtr set, ref SP_DEVINFO_DATA data, uint prop, out uint regType, byte[] buf, uint size, out uint required);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool SetupDiGetDeviceInstanceId(IntPtr set, ref SP_DEVINFO_DATA data, StringBuilder id, int size, out int required);
        [DllImport("setupapi.dll", SetLastError = true)]
        static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);

        static List<KeyValuePair<string, string>> ReadUsb()
        {
            var list = new List<KeyValuePair<string, string>>();
            var set = SetupDiGetClassDevs(IntPtr.Zero, "USB", IntPtr.Zero, DIGCF_PRESENT | DIGCF_ALLCLASSES);
            if (set == IntPtr.Zero || set == new IntPtr(-1)) return list;
            try
            {
                for (uint i = 0; i < 500; i++)
                {
                    var d = new SP_DEVINFO_DATA { cbSize = (uint)Marshal.SizeOf(typeof(SP_DEVINFO_DATA)) };
                    if (!SetupDiEnumDeviceInfo(set, i, ref d)) break;
                    var id = new StringBuilder(400);
                    int req;
                    if (!SetupDiGetDeviceInstanceId(set, ref d, id, id.Capacity, out req)) continue;
                    var name = Prop(set, ref d, SPDRP_FRIENDLYNAME);
                    if (name.Length == 0) name = Prop(set, ref d, SPDRP_DEVICEDESC);
                    list.Add(new KeyValuePair<string, string>(id.ToString(), name));
                }
            }
            finally { SetupDiDestroyDeviceInfoList(set); }
            return list;
        }

        static string Prop(IntPtr set, ref SP_DEVINFO_DATA d, uint prop)
        {
            var buf = new byte[1024];
            uint type, req;
            if (!SetupDiGetDeviceRegistryProperty(set, ref d, prop, out type, buf, (uint)buf.Length, out req)) return "";
            return Encoding.Unicode.GetString(buf, 0, (int)Math.Min(req, (uint)buf.Length)).TrimEnd('\0');
        }
    }
}
