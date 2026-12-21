using System;
using System.Collections.Generic;

namespace RGConnectTray
{
    /// <summary>Pedido de reinício que veio do painel (app 1.15+).</summary>
    public class RebootOrder
    {
        public long Id;
        public string By = "";
        public int Seconds = 300;
        public bool CanPostpone;
    }

    /// <summary>
    /// Reiniciar pelo painel: a parte sem janelas, para ser testada no Linux. A janela (RebootForm) conta 5 minutos, deixa adiar uma
    /// vez por 15 minutos e, no fim, avisa o painel e manda o Windows reiniciar ("shutdown /r", que não precisa de administrador).
    /// </summary>
    public static class Reboot
    {
        public const string ShutdownArgs = "/r /t 15 /d p:0:0 /c \"RGConnect: reinicio pedido pelo suporte.\"";

        public static RebootOrder Parse(Dictionary<string, object> d)
        {
            var o = Json.Obj(d, "reboot");
            if (o == null) return null;
            var r = new RebootOrder { Id = Json.Long(o, "id"), By = Json.Str(o, "by"), CanPostpone = Json.Bool(o, "canPostpone") };
            var s = Json.Long(o, "seconds");
            if (s >= 30 && s <= 3600) r.Seconds = (int)s;
            return r.Id > 0 ? r : null;
        }

        /// <summary>Contagem no formato m:ss.</summary>
        public static string Countdown(int seconds)
        {
            if (seconds < 0) seconds = 0;
            return (seconds / 60) + ":" + (seconds % 60).ToString("00");
        }

        public static string Message(RebootOrder o)
        {
            var quem = string.IsNullOrEmpty(o.By) ? "O suporte" : "O suporte (" + o.By + ")";
            return quem + " vai reiniciar este computador. Salve o que estiver fazendo e feche os programas.";
        }

        /// <summary>Manda o Windows reiniciar em 15 segundos. Devolve false se o comando falhou.</summary>
        public static bool Run()
        {
            try
            {
                var psi = new System.Diagnostics.ProcessStartInfo("shutdown.exe", ShutdownArgs) { UseShellExecute = false, CreateNoWindow = true };
                using (var p = System.Diagnostics.Process.Start(psi)) { p.WaitForExit(10000); return p.ExitCode == 0; }
            }
            catch (Exception) { return false; }
        }
    }
}
