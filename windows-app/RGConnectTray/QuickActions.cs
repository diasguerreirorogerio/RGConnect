using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace RGConnectTray
{
    /// <summary>Ação rápida pedida pelo painel (app 1.18+): limpar a fila de impressão ou reiniciar um serviço cadastrado na rede.</summary>
    public class QuickOrder
    {
        public long Id;
        public string Action = "";     // "fila_impressao" ou "servico"
        public string Service = "";
        public string By = "";
        public List<string> Services = new List<string>();   // serviços cadastrados na rede (para preparar a tarefa)
    }

    public class QuickResult
    {
        public string Status = "falhou";   // "feito", "falhou" ou "sem_preparo" (como o painel espera)
        public string Detail = "";
    }

    /// <summary>
    /// Ações rápidas do suporte. O app roda sem administrador, então na primeira vez alguém na loja aceita o aviso de administrador do
    /// Windows (UAC) uma vez e o app cria, em %ProgramData%\RGConnect (só administradores e o sistema gravam), um script fixo, a lista
    /// dos serviços permitidos e uma tarefa do Windows que roda o script como SYSTEM a cada minuto, só quando há pedido.
    ///
    /// O script só sabe duas coisas: limpar a fila de impressão (serviço Spooler) e reiniciar um serviço da lista gravada no preparo.
    /// O pedido é um arquivo com "acao=" e "servico="; nada do pedido é executado. O resultado vai para uma pasta onde o usuário só lê
    /// (para ninguém trocar o arquivo de resultado por um atalho que faça o SYSTEM gravar em outro lugar).
    /// Limite: qualquer programa do usuário da máquina pode pedir uma dessas ações (as mesmas que o suporte pede).
    /// </summary>
    public static class QuickActions
    {
        public const string TaskName = @"RGConnect\Acoes Rapidas";
        public const int MaxServices = 10;
        static readonly Regex ServiceRe = new Regex(@"^[A-Za-z0-9_$][A-Za-z0-9 _.$-]{0,79}$");

        public static string BaseDir { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RGConnect"); } }
        public static string Dir { get { return Path.Combine(BaseDir, "acoes"); } }
        public static string RequestsDir { get { return Path.Combine(Dir, "pedidos"); } }
        public static string ResultsDir { get { return Path.Combine(Dir, "resultados"); } }
        public static string ScriptPath { get { return Path.Combine(Dir, "acoes.ps1"); } }
        public static string AllowPath { get { return Path.Combine(Dir, "permitidos.txt"); } }

        public static bool ValidService(string s) { return !string.IsNullOrEmpty(s) && ServiceRe.IsMatch(s); }

        public static QuickOrder Parse(Dictionary<string, object> d)
        {
            var o = Json.Obj(d, "action");
            if (o == null) return null;
            var r = new QuickOrder { Id = Json.Long(o, "id"), Action = Json.Str(o, "action") ?? "", Service = (Json.Str(o, "service") ?? "").Trim(), By = Consent.Clean(Json.Str(o, "by"), 80) };
            if (r.Id <= 0) return null;
            if (r.Action != "fila_impressao" && r.Action != "servico") return null;
            if (r.Action == "servico" && !ValidService(r.Service)) return null;
            if (r.Action == "fila_impressao") r.Service = "";
            var list = Json.StrList(o, "services");
            if (list != null)
                foreach (var x in list)
                {
                    var s = (x ?? "").Trim();
                    if (ValidService(s) && !r.Services.Any(y => string.Equals(y, s, StringComparison.OrdinalIgnoreCase)) && r.Services.Count < MaxServices) r.Services.Add(s);
                }
            return r;
        }

        /// <summary>Lê a lista de serviços gravada no preparo (uma por linha; ignora o que não for nome de serviço).</summary>
        public static List<string> ParseAllowed(string text)
        {
            return (text ?? "").Split('\n').Select(l => l.Trim()).Where(ValidService).Take(MaxServices).ToList();
        }

        /// <summary>Precisa preparar (UAC)? Sim se o script não existe ou se o serviço pedido não está na lista preparada.</summary>
        public static bool NeedsPrepare(QuickOrder o, bool scriptExists, List<string> allowed)
        {
            if (!scriptExists) return true;
            return o.Action == "servico" && !allowed.Any(a => string.Equals(a, o.Service, StringComparison.OrdinalIgnoreCase));
        }

        public static bool NeedsPrepare(QuickOrder o)
        {
            List<string> allowed;
            try { allowed = File.Exists(AllowPath) ? ParseAllowed(File.ReadAllText(AllowPath)) : new List<string>(); }
            catch (Exception) { allowed = new List<string>(); }
            return NeedsPrepare(o, File.Exists(ScriptPath) && TaskExists(), allowed);
        }

        /// <summary>Conteúdo do arquivo de pedido. Só "acao=" e "servico=" (o script não executa nada disto).</summary>
        public static string RequestText(QuickOrder o)
        {
            return o.Action == "servico" ? "acao=servico\r\nservico=" + o.Service + "\r\n" : "acao=fila\r\n";
        }

        /// <summary>Lê o arquivo de resultado do script: "ok ...", "erro ..." ou "sem_preparo ...".</summary>
        public static QuickResult ParseResult(string text)
        {
            var t = Consent.Clean((text ?? "").TrimStart('\uFEFF'), 300);
            if (t.StartsWith("ok", StringComparison.Ordinal)) return new QuickResult { Status = "feito", Detail = t.Substring(2).Trim() };
            if (t.StartsWith("sem_preparo", StringComparison.Ordinal)) return new QuickResult { Status = "sem_preparo", Detail = t.Substring(11).Trim() };
            if (t.StartsWith("erro", StringComparison.Ordinal)) return new QuickResult { Status = "falhou", Detail = t.Substring(4).Trim() };
            return new QuickResult { Status = "falhou", Detail = "resposta inesperada da tarefa" };
        }

        public static string Question(QuickOrder o)
        {
            var quem = string.IsNullOrEmpty(o.By) ? "O suporte" : "O suporte (" + o.By + ")";
            return quem + " quer usar as ações rápidas neste computador (limpar a fila de impressão e reiniciar serviços cadastrados). " +
                   "Para isso, o Windows vai pedir a permissão de administrador uma vez. Preparar agora?";
        }

        /// <summary>O script que a tarefa roda como SYSTEM. Fixo: não leva nada do painel nem do pedido.</summary>
        public const string Script =
"# RGConnect: ações rápidas do suporte. Roda como SYSTEM pela tarefa \"RGConnect\\Acoes Rapidas\", a cada minuto, só quando há pedido.\r\n" +
"# Só faz duas coisas: limpar a fila de impressão e reiniciar um serviço da lista permitidos.txt (gravada no preparo, com o aviso\r\n" +
"# de administrador). Nada do pedido é executado. Gerado pelo app RGConnect; para desfazer: schtasks /delete /tn \"RGConnect\\Acoes Rapidas\" /f\r\n" +
"$ErrorActionPreference = 'Stop'\r\n" +
"$base = Split-Path -Parent $MyInvocation.MyCommand.Path\r\n" +
"$pedidos = Join-Path $base 'pedidos'\r\n" +
"$resultados = Join-Path $base 'resultados'\r\n" +
"$re = '^[A-Za-z0-9_$][A-Za-z0-9 _.$-]{0,79}$'\r\n" +
"$permitidos = @(Get-Content -LiteralPath (Join-Path $base 'permitidos.txt') -ErrorAction SilentlyContinue | ForEach-Object { $_.Trim() } | Where-Object { $_ -match $re })\r\n" +
"Get-ChildItem -LiteralPath $resultados -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } | Remove-Item -Force -ErrorAction SilentlyContinue\r\n" +
"foreach ($f in @(Get-ChildItem -LiteralPath $pedidos -Filter 'pedido-*.txt' -File -ErrorAction SilentlyContinue | Select-Object -First 5)) {\r\n" +
"  $id = $f.BaseName.Substring(7)\r\n" +
"  $atalho = ($f.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0\r\n" +
"  if ($atalho -or $id -notmatch '^[0-9]{1,12}$' -or $f.Length -gt 1024) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue; continue }\r\n" +
"  $res = 'erro pedido inválido'\r\n" +
"  try {\r\n" +
"    $linhas = @(Get-Content -LiteralPath $f.FullName -TotalCount 5)\r\n" +
"    Remove-Item -LiteralPath $f.FullName -Force\r\n" +
"    $acao = ''; $servico = ''\r\n" +
"    foreach ($l in $linhas) { if ($l -like 'acao=*') { $acao = $l.Substring(5).Trim() } elseif ($l -like 'servico=*') { $servico = $l.Substring(8).Trim() } }\r\n" +
"    if ($acao -eq 'fila') {\r\n" +
"      Stop-Service -Name 'Spooler' -Force\r\n" +
"      $n = @(Get-ChildItem -LiteralPath (Join-Path $env:SystemRoot 'System32\\spool\\PRINTERS') -File -ErrorAction SilentlyContinue).Count\r\n" +
"      Get-ChildItem -LiteralPath (Join-Path $env:SystemRoot 'System32\\spool\\PRINTERS') -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue\r\n" +
"      Start-Service -Name 'Spooler'\r\n" +
"      $res = 'ok fila de impressão limpa (' + $n + ' arquivos), Spooler ' + (Get-Service -Name 'Spooler').Status\r\n" +
"    } elseif ($acao -eq 'servico') {\r\n" +
"      $ok = @($permitidos | Where-Object { $_ -ieq $servico }) | Select-Object -First 1\r\n" +
"      if (-not $ok -or $servico -notmatch $re) { $res = 'sem_preparo serviço fora da lista preparada nesta máquina' }\r\n" +
"      else {\r\n" +
"        $s = Get-Service -Name $ok\r\n" +
"        if ($s.Status -eq 'Running') { Restart-Service -Name $ok -Force } else { Start-Service -Name $ok }\r\n" +
"        $res = 'ok serviço ' + $ok + ' reiniciado, ' + (Get-Service -Name $ok).Status\r\n" +
"      }\r\n" +
"    }\r\n" +
"  } catch { $res = 'erro ' + $_.Exception.Message }\r\n" +
"  Set-Content -LiteralPath (Join-Path $resultados ('resultado-' + $id + '.txt')) -Value $res -Encoding UTF8\r\n" +
"}\r\n";

        /// <summary>Linha de comando da tarefa: só abre o PowerShell quando há pedido.</summary>
        public static string TaskArguments()
        {
            return "/c if exist \"" + Path.Combine(RequestsDir, "pedido-*.txt") + "\" powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + ScriptPath + "\"";
        }

        static string Xml(string s) { return System.Security.SecurityElement.Escape(s); }

        /// <summary>Definição da tarefa (XML do Agendador): SYSTEM, a cada minuto, sem parar na bateria, no máximo 10 minutos.</summary>
        public static string TaskXml(DateTime start)
        {
            return "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\n" +
"<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\r\n" +
"  <RegistrationInfo><Description>RGConnect: ações rápidas do suporte (fila de impressão e serviços cadastrados).</Description></RegistrationInfo>\r\n" +
"  <Triggers><TimeTrigger><StartBoundary>" + start.ToString("yyyy-MM-ddTHH:mm:ss") + "</StartBoundary><Enabled>true</Enabled>" +
"<Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></TimeTrigger></Triggers>\r\n" +
"  <Principals><Principal id=\"Author\"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>\r\n" +
"  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>" +
"<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT10M</ExecutionTimeLimit><Hidden>true</Hidden>" +
"<StartWhenAvailable>true</StartWhenAvailable><Enabled>true</Enabled></Settings>\r\n" +
"  <Actions Context=\"Author\"><Exec><Command>cmd.exe</Command><Arguments>" + Xml(TaskArguments()) + "</Arguments></Exec></Actions>\r\n" +
"</Task>\r\n";
        }

        static int Run(string exe, string args)
        {
            var psi = new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            using (var p = Process.Start(psi))
            {
                p.StandardOutput.ReadToEnd();
                p.StandardError.ReadToEnd();
                p.WaitForExit(60000);
                return p.HasExited ? p.ExitCode : -1;
            }
        }

        static string Sys(string exe) { return Path.Combine(Environment.SystemDirectory, exe); }

        public static bool TaskExists()
        {
            try { return Run(Sys("schtasks.exe"), "/query /tn \"" + TaskName + "\"") == 0; } catch (Exception) { return false; }
        }

        /// <summary>
        /// Roda como administrador (o app se chama com --preparar-acoes depois do UAC). Protege a pasta (dono Administradores, só
        /// administradores e SYSTEM gravam, usuários leem; a pasta de pedidos o usuário grava), grava o script e a lista e cria a tarefa.
        /// Devolve 0 se deu certo.
        /// </summary>
        public static int PrepareElevated(string servicesCsv)
        {
            try
            {
                var services = (servicesCsv ?? "").Split(',').Select(s => s.Trim()).Where(ValidService).Distinct(StringComparer.OrdinalIgnoreCase).Take(MaxServices).ToList();
                // A pasta pode ter sido criada antes por um usuário comum (ou ser um atalho para outro lugar): nesse caso ela é tirada do
                // caminho (renomeada, nunca seguida nem apagada) e uma nova é criada. As permissões são aplicadas pasta por pasta, sem
                // descer recursivamente, para nunca seguir um atalho deixado na pasta de pedidos.
                if ((Directory.Exists(BaseDir) || File.Exists(BaseDir)) && (IsLink(BaseDir) || !Directory.Exists(BaseDir) || !OwnedByAdmins(BaseDir))) MoveAside(BaseDir);
                Directory.CreateDirectory(BaseDir);
                if (!Lock(BaseDir)) return 2;
                foreach (var d in new[] { Dir, ResultsDir, RequestsDir })
                {
                    if ((Directory.Exists(d) || File.Exists(d)) && (IsLink(d) || !Directory.Exists(d) || !OwnedByAdmins(d))) MoveAside(d);
                    Directory.CreateDirectory(d);
                    if (!Lock(d)) return 3;
                }
                if (Run(Sys("icacls.exe"), "\"" + RequestsDir + "\" /grant *S-1-5-32-545:(OI)(CI)M /C /Q") != 0) return 5;
                // apagar antes de gravar: gravar por cima de um link escreveria no arquivo de destino
                foreach (var f in new[] { ScriptPath, AllowPath, Path.Combine(Dir, "tarefa.xml") })
                {
                    if (Directory.Exists(f)) MoveAside(f);
                    else if (File.Exists(f)) File.Delete(f);
                }
                File.WriteAllText(ScriptPath, Script, new UTF8Encoding(true));
                File.WriteAllText(AllowPath, string.Join("\r\n", services) + "\r\n", new UTF8Encoding(false));
                var xml = Path.Combine(Dir, "tarefa.xml");
                File.WriteAllText(xml, TaskXml(DateTime.Now.AddMinutes(-1)), Encoding.Unicode);
                var rc = Run(Sys("schtasks.exe"), "/create /tn \"" + TaskName + "\" /xml \"" + xml + "\" /f");
                try { File.Delete(xml); } catch (Exception) { }
                return rc == 0 ? 0 : 6;
            }
            catch (Exception) { return 9; }
        }

        /// <summary>Dono Administradores; só administradores e SYSTEM gravam; o grupo Usuários lê. Só esta pasta (sem /T).</summary>
        static bool Lock(string dir)
        {
            var icacls = Sys("icacls.exe");
            return Run(icacls, "\"" + dir + "\" /setowner *S-1-5-32-544 /C /Q") == 0
                && Run(icacls, "\"" + dir + "\" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-32-545:(OI)(CI)RX /C /Q") == 0;
        }

        static bool OwnedByAdmins(string dir)
        {
            try
            {
                var owner = Directory.GetAccessControl(dir).GetOwner(typeof(System.Security.Principal.SecurityIdentifier)) as System.Security.Principal.SecurityIdentifier;
                return owner != null && (owner.IsWellKnown(System.Security.Principal.WellKnownSidType.BuiltinAdministratorsSid) || owner.IsWellKnown(System.Security.Principal.WellKnownSidType.LocalSystemSid));
            }
            catch (Exception) { return false; }
        }

        static void MoveAside(string p)
        {
            var dest = p + ".antigo-" + DateTime.Now.Ticks;
            if (Directory.Exists(p)) Directory.Move(p, dest); else File.Move(p, dest);
        }

        static bool IsLink(string path)
        {
            try { return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0; } catch (Exception) { return false; }
        }

        /// <summary>Pede o UAC e roda o preparo. true se deu certo; false se a pessoa recusou ou falhou.</summary>
        public static bool Prepare(List<string> services)
        {
            try
            {
                var csv = string.Join(",", services.Where(ValidService));
                var psi = new ProcessStartInfo(System.Windows.Forms.Application.ExecutablePath, "--preparar-acoes \"" + csv + "\"") { UseShellExecute = true, Verb = "runas" };
                using (var p = Process.Start(psi))
                {
                    p.WaitForExit(120000);
                    return p.HasExited && p.ExitCode == 0;
                }
            }
            catch (Exception) { return false; }   // UAC recusado (Win32Exception 1223)
        }

        /// <summary>Deixa o pedido para a tarefa e espera o resultado (a tarefa roda a cada minuto). Até 150 segundos.</summary>
        public static QuickResult Submit(QuickOrder o)
        {
            var req = Path.Combine(RequestsDir, "pedido-" + o.Id + ".txt");
            var res = Path.Combine(ResultsDir, "resultado-" + o.Id + ".txt");
            try
            {
                File.WriteAllText(req + ".tmp", RequestText(o), new UTF8Encoding(false));
                if (File.Exists(req)) File.Delete(req);
                File.Move(req + ".tmp", req);
            }
            catch (Exception e) { return new QuickResult { Status = "falhou", Detail = "não consegui deixar o pedido para a tarefa (" + e.GetType().Name + ")" }; }
            var fim = DateTime.UtcNow.AddSeconds(150);
            while (DateTime.UtcNow < fim)
            {
                Thread.Sleep(3000);
                try { if (File.Exists(res)) return ParseResult(File.ReadAllText(res)); } catch (Exception) { }
            }
            try { File.Delete(req); } catch (Exception) { }
            return new QuickResult { Status = "falhou", Detail = "a tarefa do Windows não respondeu em 2 minutos" };
        }
    }
}
