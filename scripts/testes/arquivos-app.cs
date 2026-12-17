// Ajudante dos testes de scripts/rgconnect-arquivos.py: usa o código de verdade do app Windows (FileTransfer.cs) para
// mandar um arquivo para o serviço da VPS e para receber um arquivo mandado por ele.
//   mono arquivos-app.exe enviar HOST PORTA ARQUIVO
//   mono arquivos-app.exe receber IP PORTA PASTA      (espera um arquivo, até 30 s)
using System;
using System.Net;
using System.Threading;
using RGConnectTray;

static class ArquivosApp
{
    static int Main(string[] a)
    {
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        if (a.Length == 4 && a[0] == "enviar")
        {
            try { Console.WriteLine("DONE " + FileTransfer.Send(a[1], int.Parse(a[2]), a[3], "PC-SUPORTE", null)); return 0; }
            catch (TransferException e) { Console.WriteLine("ERRO " + e.Message); return 1; }
        }
        if (a.Length == 4 && a[0] == "receber")
        {
            var pronto = new ManualResetEvent(false);
            string salvo = null;
            var r = new FileReceiver(IPAddress.Parse(a[1]), int.Parse(a[2]), a[3], ip => null,
                (h, path) => { salvo = path + " de " + h.From; pronto.Set(); }, null);
            r.Start();
            Console.WriteLine("ESCUTANDO");
            var ok = pronto.WaitOne(30000);
            r.Stop();
            Console.WriteLine(ok ? "RECEBIDO " + salvo : "NADA");
            return ok ? 0 : 1;
        }
        Console.WriteLine("uso: enviar HOST PORTA ARQUIVO | receber IP PORTA PASTA");
        return 2;
    }
}
