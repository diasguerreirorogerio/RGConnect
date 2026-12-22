using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace RGConnectTray
{
    /// <summary>Controla o ícone da bandeja, a janela principal e as ações.</summary>
    public class TrayContext : ApplicationContext
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string RunName = "RGConnect";

        readonly AppConfig cfg;
        readonly NotifyIcon tray;
        readonly MainForm main;
        readonly System.Windows.Forms.Timer timer;
        readonly ToolStripMenuItem miToggle = new ToolStripMenuItem("Ligar");
        readonly ToolStripMenuItem miState = new ToolStripMenuItem("RGConnect") { Enabled = false };
        readonly ToolStripMenuItem miUpdate = new ToolStripMenuItem("Atualizar o RGConnect") { Visible = false };
        readonly ToolStripMenuItem miMigrate = new ToolStripMenuItem("Mover para o servidor novo...") { Visible = false };
        readonly System.Windows.Forms.Timer updateTimer = new System.Windows.Forms.Timer { Interval = 6 * 3600 * 1000 };
        UpdateInfo availableUpdate;
        bool balloonIsUpdate;
        bool balloonIsDiag;
        Action balloonAction;                  // ação de um aviso da bandeja (religar, consertar o serviço)
        readonly ToolStripMenuItem miPeers = new ToolStripMenuItem("Máquinas") { Visible = false };
        // navegar pela internet de uma loja: aviso na loja e menu no suporte
        readonly ToolStripMenuItem miExitStore = new ToolStripMenuItem("") { Visible = false };
        readonly ToolStripMenuItem miExitUse = new ToolStripMenuItem("Navegar pela internet de uma loja") { Visible = false };
        readonly ToolStripMenuItem miPgPassword = new ToolStripMenuItem("Senha do backup do banco...") { Visible = false };
        DateTime? exitUntil;                 // até quando o suporte pode usar a internet desta máquina (o painel diz a cada minuto)
        bool exitAdvertising;                // este app ligou o anúncio de saída
        bool exitCleanupDone;                // ao abrir, desliga um anúncio que tenha ficado de antes (uma vez)
        DateTime? exitPromptFor;             // liberação para a qual já pedimos o clique (para não repetir o aviso)
        int exitBusy;
        DateTime nextExitClearUtc = DateTime.MinValue;
        readonly ConnTracker connTracker = new ConnTracker();
        readonly ReconnectPolicy reconnect = new ReconnectPolicy();
        Dictionary<string, PingResult> latencies = new Dictionary<string, PingResult>();   // IP -> última medida
        DateTime nextPingUtc = DateTime.MinValue;
        DateTime nextSessionsUtc = DateTime.UtcNow.AddMinutes(15);
        DateTime nextInventoryUtc = DateTime.MinValue;     // inventário: 2 minutos depois de conectar, depois a cada 6 horas
        DateTime nextWakePollUtc = DateTime.MinValue;      // Wake-on-LAN: pergunta ao painel a cada minuto
        int inventoryReporting;
        DateTime nextMetricsUtc = DateTime.MinValue;       // CPU, memória e tempo ligado: a cada 5 minutos
        CpuSample? cpuPrev;
        DateTime nextNetcheckUtc = DateTime.MinValue;      // qualidade da conexão: a cada 15 minutos, junto com as métricas
        int speedTesting;                                    // 1 = teste de velocidade em andamento
        int metricsReporting;
        DateTime nextEventsUtc = DateTime.UtcNow.AddMinutes(3);   // erros do Windows: 3 minutos depois de abrir, depois a cada 15
        DateTime eventsSinceUtc = DateTime.UtcNow - WinEvents.FirstLookBack;
        int eventsReporting;
        DateTime nextPeripheralsUtc = DateTime.UtcNow.AddMinutes(2);   // periféricos: a cada 30 min, ou 2 min se a máquina tem aparelho vigiado
        bool peripheralsWatched;
        int peripheralsReporting;
        FileReceiver receiver;                             // recebe arquivos do suporte (se ligado nas Configurações)
        string receiverIp = "";
        int sendingFiles;
        int wakePolling;
        int installing;   // uma instalação por vez (app 1.23)
        // backup do banco desta máquina (app 1.24): configuração vinda do painel, se já pedimos a senha nesta sessão e se está rodando
        PgBackupConfig pgBackup;
        bool pgAsked;
        int pgRunning;
        PgPasswordForm pgForm;
        readonly HashSet<long> wakeDone = new HashSet<long>();   // pedidos de ligar já atendidos por esta máquina
        readonly HashSet<long> messagesShown = new HashSet<long>();   // mensagens do suporte já mostradas
        int helpSending;
        ChatForm chatForm;                                 // janela da conversa com o suporte (uma só)
        int pinging;
        int sessionsReporting;
        int reconnecting;
        System.Drawing.Image dotOn, dotOff;
        DiagnosticsForm diagForm;
        int diagRunning;
        string diagNotifiedSig = "";          // problemas que já foram avisados na bandeja (para não repetir o aviso)
        readonly System.Windows.Forms.Timer diagTimer = new System.Windows.Forms.Timer { Interval = 60 * 60 * 1000 };
        bool wasConnected;
        readonly Dictionary<IconState, System.Drawing.Icon> icons = new Dictionary<IconState, System.Drawing.Icon>();
        readonly SynchronizationContext ui;

        Status current = new Status();
        Dictionary<string, bool> lastOnline;   // id -> online, para avisos
        int refreshing;
        int reporting;
        long nextReportTicks;                  // quando informar a versão ao painel de novo (UTC)
        bool busy;
        string pendingInvite;

        public TrayContext(bool startMinimized, string invite, bool justUpdated)
        {
            cfg = AppConfig.Load();
            foreach (IconState s in Enum.GetValues(typeof(IconState))) icons[s] = Icons.TrayIcon(s);

            main = new MainForm();
            main.JoinRequested += (s, e) => Join(null);
            main.ToggleRequested += (s, e) => Toggle();
            main.LeaveRequested += (s, e) => Leave();
            main.PanelRequested += (s, e) => OpenPanel();
            main.SettingsRequested += (s, e) => Settings();
            main.ExitRequested += (s, e) => ExitApp();
            main.RefreshRequested += (s, e) => Refresh();
            main.ShareLanRequested += (s, e) => ShareLan();
            main.DiagnosticsRequested += (s, e) => ShowDiagnostics();
            main.MigrateRequested += (s, e) => Migrate();
            main.SendFileRequested += p => SendFile(p);
            // cria o handle da janela para podermos usar BeginInvoke mesmo com ela escondida
            var h = main.Handle;
            ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

            var menu = new ContextMenuStrip { Font = UI.Base };
            menu.Items.Add(miState);
            menu.Items.Add(miExitStore);
            miExitStore.Click += (s, e) => { if (!exitAdvertising) AllowExitElevated(); };
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Abrir o RGConnect", null, (s, e) => ShowMain()) { Font = UI.Bold });
            menu.Items.Add(miToggle);
            menu.Items.Add(miPeers);
            menu.Items.Add(miExitUse);
            menu.Opening += (s, e) => BuildPeersMenu();
            dotOn = Icons.Dot(Icons.StateColor(IconState.On), 16);
            dotOff = Icons.Dot(Icons.StateColor(IconState.Off), 16);
            menu.Items.Add(new ToolStripMenuItem("Entrar em uma rede...", null, (s, e) => Join(null)));
            menu.Items.Add(new ToolStripMenuItem("Abrir painel web", null, (s, e) => OpenPanel()));
            menu.Items.Add(new ToolStripMenuItem("Pedir ajuda ao suporte...", null, (s, e) => AskHelp()));
            menu.Items.Add(new ToolStripMenuItem("Conversar com o suporte...", null, (s, e) => OpenChat(false)));
            menu.Items.Add(new ToolStripMenuItem("Verificar esta máquina...", null, (s, e) => ShowDiagnostics()));
            menu.Items.Add(miPgPassword);
            miPgPassword.Click += (s, e) => AskPgPassword();
            menu.Items.Add(miUpdate);
            miUpdate.Click += (s, e) => ApplyUpdate();
            menu.Items.Add(miMigrate);
            miMigrate.Click += (s, e) => Migrate();
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Fechar o RGConnect", null, (s, e) => ExitApp()));
            miToggle.Click += (s, e) => Toggle();

            tray = new NotifyIcon
            {
                Icon = icons[IconState.Off],
                Text = "RGConnect",
                Visible = true,
                ContextMenuStrip = menu,
            };
            tray.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) ShowMain(); };
            tray.BalloonTipClicked += (s, e) =>
            {
                var action = balloonAction;
                balloonAction = null;
                if (action != null) action();
                else if (balloonIsUpdate) ApplyUpdate();
                else if (balloonIsDiag) ShowDiagnostics();
                else ShowMain();
            };
            main.UpdateRequested += (s, e) => CheckUpdate(true);

            // Procura atualização 1 minuto depois de abrir e a cada 6 horas.
            var first = new System.Windows.Forms.Timer { Interval = 60 * 1000 };
            first.Tick += (s, e) => { first.Stop(); first.Dispose(); CheckUpdate(false); };
            first.Start();
            updateTimer.Tick += (s, e) => CheckUpdate(false);
            updateTimer.Start();

            // Verifica a máquina 30 segundos depois de abrir e a cada hora (e logo depois de entrar na rede ou mudar as configurações).
            var firstDiag = new System.Windows.Forms.Timer { Interval = 30 * 1000 };
            firstDiag.Tick += (s, e) => { firstDiag.Stop(); firstDiag.Dispose(); RunDiagnostics(false); };
            firstDiag.Start();
            diagTimer.Tick += (s, e) => RunDiagnostics(false);
            diagTimer.Start();

            timer = new System.Windows.Forms.Timer { Interval = 5000 };
            timer.Tick += (s, e) => Refresh();
            timer.Start();
            Refresh();

            if (!startMinimized) ShowMain();
            if (justUpdated)
            {
                balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null;
                tray.ShowBalloonTip(5000, "RGConnect", "Atualizado para a versão " + AppInfo.Version + ".", ToolTipIcon.Info);
            }
            if (!string.IsNullOrEmpty(invite)) main.BeginInvoke(new Action(() => Join(invite)));
            else if (cfg.EmbeddedInvite.Length > 0) pendingInvite = cfg.EmbeddedInvite;
        }

        // ---------- estado ----------

        void Refresh()
        {
            if (Interlocked.Exchange(ref refreshing, 1) == 1) return;
            Task.Run(() =>
            {
                Status st;
                try { st = TailscaleClient.GetStatus(); }
                catch (Exception e) { st = new Status { Installed = TailscaleClient.IsInstalled, Error = e.Message }; }
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref refreshing, 0);
                    Apply(st);
                }, null);
            });
        }

        void Apply(Status st)
        {
            current = st;
            MergeLatency(st);
            if (main.Visible) main.Render(st);

            IconState state = !st.Installed || !st.ServiceOk ? (st.Installed ? IconState.Error : IconState.Off)
                : st.Connected ? IconState.On
                : st.BackendState == "Starting" ? IconState.Connecting
                : IconState.Off;
            tray.Icon = icons[state];

            string title;
            if (!st.Installed) title = "Cliente não instalado";
            else if (st.Connected) title = (st.NetworkDisplay.Length > 0 ? st.NetworkDisplay : "Conectado") + " · " + st.SelfIPv4;
            else if (st.LoggedIn) title = "Desligado";
            else title = "Fora de uma rede";
            var exitCur = ExitNode.Current(st);
            if (st.Connected && exitCur != null) title += " · internet por " + exitCur.Name;
            tray.Text = Latency.TrayTip(st, title);
            miState.Text = title;
            miToggle.Text = st.Connected ? "Desligar" : "Ligar";
            miToggle.Enabled = st.Installed && st.LoggedIn && !busy;

            NotifyChanges(st);
            MaybeReportVersion(st);
            var now = DateTime.UtcNow;
            if (st.Connected) connTracker.Update(st.Peers, now); else connTracker.CloseAll(now);
            MaybeReportSessions(st);
            MaybeReportInventory(st);
            MaybeReportMetrics(st);
            MaybeReportEvents(st);
            MaybeReportPeripherals(st, false);
            MaybePollWake(st);
            MaybeClearExit(st);
            UpdateReceiver(st);
            MaybePing(st);
            MaybeReconnect(st);
            if (st.Connected && !wasConnected) DiagnoseSoon();
            wasConnected = st.Connected;

            // App baixado por um link de convite: se a máquina ainda não está em nenhuma rede, já abre a entrada.
            if (pendingInvite != null)
            {
                var code = pendingInvite;
                pendingInvite = null;
                if (!st.LoggedIn) main.BeginInvoke(new Action(() => Join(code)));
            }
        }

        /// <summary>
        /// Informa a versão do app ao painel quando a máquina está conectada: na primeira vez e a cada 6 horas.
        /// Desde o 1.11, junto vai o resultado de "Verificar esta máquina" (só leitura), para os selos do painel ficarem em dia
        /// sem ninguém precisar abrir a verificação. Se a verificação falhar, vai só a versão (o painel mantém os selos de antes).
        /// Se o envio falhar (painel fora do ar), tenta de novo em 30 minutos. Nunca atrapalha o uso do app.
        /// </summary>
        void MaybeReportVersion(Status st)
        {
            if (!st.Connected || string.IsNullOrEmpty(st.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl)) return;
            if (DateTime.UtcNow.Ticks < Interlocked.Read(ref nextReportTicks)) return;
            if (Interlocked.Exchange(ref reporting, 1) == 1) return;
            var ip = st.SelfIPv4;
            var url = cfg.PanelUrl;
            Task.Run(() =>
            {
                var ok = false;
                List<string> codes = null;
                try { codes = Diagnostics.Codes(Diagnostics.Evaluate(Diagnostics.Collect(cfg, st))); }
                catch (Exception) { codes = null; }
                try { PanelApi.ReportVersion(url, ip, AppInfo.Version, codes); ok = true; }
                catch (Exception) { }
                Interlocked.Exchange(ref nextReportTicks, DateTime.UtcNow.AddMinutes(ok ? 360 : 30).Ticks);
                Interlocked.Exchange(ref reporting, 0);
            });
        }

        // ---------- status das máquinas, sessões e reconexão ----------

        /// <summary>Coloca nas máquinas a última latência medida.</summary>
        void MergeLatency(Status st)
        {
            foreach (var p in st.Peers)
            {
                PingResult r;
                if (!p.Online || !latencies.TryGetValue(p.IPv4 ?? "", out r)) continue;
                p.LatencyMs = r.Ok ? r.Ms : -2;
                p.LatencyDirect = r.Direct;
            }
        }

        /// <summary>
        /// Mede a latência das máquinas online com "tailscale ping": a cada 30 segundos com a janela aberta, a cada 3 minutos
        /// com ela fechada, no máximo 20 máquinas por rodada, uma de cada vez.
        /// </summary>
        void MaybePing(Status st)
        {
            if (!st.Connected) { latencies.Clear(); return; }
            if (DateTime.UtcNow < nextPingUtc) return;
            if (Interlocked.Exchange(ref pinging, 1) == 1) return;
            nextPingUtc = DateTime.UtcNow + (main.Visible ? TimeSpan.FromSeconds(30) : TimeSpan.FromMinutes(3));
            var ips = st.Peers.Where(p => p.Online && !string.IsNullOrEmpty(p.IPv4)).Take(20).Select(p => p.IPv4).ToList();
            Task.Run(() =>
            {
                var res = new Dictionary<string, PingResult>();
                foreach (var ip in ips)
                {
                    try { res[ip] = TailscaleClient.Ping(ip); }
                    catch (Exception) { res[ip] = new PingResult(); }
                }
                ui.Post(_ =>
                {
                    latencies = res;
                    Interlocked.Exchange(ref pinging, 0);
                    MergeLatency(current);
                    if (main.Visible) main.Render(current);
                }, null);
            });
        }

        /// <summary>
        /// Envia ao painel, a cada 15 minutos, as conexões encerradas com outras máquinas (e ao fechar o app).
        /// Se o painel não responder, guarda para a próxima vez.
        /// </summary>
        void MaybeReportSessions(Status st)
        {
            if (!st.Connected || string.IsNullOrEmpty(st.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl)) return;
            if (DateTime.UtcNow < nextSessionsUtc) return;
            if (Interlocked.Exchange(ref sessionsReporting, 1) == 1) return;
            nextSessionsUtc = DateTime.UtcNow.AddMinutes(15);
            var batch = connTracker.TakeFinished();
            if (batch.Count == 0) { Interlocked.Exchange(ref sessionsReporting, 0); return; }
            var ip = st.SelfIPv4;
            var url = cfg.PanelUrl;
            Task.Run(() =>
            {
                var failed = new List<ConnSession>();
                for (int i = 0; i < batch.Count; i += 50)
                {
                    var chunk = batch.Skip(i).Take(50).ToList();
                    try { PanelApi.ReportSessions(url, ip, chunk); }
                    catch (Exception) { failed.AddRange(chunk); }
                }
                ui.Post(_ =>
                {
                    if (failed.Count > 0) connTracker.Requeue(failed);
                    Interlocked.Exchange(ref sessionsReporting, 0);
                }, null);
            });
        }

        /// <summary>
        /// Envia o inventário da máquina: 2 minutos depois de conectar e a cada 6 horas. Se falhar, tenta de novo em 30 minutos.
        /// A leitura (registro, discos, placas) roda fora da tela.
        /// </summary>
        void MaybeReportInventory(Status st)
        {
            if (!st.Connected || string.IsNullOrEmpty(st.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl))
            {
                if (!st.Connected) nextInventoryUtc = DateTime.MinValue;
                return;
            }
            if (nextInventoryUtc == DateTime.MinValue) { nextInventoryUtc = DateTime.UtcNow.AddMinutes(2); return; }
            if (DateTime.UtcNow < nextInventoryUtc) return;
            if (Interlocked.Exchange(ref inventoryReporting, 1) == 1) return;
            nextInventoryUtc = DateTime.UtcNow.AddMinutes(30);
            var ip = st.SelfIPv4;
            var url = cfg.PanelUrl;
            Task.Run(() =>
            {
                var ok = false;
                try { PanelApi.ReportInventory(url, ip, Inventory.Collect()); ok = true; }
                catch (Exception) { }
                ui.Post(_ =>
                {
                    if (ok) nextInventoryUtc = DateTime.UtcNow.AddHours(6);
                    Interlocked.Exchange(ref inventoryReporting, 0);
                }, null);
            });
        }

        /// <summary>
        /// CPU (média desde a última vez), memória e tempo ligado: a cada 5 minutos com a VPN conectada. A primeira leitura só
        /// guarda o ponto de partida do processador. Se falhar, tenta de novo na próxima volta.
        /// </summary>
        void MaybeReportMetrics(Status st)
        {
            if (!st.Connected || string.IsNullOrEmpty(st.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl)) return;
            if (DateTime.UtcNow < nextMetricsUtc) return;
            if (Interlocked.Exchange(ref metricsReporting, 1) == 1) return;
            var first = nextMetricsUtc == DateTime.MinValue;
            nextMetricsUtc = DateTime.UtcNow.AddMinutes(first ? 1 : 5);
            var ip = st.SelfIPv4;
            var url = cfg.PanelUrl;
            var prev = cpuPrev;
            var withNet = !first && DateTime.UtcNow >= nextNetcheckUtc;
            if (withNet) nextNetcheckUtc = DateTime.UtcNow.AddMinutes(15);
            Task.Run(() =>
            {
                var m = Metrics.Collect(ref prev);
                if (withNet)
                {
                    try { m.Net = TailscaleClient.Netcheck(); if (m.Net != null) m.Net.CountPeers(st); } catch (Exception) { m.Net = null; }
                }
                if (!first) try { PanelApi.ReportMetrics(url, ip, m); } catch (Exception) { }
                ui.Post(_ => { cpuPrev = prev; Interlocked.Exchange(ref metricsReporting, 0); }, null);
            });
        }

        /// <summary>Erros do Windows e do PDV pelo log de eventos: a cada 15 minutos, o que apareceu desde a última leitura.</summary>
        void MaybeReportEvents(Status st)
        {
            if (!st.Connected || string.IsNullOrEmpty(st.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl)) return;
            if (DateTime.UtcNow < nextEventsUtc) return;
            if (Interlocked.Exchange(ref eventsReporting, 1) == 1) return;
            nextEventsUtc = DateTime.UtcNow.AddMinutes(WinEvents.IntervalMinutes);
            var ip = st.SelfIPv4;
            var url = cfg.PanelUrl;
            var since = eventsSinceUtc;
            Task.Run(() =>
            {
                var now = DateTime.UtcNow;
                bool ok = false;
                try
                {
                    var evs = WinEvents.Read(since);
                    if (evs.Count > 0) PanelApi.ReportEvents(url, ip, evs);
                    ok = true;
                }
                catch (Exception) { }
                // painel fora do ar: lê de novo o mesmo período na próxima vez (o painel não grava repetido)
                ui.Post(_ => { if (ok) eventsSinceUtc = now; Interlocked.Exchange(ref eventsReporting, 0); }, null);
            });
        }

        /// <summary>Periféricos do caixa: manda a lista do que está ligado agora (só leitura, sem administrador).</summary>
        void MaybeReportPeripherals(Status st, bool now)
        {
            if (!st.Connected || string.IsNullOrEmpty(st.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl)) return;
            if (!now && DateTime.UtcNow < nextPeripheralsUtc) return;
            if (Interlocked.Exchange(ref peripheralsReporting, 1) == 1) return;
            nextPeripheralsUtc = peripheralsWatched ? DateTime.UtcNow.AddSeconds(Peripherals.WatchedSeconds) : DateTime.UtcNow.AddMinutes(Peripherals.DefaultMinutes);
            var ip = st.SelfIPv4;
            var url = cfg.PanelUrl;
            Task.Run(() =>
            {
                try { PanelApi.ReportPeripherals(url, ip, Peripherals.Collect()); } catch (Exception) { }
                ui.Post(_ => Interlocked.Exchange(ref peripheralsReporting, 0), null);
            });
        }

        // ---------- envio e recebimento de arquivos pela VPN ----------

        /// <summary>Liga o recebimento no IP da VPN quando está ligado nas Configurações e conectado; desliga quando não.</summary>
        void UpdateReceiver(Status st)
        {
            var want = cfg.ReceiveFiles && st.Connected && !string.IsNullOrEmpty(st.SelfIPv4);
            if (receiver != null && (!want || receiverIp != st.SelfIPv4))
            {
                receiver.Stop();
                receiver = null;
                receiverIp = "";
            }
            if (!want || receiver != null) return;
            try
            {
                var r = new FileReceiver(System.Net.IPAddress.Parse(st.SelfIPv4), FileTransfer.Port, FileTransfer.DefaultFolder,
                    ip => FileTransfer.CheckSender(ip, Volatile.Read(ref current)),
                    (h, path) => ui.Post(_ => FileArrived(h, path), null),
                    null);
                r.Start();
                receiver = r;
                receiverIp = st.SelfIPv4;
            }
            catch (Exception) { /* porta ocupada ou IP ainda não pronto: tenta de novo na próxima atualização */ }
        }

        void FileArrived(TransferHeader h, string path)
        {
            balloonIsUpdate = false; balloonIsDiag = false;
            balloonAction = () => { try { Process.Start("explorer.exe", "/select,\"" + path + "\""); } catch (Exception) { } };
            var from = h.From.Length > 0 ? h.From : "o suporte";
            tray.ShowBalloonTip(10000, "RGConnect", "Arquivo recebido de " + from + ": " + Path.GetFileName(path) + ". Clique para abrir a pasta.", ToolTipIcon.Info);
        }

        /// <summary>Manda um arquivo para uma máquina (pela VPN). Um envio por vez; o resultado aparece num aviso da bandeja.</summary>
        void SendFile(Peer peer)
        {
            if (peer == null || !peer.Online || string.IsNullOrEmpty(peer.IPv4)) return;
            if (Interlocked.CompareExchange(ref sendingFiles, 0, 0) == 1) { Error("Já há um arquivo sendo enviado. Aguarde terminar."); return; }
            string path;
            using (var dlg = new OpenFileDialog { Title = "Enviar arquivo para " + peer.Name, CheckFileExists = true })
            {
                if (dlg.ShowDialog(main.Visible ? main : null) != DialogResult.OK) return;
                path = dlg.FileName;
            }
            if (Interlocked.Exchange(ref sendingFiles, 1) == 1) return;
            var from = current.SelfName;
            balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null;
            tray.ShowBalloonTip(4000, "RGConnect", "Enviando " + Path.GetFileName(path) + " para " + peer.Name + "...", ToolTipIcon.None);
            Task.Run(() =>
            {
                string saved = null, err = null;
                try { saved = FileTransfer.Send(peer.IPv4, FileTransfer.Port, path, from, null); }
                catch (TransferException e) { err = e.Message; }
                catch (Exception e) { err = "Não foi possível enviar: " + e.Message; }
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref sendingFiles, 0);
                    balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null;
                    if (err != null) Error("Envio para " + peer.Name + ": " + err);
                    else tray.ShowBalloonTip(6000, "RGConnect", "Arquivo entregue em " + peer.Name + " (Documentos\\Arquivos RGConnect\\" + saved + ").", ToolTipIcon.Info);
                }, null);
            });
        }

        /// <summary>
        /// Wake-on-LAN: com a VPN conectada, pergunta ao painel a cada minuto se há uma máquina desta rede para ligar e, se houver,
        /// manda o pacote mágico nas redes locais desta máquina. Cada pedido é atendido uma vez só.
        /// </summary>
        void MaybePollWake(Status st)
        {
            if (!st.Connected || string.IsNullOrEmpty(st.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl)) return;
            if (DateTime.UtcNow < nextWakePollUtc) return;
            if (Interlocked.Exchange(ref wakePolling, 1) == 1) return;
            nextWakePollUtc = DateTime.UtcNow.AddSeconds(60);
            var ip = st.SelfIPv4;
            var url = cfg.PanelUrl;
            var done = new HashSet<long>(wakeDone);
            Task.Run(() =>
            {
                var handled = new List<long>();
                bool answered = false;
                DateTime? until = null;
                var messages = new List<SupportMessage>();
                RebootOrder reboot = null;
                ScreenshotOrder shot = null;
                ConsentOrder consent = null;
                QuickOrder action = null;
                int chatPending = 0;
                int periph = 0;
                ScriptOrder script = null;
                InstallOrder install = null;
                PgBackupConfig pg = null;
                try
                {
                    var poll = PanelApi.PollWake(url, ip);
                    answered = true;
                    until = poll.ExitUntil;
                    messages = poll.Messages;
                    reboot = poll.Reboot;
                    shot = poll.Screenshot;
                    consent = poll.Consent;
                    action = poll.Action;
                    chatPending = poll.Chat;
                    periph = poll.Peripherals;
                    script = poll.Script;
                    install = poll.Install;
                    pg = poll.PgBackup;
                    var orders = poll.Wake.Where(o => !done.Contains(o.Id)).ToList();
                    var lans = (orders.Count > 0 || poll.Checks.Count > 0) ? LocalLan.Detect().Select(l => l.Cidr).ToList() : new List<string>();
                    if (orders.Count > 0)
                    {
                        var targets = WakeOnLan.Targets(lans);
                        foreach (var o in orders)
                        {
                            WakeOnLan.Send(o.Macs, targets);
                            handled.Add(o.Id);
                        }
                    }
                    // teste de velocidade da internet: o painel pede a uma máquina por loja, de madrugada (leva até 1 minuto)
                    if (poll.SpeedTest && Interlocked.Exchange(ref speedTesting, 1) == 0)
                    {
                        Task.Run(() =>
                        {
                            try
                            {
                                var sr = SpeedTest.Run();
                                if (sr.DownMbps >= 0) PanelApi.ReportSpeed(url, ip, sr);
                            }
                            catch (Exception) { }
                            finally { Interlocked.Exchange(ref speedTesting, 0); }
                        });
                    }
                    // vigiar aparelhos da rede local: só esta máquina recebe a lista (o painel escolhe uma por loja)
                    if (poll.Checks.Count > 0)
                    {
                        var results = LanCheck.Run(poll.Checks, lans, (h, p) => LanCheck.Probe(h, p, LanCheck.TimeoutMs));
                        try { PanelApi.ReportChecks(url, ip, results); } catch (Exception) { }
                    }
                }
                catch (Exception) { }
                ui.Post(_ =>
                {
                    foreach (var id in handled) wakeDone.Add(id);
                    if (wakeDone.Count > 500) wakeDone.Clear();
                    Interlocked.Exchange(ref wakePolling, 0);
                    // painel fora do ar: vale o que ele disse por último (o fim continua contando)
                    if (answered) exitUntil = until;
                    ApplyExitStore();
                    foreach (var m in messages) ShowSupportMessage(m);
                    if (reboot != null) ShowReboot(reboot, url, ip);
                    if (shot != null) AskScreenshot(shot, url, ip);
                    if (consent != null) AskConsent(consent, url, ip);
                    if (action != null) RunQuickAction(action, url, ip);
                    if (chatPending > 0) OpenChat(true);
                    if (script != null) RunScript(script, url, ip);
                    if (install != null) RunInstall(install, url, ip);
                    if (answered) UpdatePgBackup(pg, url, ip);
                    if (answered)
                    {
                        peripheralsWatched = periph == 1;
                        if (periph == 2 || (peripheralsWatched && nextPeripheralsUtc > DateTime.UtcNow.AddSeconds(Peripherals.WatchedSeconds)))
                            nextPeripheralsUtc = DateTime.UtcNow;
                        if (periph == 2) MaybeReportPeripherals(current, true);
                    }
                }, null);
            });
        }

        /// <summary>
        /// Ação rápida do suporte. Se a tarefa do Windows ainda não foi preparada (ou o serviço é novo na lista), pergunta na tela se pode
        /// preparar; o Windows pede a permissão de administrador uma vez. Sem preparo, conta ao painel e não faz nada.
        /// </summary>
        void RunQuickAction(QuickOrder o, string url, string ip)
        {
            Action<QuickResult> report = r => { try { PanelApi.ReportAction(url, ip, o.Id, r); } catch (Exception) { } };
            Action go = () => Task.Run(() => report(QuickActions.Submit(o)));
            Task.Run(() =>
            {
                bool needs;
                try { needs = QuickActions.NeedsPrepare(o); } catch (Exception) { needs = true; }
                ui.Post(_ =>
                {
                    if (!needs) { go(); return; }
                    var f = new QuickPrepareForm(o);
                    f.FormClosed += (s, e) =>
                    {
                        var answer = f.Answer;
                        f.Dispose();
                        if (answer != true)
                        {
                            Task.Run(() => report(new QuickResult { Status = "sem_preparo", Detail = answer == false ? "a loja escolheu não preparar agora" : "ninguém respondeu na loja para preparar" }));
                            return;
                        }
                        Task.Run(() =>
                        {
                            if (QuickActions.Prepare(o.Services)) report(QuickActions.Submit(o));
                            else report(new QuickResult { Status = "sem_preparo", Detail = "a permissão de administrador do Windows não foi dada" });
                        });
                    };
                    f.Show();
                    f.Activate();
                }, null);
            });
        }

        /// <summary>
        /// Script aprovado pelo administrador. Se a rede pede a autorização da loja, pergunta antes (2 minutos). Roda fora da tela e manda
        /// o resultado ao painel; com "precisa de administrador", o Windows mostra o UAC.
        /// </summary>
        void RunScript(ScriptOrder o, string url, string ip)
        {
            var user = Environment.UserDomainName + "\\" + Environment.UserName;
            Action<ScriptResult> report = r => { try { PanelApi.ReportScript(url, ip, o.Id, r, user); } catch (Exception) { } };
            Action go = () => Task.Run(() => report(ScriptRunner.Run(o)));
            if (!o.Confirm || o.Problem != null) { go(); return; }
            var detail = "Pedido por " + (o.By.Length > 0 ? o.By : "suporte") + (o.Admin ? ". O Windows vai pedir a permissão de administrador." : ".");
            var f = new AskForm("Pedido do suporte", "O suporte quer rodar \"" + o.Name + "\" neste computador. Permitir?", detail, 120, "o script não roda.");
            f.FormClosed += (s, e) =>
            {
                var answer = f.Answer;
                f.Dispose();
                if (answer == true) go();
                else Task.Run(() => report(new ScriptResult { Status = answer == false ? "negou" : "sem_resposta", Output = answer == false ? "a loja clicou em Negar" : "ninguém respondeu na loja" }));
            };
            f.Show();
            f.Activate();
        }

        /// <summary>
        /// Instalação pedida pelo suporte (app 1.23): pergunta na tela (5 minutos), baixa do painel, confere o SHA-256 e instala com o
        /// aviso de administrador do Windows. Uma por vez.
        /// </summary>
        void RunInstall(InstallOrder o, string url, string ip)
        {
            var user = Environment.UserDomainName + "\\" + Environment.UserName;
            Action<InstallResult> report = r => { try { PanelApi.ReportInstall(url, ip, o.Id, r, user); } catch (Exception) { } };
            if (o.Problem != null || Interlocked.CompareExchange(ref installing, 1, 0) != 0)
            {
                var busy = o.Problem == null;
                Task.Run(() => report(busy ? new InstallResult { Status = "falhou", Detail = "outra instalação estava em andamento nesta máquina" } : Installer.Run(o, url)));
                return;
            }
            var detail = "Pedido por " + (o.By.Length > 0 ? o.By : "suporte") + ". O programa é baixado do painel e conferido; depois o Windows pede a permissão de administrador. Pode levar alguns minutos.";
            var f = new AskForm("Pedido do suporte", "O suporte quer instalar \"" + o.Name + "\" neste computador. Permitir?", detail, 300, "o programa não é instalado.");
            f.FormClosed += (s, e) =>
            {
                var answer = f.Answer;
                f.Dispose();
                Task.Run(() =>
                {
                    try
                    {
                        report(answer == true ? Installer.Run(o, url)
                            : new InstallResult { Status = answer == false ? "negou" : "sem_resposta", Detail = answer == false ? "a loja clicou em Negar" : "ninguém respondeu na loja" });
                    }
                    finally { Interlocked.Exchange(ref installing, 0); }
                });
            };
            f.Show();
            f.Activate();
        }

        /// <summary>
        /// Backup do banco (app 1.24): guarda a configuração do painel, pede a senha uma vez se ainda não foi digitada nesta máquina e,
        /// na hora marcada, roda o pg_dump e manda para o VPS em segundo plano (um por vez).
        /// </summary>
        void UpdatePgBackup(PgBackupConfig c, string url, string ip)
        {
            pgBackup = c;
            miPgPassword.Visible = c != null;
            if (c == null) return;
            var password = PgBackup.LoadSecret(c);
            if (password == null && !pgAsked) { pgAsked = true; AskPgPassword(); }
            if (!PgBackup.Due(c, DateTime.Now, PgBackup.LastRunDay())) return;
            if (Interlocked.CompareExchange(ref pgRunning, 1, 0) != 0) return;
            PgBackup.SetLastRunDay(PgBackup.Day(DateTime.Now));
            var from = Environment.MachineName;
            Task.Run(() =>
            {
                try
                {
                    var r = PgBackup.Run(c, password, from);
                    try { PanelApi.ReportPgBackup(url, ip, r); } catch (Exception) { }
                }
                finally { Interlocked.Exchange(ref pgRunning, 0); }
            });
        }

        void AskPgPassword()
        {
            var c = pgBackup;
            if (c == null) return;
            if (pgForm != null && !pgForm.IsDisposed) { pgForm.Activate(); return; }
            pgForm = new PgPasswordForm(c);
            var f = pgForm;
            f.FormClosed += (s, e) =>
            {
                if (f.Saved)
                {
                    try { PgBackup.SaveSecret(c, f.Password.Text); balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null; tray.ShowBalloonTip(6000, "RGConnect", "Senha do banco guardada neste computador. O backup roda todo dia às " + c.Hour + "h.", ToolTipIcon.Info); }
                    catch (Exception ex) { Error("Não deu para guardar a senha: " + ex.Message); }
                }
                f.Dispose();
                pgForm = null;
            };
            f.Show();
            f.Activate();
        }

        /// <summary>Pedido de acesso da equipe: o painel só libera o RDP ou a tela pelo navegador se a pessoa na loja clicar em Permitir.</summary>
        void AskConsent(ConsentOrder o, string url, string ip)
        {
            var f = new ConsentForm(o);
            f.FormClosed += (s, e) =>
            {
                var answer = f.Answer;
                f.Dispose();
                var user = Environment.UserDomainName + "\\" + Environment.UserName;
                Task.Run(() => { try { PanelApi.ReportConsent(url, ip, o.Id, answer == true, answer == false ? "negou" : "sem_resposta", user); } catch (Exception) { } });
            };
            f.Show();
            f.Activate();
        }

        /// <summary>Print pedido pelo suporte: só sai se a pessoa na loja clicar em Enviar.</summary>
        void AskScreenshot(ScreenshotOrder o, string url, string ip)
        {
            var f = new ScreenshotAskForm(o);
            f.FormClosed += (s, e) =>
            {
                var answer = f.Answer;
                f.Dispose();
                var user = Environment.UserDomainName + "\\" + Environment.UserName;
                if (answer == true)
                {
                    // espera a janela sumir da tela antes de tirar o print
                    var t = new System.Windows.Forms.Timer { Interval = 400 };
                    t.Tick += (s2, e2) =>
                    {
                        t.Stop(); t.Dispose();
                        var jpeg = Screenshot.Capture();
                        Task.Run(() => { try { PanelApi.ReportScreenshot(url, ip, o.Id, jpeg, jpeg == null ? "falhou" : null, user); } catch (Exception) { } });
                    };
                    t.Start();
                }
                else Task.Run(() => { try { PanelApi.ReportScreenshot(url, ip, o.Id, null, answer == false ? "recusou" : "sem_resposta", user); } catch (Exception) { } });
            };
            f.Show();
            f.Activate();
        }

        RebootForm rebootForm;

        /// <summary>Reinício pedido pelo suporte: mostra a contagem; no fim avisa o painel e manda o Windows reiniciar.</summary>
        void ShowReboot(RebootOrder o, string url, string ip)
        {
            if (rebootForm != null && !rebootForm.IsDisposed) return;
            var f = new RebootForm(o);
            rebootForm = f;
            f.FormClosed += (s, e) =>
            {
                var adiou = f.Postponed;
                f.Dispose();
                rebootForm = null;
                Task.Run(() =>
                {
                    try { PanelApi.ReportReboot(url, ip, o.Id, adiou ? "adiado" : "reiniciando"); } catch (Exception) { }
                    if (!adiou) Reboot.Run();
                });
            };
            f.Show();
            f.Activate();
        }

        /// <summary>Mostra uma mensagem do suporte numa janela por cima das outras (uma vez só por mensagem).</summary>
        void ShowSupportMessage(SupportMessage m)
        {
            if (!messagesShown.Add(m.Id)) return;
            if (messagesShown.Count > 500) { messagesShown.Clear(); messagesShown.Add(m.Id); }
            var f = new SupportMessageForm(m);
            f.FormClosed += (s, e) => f.Dispose();
            f.Show();
            f.Activate();
        }

        /// <summary>
        /// Abre (ou traz para a frente) a conversa com o suporte. fromSupport: a equipe respondeu e a janela abre sozinha, por cima das
        /// outras, com um aviso na bandeja.
        /// </summary>
        void OpenChat(bool fromSupport)
        {
            if (!current.Connected || string.IsNullOrEmpty(current.SelfIPv4))
            {
                if (!fromSupport) Error("Ligue a VPN antes de conversar com o suporte. Sem a VPN a mensagem não chega.\n\nSe a VPN não liga, avise o suporte por telefone.");
                return;
            }
            if (string.IsNullOrEmpty(cfg.PanelUrl)) { if (!fromSupport) Error("Falta o endereço do painel nas Configurações."); return; }
            if (chatForm != null && !chatForm.IsDisposed)
            {
                if (chatForm.WindowState == FormWindowState.Minimized) chatForm.WindowState = FormWindowState.Normal;
                chatForm.Poll();
                chatForm.Activate();
                return;
            }
            var url = cfg.PanelUrl;
            var ip = current.SelfIPv4;
            var user = Environment.UserDomainName + "\\" + Environment.UserName;
            var f = new ChatForm(string.IsNullOrEmpty(current.SelfName) ? Environment.MachineName : current.SelfName,
                after => PanelApi.ChatPoll(url, ip, after), text => PanelApi.ChatSend(url, ip, text, user));
            chatForm = f;
            f.FormClosed += (s, e) => { if (chatForm == f) chatForm = null; f.Dispose(); };
            if (fromSupport) f.TopMost = true;
            f.Show();
            f.Activate();
            if (fromSupport)
            {
                f.TopMost = false;
                balloonIsUpdate = false; balloonIsDiag = false; balloonAction = () => OpenChat(false);
                tray.ShowBalloonTip(6000, "RGConnect", "O suporte respondeu na conversa.", ToolTipIcon.Info);
            }
        }

        /// <summary>Pedir ajuda: a pessoa escreve uma frase e o painel avisa o suporte no Telegram e no WhatsApp.</summary>
        void AskHelp()
        {
            if (!current.Connected || string.IsNullOrEmpty(current.SelfIPv4))
            {
                Error("Ligue a VPN antes de pedir ajuda. Sem a VPN o pedido não chega ao suporte.\n\nSe a VPN não liga, avise o suporte por telefone.");
                return;
            }
            if (string.IsNullOrEmpty(cfg.PanelUrl)) { Error("Falta o endereço do painel nas Configurações."); return; }
            if (Interlocked.CompareExchange(ref helpSending, 0, 0) == 1) return;
            string text;
            using (var f = new HelpRequestForm(string.IsNullOrEmpty(current.SelfName) ? Environment.MachineName : current.SelfName))
            {
                if (f.ShowDialog(main.Visible ? main : null) != DialogResult.OK) return;
                text = HelpDesk.Clean(f.Message.Text, HelpDesk.MaxChars);
            }
            var url = cfg.PanelUrl;
            var ip = current.SelfIPv4;
            Interlocked.Exchange(ref helpSending, 1);
            Task.Run(() =>
            {
                string err = null;
                try { PanelApi.RequestHelp(url, ip, text); }
                catch (Exception e) { err = e.Message; }
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref helpSending, 0);
                    balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null;
                    if (err != null) Error("O pedido de ajuda não foi enviado:\n" + err);
                    else tray.ShowBalloonTip(6000, "RGConnect", "Pedido de ajuda enviado. O suporte já foi avisado.", ToolTipIcon.Info);
                }, null);
            });
        }

        /// <summary>
        /// Reconexão automática: se a VPN ficou desligada sem a pessoa ter pedido, tenta religar sem pedir administrador.
        /// Se o Windows não deixar, avisa uma vez com um clique para religar. Serviço parado: avisa com um clique para consertar.
        /// </summary>
        void MaybeReconnect(Status st)
        {
            if (reconnect.ShouldWarnService(st, cfg.AutoReconnect))
            {
                balloonIsUpdate = false; balloonIsDiag = false; balloonAction = FixService;
                tray.ShowBalloonTip(10000, "RGConnect",
                    "O serviço do Tailscale está parado. Clique aqui para religar e deixar ele iniciando sozinho com o Windows.", ToolTipIcon.Warning);
                return;
            }
            if (busy || Interlocked.CompareExchange(ref reconnecting, 0, 0) == 1) return;
            if (!reconnect.ShouldTry(st, cfg.AutoReconnect, cfg.UserOff, DateTime.UtcNow)) return;
            Interlocked.Exchange(ref reconnecting, 1);
            Task.Run(() =>
            {
                CommandResult r;
                try { r = TailscaleClient.UpQuiet(); }
                catch (Exception e) { r = new CommandResult { ExitCode = -1, Output = e.Message }; }
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref reconnecting, 0);
                    var firstFailure = reconnect.OnResult(r.Ok, DateTime.UtcNow);
                    if (r.Ok)
                    {
                        balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null;
                        tray.ShowBalloonTip(4000, "RGConnect", "A VPN estava desligada e foi religada.", ToolTipIcon.Info);
                    }
                    else if (firstFailure)
                    {
                        balloonIsUpdate = false; balloonIsDiag = false; balloonAction = ReconnectElevated;
                        tray.ShowBalloonTip(10000, "RGConnect",
                            "A VPN está desligada e não deu para religar sozinho. Clique aqui para religar (o Windows pede confirmação).", ToolTipIcon.Warning);
                    }
                    Refresh();
                }, null);
            });
        }

        void ReconnectElevated()
        {
            if (busy || current.Connected || !current.LoggedIn) return;
            try
            {
                var host = current.SelfHost;
                var r = RunBusy("Ligando...", f => TailscaleClient.Up(LoginServer(), host));
                if (r.Ok) { cfg.UserOff = false; cfg.Save(); reconnect.Reset(); }
                else if (!r.Cancelled) Error(r.Output);
            }
            catch (Exception e) { Error(e.Message); }
            Refresh();
        }

        /// <summary>Religa o serviço do Tailscale e deixa ele iniciando com o Windows e reiniciando sozinho se cair.</summary>
        void FixService()
        {
            if (busy) return;
            try
            {
                var r = RunBusy("Religando o serviço do Tailscale...", f => TailscaleClient.RunElevatedScript(ReconnectPolicy.ServiceFixScript, 60000));
                if (!r.Ok && !r.Cancelled && !TailscaleClient.GetStatus().ServiceOk) Error("Não foi possível religar o serviço:\n" + r.Output);
            }
            catch (Exception e) { Error(e.Message); }
            Refresh();
        }

        /// <summary>Submenu "Máquinas" da bandeja: status, latência e atalhos de cada máquina.</summary>
        void BuildPeersMenu()
        {
            miPeers.DropDownItems.Clear();
            var st = current;
            BuildExitMenu(st);
            miPeers.Visible = st.Connected && st.Peers.Count > 0;
            if (!miPeers.Visible) return;
            int online = st.Peers.Count(p => p.Online);
            miPeers.Text = "Máquinas (" + online + " de " + st.Peers.Count + " online)";
            foreach (var p in st.Peers.Take(30))
            {
                var peer = p;
                var state = p.Online ? (p.LatencyMs >= 0 ? p.LatencyMs + " ms" : "online") : RGConnectTray.MainForm.Ago(p.LastSeen);
                var it = new ToolStripMenuItem(p.Name + "   (" + state + ")") { Image = p.Online ? dotOn : dotOff };
                if (p.Online)
                    it.DropDownItems.Add(new ToolStripMenuItem("Área de Trabalho Remota", null, (s, e) =>
                    {
                        try { Process.Start("mstsc.exe", "/v:" + peer.IPv4); } catch (Exception ex) { Error(ex.Message); }
                    }));
                if (p.Online)
                    it.DropDownItems.Add(new ToolStripMenuItem("Enviar arquivo...", null, (s, e) => SendFile(peer)));
                it.DropDownItems.Add(new ToolStripMenuItem("Copiar IP (" + p.IPv4 + ")", null, (s, e) =>
                {
                    try { Clipboard.SetText(peer.IPv4); } catch (Exception) { }
                }));
                miPeers.DropDownItems.Add(it);
            }
            if (st.Peers.Count > 30)
                miPeers.DropDownItems.Add(new ToolStripMenuItem("e mais " + (st.Peers.Count - 30) + " (abra o RGConnect)", null, (s, e) => ShowMain()));
        }

        // ---------- navegar pela internet de uma loja ----------

        /// <summary>Na loja: liga ou desliga o anúncio de saída conforme o painel e mostra na bandeja enquanto estiver liberado.</summary>
        void ApplyExitStore()
        {
            var now = DateTime.UtcNow;
            bool allowed = exitUntil.HasValue && exitUntil.Value > now;
            miExitStore.Visible = allowed;
            if (allowed) miExitStore.Text = ExitNode.StoreLabel(exitUntil.Value) + (exitAdvertising ? "" : " (clique para permitir)");
            var action = ExitNode.Decide(exitUntil, now, exitAdvertising);
            if (action == ExitNode.StoreAction.None && !allowed && !exitCleanupDone)
            {
                // ao abrir: se ficou um anúncio de antes (app fechado no meio), desliga em silêncio
                exitCleanupDone = true;
                Task.Run(() => TailscaleClient.AdvertiseExitNode(false, false));
                return;
            }
            if (action == ExitNode.StoreAction.None) return;
            if (Interlocked.Exchange(ref exitBusy, 1) == 1) return;
            exitCleanupDone = true;
            var until = exitUntil;
            Task.Run(() =>
            {
                var r = TailscaleClient.AdvertiseExitNode(action == ExitNode.StoreAction.Advertise, false);
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref exitBusy, 0);
                    if (action == ExitNode.StoreAction.Stop)
                    {
                        exitAdvertising = false;
                        exitPromptFor = null;
                        miExitStore.Visible = false;
                        tray.ShowBalloonTip(6000, "RGConnect", "O suporte não usa mais a internet desta máquina.", ToolTipIcon.Info);
                        return;
                    }
                    if (r.Ok)
                    {
                        exitAdvertising = true;
                        miExitStore.Text = ExitNode.StoreLabel(until.Value);
                        tray.ShowBalloonTip(10000, "RGConnect", ExitNode.StoreLabel(until.Value) + ". Desliga sozinho no fim.", ToolTipIcon.Info);
                    }
                    else if (exitPromptFor != until)
                    {
                        // o Windows não deixou sem administrador: pede um clique de quem está na máquina
                        exitPromptFor = until;
                        balloonIsUpdate = false; balloonIsDiag = false; balloonAction = AllowExitElevated;
                        tray.ShowBalloonTip(15000, "RGConnect", ExitNode.StoreLabel(until.Value) +
                            ". Clique aqui para permitir (o Windows vai pedir confirmação).", ToolTipIcon.Info);
                    }
                }, null);
            });
        }

        /// <summary>Na loja: a pessoa clicou para permitir; liga o anúncio como administrador.</summary>
        void AllowExitElevated()
        {
            var until = exitUntil;
            if (!until.HasValue || until.Value <= DateTime.UtcNow) return;
            if (Interlocked.Exchange(ref exitBusy, 1) == 1) return;
            Task.Run(() =>
            {
                var r = TailscaleClient.AdvertiseExitNode(true, true);
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref exitBusy, 0);
                    if (r.Ok)
                    {
                        exitAdvertising = true;
                        miExitStore.Text = ExitNode.StoreLabel(until.Value);
                        tray.ShowBalloonTip(8000, "RGConnect", ExitNode.StoreLabel(until.Value) + ". Desliga sozinho no fim.", ToolTipIcon.Info);
                    }
                    else if (!r.Cancelled) Error("Não foi possível liberar a internet desta máquina: " + r.Output.Trim());
                }, null);
            });
        }

        /// <summary>No suporte: monta o menu com as lojas que liberaram a internet (só aparecem para quem pode usar).</summary>
        void BuildExitMenu(Status st)
        {
            miExitUse.DropDownItems.Clear();
            var options = ExitNode.Options(st);
            var cur = ExitNode.Current(st);
            miExitUse.Visible = st.Connected && (options.Count > 0 || cur != null);
            if (!miExitUse.Visible) return;
            miExitUse.Text = cur != null ? "Internet saindo por " + cur.Name : "Navegar pela internet de uma loja";
            if (cur != null)
                miExitUse.DropDownItems.Add(new ToolStripMenuItem("Voltar a usar a internet deste computador", null, (s, e) => UseExit(null)) { Font = UI.Bold });
            foreach (var p in options)
            {
                if (cur != null && p.Id == cur.Id) continue;
                var peer = p;
                miExitUse.DropDownItems.Add(new ToolStripMenuItem("Usar a internet de " + p.Name, null, (s, e) => UseExit(peer)));
            }
        }

        /// <summary>No suporte: faz a internet deste computador sair pela loja escolhida (ou volta ao normal com null).</summary>
        void UseExit(Peer peer)
        {
            if (peer != null && MessageBox.Show("A internet deste computador vai sair pela máquina \"" + peer.Name + "\": os sites vão ver o endereço da loja " +
                "e o tráfego usa a internet dela. A rede local deste computador continua direta.\n\nContinuar?", "RGConnect",
                MessageBoxButtons.OKCancel, MessageBoxIcon.Information) != DialogResult.OK) return;
            var ip = peer == null ? "" : peer.IPv4;
            Task.Run(() =>
            {
                var r = TailscaleClient.UseExitNode(ip, false);
                if (!r.Ok) r = TailscaleClient.UseExitNode(ip, true);
                ui.Post(_ =>
                {
                    if (r.Ok)
                        tray.ShowBalloonTip(6000, "RGConnect", peer == null ? "A internet voltou a sair por este computador."
                            : "A internet deste computador agora sai por " + peer.Name + ". Para voltar, use o menu da bandeja.", ToolTipIcon.Info);
                    else if (!r.Cancelled) Error("Não foi possível trocar a saída para a internet: " + r.Output.Trim());
                    Refresh();
                }, null);
            });
        }

        /// <summary>No suporte: a liberação da loja acabou enquanto este computador a usava; volta à própria internet.</summary>
        void MaybeClearExit(Status st)
        {
            var stale = ExitNode.StaleSelection(st);
            if (stale == null || DateTime.UtcNow < nextExitClearUtc) return;
            if (Interlocked.Exchange(ref exitBusy, 1) == 1) return;
            nextExitClearUtc = DateTime.UtcNow.AddMinutes(1);
            Task.Run(() =>
            {
                var r = TailscaleClient.UseExitNode("", false);
                if (!r.Ok) r = TailscaleClient.UseExitNode("", true);
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref exitBusy, 0);
                    if (r.Ok) tray.ShowBalloonTip(8000, "RGConnect", "A liberação da internet de " + stale + " acabou. A internet deste computador voltou ao normal.", ToolTipIcon.Info);
                }, null);
            });
        }

        // ---------- verificar esta máquina ----------

        /// <summary>Verifica a máquina em poucos segundos (dá tempo de a conexão se firmar).</summary>
        void DiagnoseSoon()
        {
            var t = new System.Windows.Forms.Timer { Interval = 15 * 1000 };
            t.Tick += (s, e) => { t.Stop(); t.Dispose(); RunDiagnostics(false); };
            t.Start();
        }

        void ShowDiagnostics()
        {
            if (diagForm == null || diagForm.IsDisposed)
            {
                diagForm = new DiagnosticsForm();
                diagForm.RerunRequested += (s, e) => RunDiagnostics(true);
                diagForm.ActionRequested += a => { if (a == "migrar") Migrate(); };
            }
            if (!diagForm.Visible) { if (main.Visible) diagForm.Show(main); else diagForm.Show(); }
            diagForm.WindowState = FormWindowState.Normal;
            diagForm.Activate();
            diagForm.SetBusy();
            RunDiagnostics(true);
        }

        /// <summary>
        /// Lê a configuração da máquina em segundo plano. Manual: mostra o resultado na janela. Automática (a cada hora):
        /// atualiza o aviso na barra, avisa na bandeja quando surge um problema novo e informa o painel (selos na lista de máquinas).
        /// </summary>
        void RunDiagnostics(bool manual)
        {
            if (Interlocked.Exchange(ref diagRunning, 1) == 1) return;
            Task.Run(() =>
            {
                DiagInput input = null;
                List<DiagCheck> checks = null;
                try
                {
                    Status st;
                    try { st = TailscaleClient.GetStatus(); }
                    catch (Exception e) { st = new Status { Installed = TailscaleClient.IsInstalled, Error = e.Message }; }
                    input = Diagnostics.Collect(cfg, st);
                    checks = Diagnostics.Evaluate(input);

                    // informa o painel: só é pista para quem administra (autodeclarado)
                    if (st.Connected && !string.IsNullOrEmpty(st.SelfIPv4) && !string.IsNullOrEmpty(cfg.PanelUrl))
                    {
                        try
                        {
                            PanelApi.ReportVersion(cfg.PanelUrl, st.SelfIPv4, AppInfo.Version, Diagnostics.Codes(checks));
                            Interlocked.Exchange(ref nextReportTicks, DateTime.UtcNow.AddMinutes(360).Ticks);
                        }
                        catch (Exception) { }
                    }
                }
                catch (Exception) { }
                ui.Post(_ =>
                {
                    Interlocked.Exchange(ref diagRunning, 0);
                    if (checks == null)
                    {
                        if (diagForm != null && !diagForm.IsDisposed && diagForm.Visible) diagForm.ShowResult(new List<DiagCheck>(), "");
                        return;
                    }
                    int problems = Diagnostics.Problems(checks);
                    main.SetProblems(problems);
                    var canMigrate = checks.Any(c => c.Action == "migrar");
                    main.SetMigrationAvailable(canMigrate);
                    miMigrate.Visible = canMigrate;
                    if (diagForm != null && !diagForm.IsDisposed && diagForm.Visible)
                        diagForm.ShowResult(checks, Diagnostics.Report(checks, input, DateTime.Now));
                    // aviso na bandeja só quando o conjunto de problemas muda (não repete a cada hora)
                    var sig = string.Join(",", checks.Where(c => c.Level == DiagLevel.Warn || c.Level == DiagLevel.Fail).Select(c => c.Title).OrderBy(x => x));
                    if (!manual && problems > 0 && sig != diagNotifiedSig)
                    {
                        balloonIsUpdate = false; balloonIsDiag = true; balloonAction = null;
                        tray.ShowBalloonTip(8000, "RGConnect",
                            problems + (problems == 1 ? " problema" : " problemas") + " nesta máquina. Clique aqui para ver.", ToolTipIcon.Warning);
                    }
                    diagNotifiedSig = sig;
                }, null);
            });
        }

        void NotifyChanges(Status st)
        {
            var now = st.Connected ? st.Peers.ToDictionary(p => p.Id, p => p.Online) : null;
            if (cfg.NotifyPeers && lastOnline != null && now != null)
            {
                var cameOnline = st.Peers.Where(p => p.Online && (!lastOnline.ContainsKey(p.Id) || !lastOnline[p.Id])).ToList();
                var wentOffline = st.Peers.Where(p => !p.Online && lastOnline.ContainsKey(p.Id) && lastOnline[p.Id]).ToList();
                var parts = new List<string>();
                if (cameOnline.Count > 0) parts.Add("Online: " + string.Join(", ", cameOnline.Select(p => p.Name).Take(5)));
                if (wentOffline.Count > 0) parts.Add("Offline: " + string.Join(", ", wentOffline.Select(p => p.Name).Take(5)));
                if (parts.Count > 0)
                {
                    balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null;
                    tray.ShowBalloonTip(4000, "RGConnect", string.Join("\n", parts), ToolTipIcon.None);
                }
            }
            lastOnline = now;
        }

        void ShowMain()
        {
            nextPingUtc = DateTime.MinValue;   // mede a latência logo ao abrir a janela
            main.Render(current);
            if (!main.Visible) main.Show();
            if (main.WindowState == FormWindowState.Minimized) main.WindowState = FormWindowState.Normal;
            main.Activate();
            Refresh();
        }

        public void ShowFromOtherInstance()
        {
            main.BeginInvoke(new Action(ShowMain));
        }

        // ---------- ações ----------

        /// <summary>Executa um trabalho demorado em segundo plano com uma janela de espera.</summary>
        T RunBusy<T>(string text, Func<BusyForm, T> work)
        {
            busy = true;
            T result = default(T);
            Exception error = null;
            using (var f = new BusyForm(text))
            {
                f.Shown += (s, e) => Task.Run(() =>
                {
                    try { result = work(f); }
                    catch (Exception ex) { error = ex; }
                    f.BeginInvoke(new Action(() => { f.DialogResult = DialogResult.OK; f.Close(); }));
                });
                f.ShowDialog(main.Visible ? (IWin32Window)main : null);
            }
            busy = false;
            if (error != null) throw error;
            return result;
        }

        void Error(string text)
        {
            MessageBox.Show(main.Visible ? main : null, text, "RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        bool EnsureInstalled()
        {
            if (TailscaleClient.IsInstalled) return true;
            var ans = MessageBox.Show(main.Visible ? main : null,
                "O RGConnect usa o cliente Tailscale (gratuito, código aberto) para criar a conexão segura.\n\n" +
                "Ele ainda não está instalado neste computador. Baixar e instalar agora?",
                "RGConnect", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (ans != DialogResult.Yes) return false;
            var r = RunBusy("Instalando o cliente...", f => TailscaleClient.Install(f.SetText));
            if (!r.Ok || !TailscaleClient.IsInstalled)
            {
                if (!r.Cancelled) Error("Não foi possível instalar o cliente.\n" + r.Output);
                return false;
            }
            return true;
        }

        string LoginServer()
        {
            if (cfg.LoginServer.Length > 0) return cfg.LoginServer;
            cfg.LoginServer = PanelApi.GetLoginServer(cfg.PanelUrl);
            cfg.Save();
            return cfg.LoginServer;
        }

        /// <summary>Com `plan`, é a migração para o servidor novo: mesma rede, só a senha é pedida, e o endereço do painel só muda se der certo.</summary>
        void Join(string invite, MigrationPlan plan = null)
        {
            if (busy) return;
            ShowMain();
            if (!EnsureInstalled()) return;

            var panelUrl = plan != null ? plan.NewPanelUrl : cfg.PanelUrl;
            var defaultHost = (plan != null && plan.Hostname.Length > 0 ? plan.Hostname
                : current.SelfHost.Length > 0 ? current.SelfHost : Environment.MachineName).ToLowerInvariant();
            using (var f = new JoinForm(defaultHost, plan == null && current.LoggedIn ? current.NetworkDisplay : null))
            {
                if (plan != null) f.UseMigration(plan.Network, Migration.Host(plan.OldLoginServer), Migration.Host(plan.NewLoginServer));
                else if (!string.IsNullOrEmpty(invite)) f.UseInvite(invite);
                while (true)
                {
                    if (f.ShowDialog(main) != DialogResult.OK) return;
                    try
                    {
                        var result = RunBusy("Entrando na rede...", bf =>
                        {
                            var j = PanelApi.Join(panelUrl,
                                f.ByPassword.Checked ? f.Network.Text.Trim() : null,
                                f.ByPassword.Checked ? f.Password.Text : null,
                                f.ByInvite.Checked ? f.Invite.Text.Trim() : null,
                                f.Hostname.Text.Trim());
                            if (j.Pending)
                            {
                                bf.SetText("Pedido enviado. Aguardando o administrador aprovar a entrada de \"" + j.Hostname +
                                           "\" na rede \"" + j.Network + "\"...");
                                bf.AllowCancel();
                                var started = DateTime.Now;
                                while (j.Pending)
                                {
                                    for (int i = 0; i < 50 && !bf.CancelRequested; i++) Thread.Sleep(100);
                                    if (bf.CancelRequested) return null;
                                    j = PanelApi.JoinStatus(panelUrl, j.RequestId, j.Token);
                                    var min = (int)(DateTime.Now - started).TotalMinutes;
                                    if (j.Pending && min > 0) bf.SetText("Aguardando a aprovação do administrador (" + min + " min)...");
                                }
                            }
                            if (j.SiteId > 0)
                            {
                                cfg.SiteNetwork = j.NetworkName;
                                cfg.SiteId = j.SiteId;
                                cfg.Save();
                            }
                            if (j.LoginServer.Length > 0 && j.LoginServer != cfg.LoginServer)
                            {
                                cfg.LoginServer = j.LoginServer.TrimEnd('/');
                                cfg.Save();
                            }
                            bf.SetText("Conectando à rede \"" + j.Network + "\" (confirme a janela do Windows)...");
                            var r = TailscaleClient.Join(cfg.LoginServer, j.AuthKey, j.Hostname);
                            return Tuple.Create(j, r);
                        });
                        if (result == null || result.Item2.Cancelled) return;
                        if (!result.Item2.Ok)
                        {
                            Error("O cliente retornou erro ao conectar:\n" + result.Item2.Output + (plan == null ? "" :
                                "\n\nA migração não terminou e a máquina pode ter ficado fora da rede. Use Rede > Entrar em uma rede" +
                                " (o endereço do painel em Configurações deve ser " + plan.NewPanelUrl + ")."));
                            return;
                        }
                        if (plan != null)
                        {
                            // só agora, com a máquina já no servidor novo, o app passa a usar o painel e o servidor novos
                            cfg.PanelUrl = plan.NewPanelUrl;
                            if (cfg.LoginServer.Length == 0) cfg.LoginServer = plan.NewLoginServer;
                            cfg.Save();
                            main.SetMigrationAvailable(false);
                            miMigrate.Visible = false;
                        }
                        balloonIsUpdate = false; balloonIsDiag = false; balloonAction = null;
                        tray.ShowBalloonTip(5000, "RGConnect",
                            plan != null ? "Esta máquina agora usa o servidor novo (" + Migration.Host(plan.NewLoginServer) + ")."
                                : "Conectado à rede \"" + result.Item1.Network + "\" como " + result.Item1.Hostname + ".", ToolTipIcon.Info);
                        lastOnline = null;
                        if (cfg.UserOff) { cfg.UserOff = false; cfg.Save(); }
                        reconnect.Reset();
                        Refresh();
                        DiagnoseSoon();
                        return;
                    }
                    catch (PanelException e)
                    {
                        Error(e.Message);
                        f.Password.Text = "";
                        // reabre o formulário para tentar de novo
                    }
                    catch (Exception e)
                    {
                        Error("Erro: " + e.Message);
                        return;
                    }
                }
            }
        }

        /// <summary>
        /// "Mover para o servidor novo": confere o que o painel anuncia, valida o painel novo e entra de novo na MESMA rede pelo servidor novo.
        /// Nada muda na máquina (nem no app) até a entrada dar certo; cancelar ou errar a senha deixa tudo como estava.
        /// </summary>
        void Migrate()
        {
            if (busy) return;
            if (!current.Connected) { Error("Ligue a VPN antes de mover esta máquina para o servidor novo."); return; }
            MigrationPlan plan;
            try
            {
                plan = RunBusy("Conferindo o servidor novo...", f =>
                {
                    var info = PanelApi.GetInfo(cfg.PanelUrl);
                    var p = Migration.Plan(current, TailscaleClient.GetControlUrl(), cfg.PanelUrl, info.PublicUrl, info.LoginServer);
                    if (p.Needed && p.PanelChanges)
                    {
                        // o painel novo precisa responder e anunciar o mesmo servidor de controle; senão não muda nada
                        var check = PanelApi.GetInfo(p.NewPanelUrl);
                        if (Migration.Origin(check.LoginServer) != p.NewLoginServer)
                            throw new PanelException("O painel novo (" + Migration.Host(p.NewPanelUrl) + ") respondeu, mas anuncia outro servidor de controle.");
                    }
                    return p;
                });
            }
            catch (Exception e) { Error("Não consegui conferir o servidor novo:\n" + e.Message + "\n\nNada foi alterado."); return; }
            if (plan.Error.Length > 0) { Error(plan.Error + "\n\nNada foi alterado."); return; }
            if (!plan.Needed)
            {
                MessageBox.Show(main.Visible ? main : null, plan.Reason, "RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            var ans = MessageBox.Show(main.Visible ? main : null,
                "Mover esta máquina para o servidor novo?\n\n" +
                "Servidor atual:  " + Migration.Host(plan.OldLoginServer) + "\n" +
                "Servidor novo:   " + Migration.Host(plan.NewLoginServer) + "\n" +
                (plan.PanelChanges ? "Painel:  " + Migration.Host(plan.NewPanelUrl) + "\n" : "") +
                "Rede:  " + plan.Network + " (não muda)\n\n" +
                "Vai pedir a senha da rede. A VPN fica fora por alguns segundos: se você acessa esta máquina por Área de Trabalho Remota " +
                "pela própria VPN, a conexão cai.",
                "RGConnect", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (ans != DialogResult.Yes) return;
            Join(null, plan);
        }

        void Toggle()
        {
            if (busy) return;
            if (!current.Installed || !current.LoggedIn) { Join(null); return; }
            try
            {
                CommandResult r;
                bool turningOff = current.Connected;
                if (turningOff)
                {
                    r = RunBusy("Desligando...", f => TailscaleClient.Down());
                }
                else
                {
                    var host = current.SelfHost;
                    r = RunBusy("Ligando...", f => TailscaleClient.Up(LoginServer(), host));
                }
                if (r.Ok)
                {
                    // desligou pelo app: a reconexão automática respeita e só volta quando a pessoa ligar de novo
                    cfg.UserOff = turningOff;
                    cfg.Save();
                    reconnect.Reset();
                }
                if (!r.Ok && !r.Cancelled) Error(r.Output);
            }
            catch (Exception e) { Error(e.Message); }
            Refresh();
        }

        void Leave()
        {
            if (busy || !current.LoggedIn) return;
            var ans = MessageBox.Show(main.Visible ? main : null,
                "Sair da rede \"" + current.NetworkDisplay + "\"?\n\nPara voltar será preciso entrar de novo com a senha ou um convite.",
                "RGConnect", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
            if (ans != DialogResult.Yes) return;
            var r = RunBusy("Saindo da rede...", f => TailscaleClient.Logout());
            if (!r.Ok && !r.Cancelled) Error(r.Output);
            lastOnline = null;
            Refresh();
        }

        // ---------- atualização ----------

        void CheckUpdate(bool manual)
        {
            Task.Run(() =>
            {
                UpdateInfo info = null;
                string error = null;
                try { info = Updater.Check(cfg.PanelUrl); }
                catch (Exception e) { error = e.Message; }
                ui.Post(_ =>
                {
                    availableUpdate = info;
                    miUpdate.Visible = info != null;
                    if (info != null && !manual && !busy && Updater.CanInstallSilently(info, cfg.AutoUpdate, UpdateKey.PublicKeyXml))
                    {
                        InstallSilently(info);
                        return;
                    }
                    if (info != null)
                    {
                        miUpdate.Text = "Atualizar para a versão " + info.Version;
                        balloonIsUpdate = true; balloonIsDiag = false; balloonAction = null;
                        tray.ShowBalloonTip(8000, "RGConnect", "Versão " + info.Version + " disponível. Clique aqui para atualizar.", ToolTipIcon.Info);
                        if (manual) ApplyUpdate();
                    }
                    else if (manual)
                    {
                        MessageBox.Show(main.Visible ? main : null,
                            error != null ? "Não foi possível procurar atualização:\n" + error : "Você já está na versão mais recente (" + AppInfo.Version + ").",
                            "RGConnect", MessageBoxButtons.OK, error != null ? MessageBoxIcon.Warning : MessageBoxIcon.Information);
                    }
                }, null);
            });
        }

        /// <summary>
        /// Atualização sem perguntar: só para versão assinada com a chave embutida no app. A conexão não cai; o app reabre
        /// já na versão nova e avisa na bandeja. Se falhar, volta ao aviso normal com a pergunta.
        /// </summary>
        void InstallSilently(UpdateInfo info)
        {
            var url = cfg.PanelUrl;
            Task.Run(() =>
            {
                string error = null;
                try { Updater.DownloadAndInstall(url, info); }
                catch (Exception e) { error = e.Message; }
                ui.Post(_ =>
                {
                    if (error == null) { ExitApp(); return; }
                    availableUpdate = info;
                    miUpdate.Visible = true;
                    miUpdate.Text = "Atualizar para a versão " + info.Version;
                    balloonIsUpdate = true; balloonIsDiag = false; balloonAction = null;
                    tray.ShowBalloonTip(8000, "RGConnect", "Versão " + info.Version + " disponível. Clique aqui para atualizar.", ToolTipIcon.Info);
                }, null);
            });
        }

        void ApplyUpdate()
        {
            if (busy || availableUpdate == null) return;
            var info = availableUpdate;
            var ans = MessageBox.Show(main.Visible ? main : null,
                "Atualizar o RGConnect da versão " + AppInfo.Version + " para a " + info.Version + "?\n\n" +
                "A conexão com a rede não cai: só o aplicativo é reaberto.",
                "RGConnect", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (ans != DialogResult.Yes) return;
            try
            {
                RunBusy("Baixando a versão " + info.Version + "...", f => { Updater.DownloadAndInstall(cfg.PanelUrl, info); return true; });
                ExitApp();
            }
            catch (Exception e)
            {
                Error("A atualização falhou: " + e.Message);
            }
        }

        void ShareLan()
        {
            if (busy || !current.LoggedIn) return;
            bool viaOk = cfg.SiteId > 0 && cfg.SiteNetwork.Length > 0 && cfg.SiteNetwork == current.NetworkName;
            var lans = LocalLan.Detect();
            using (var f = new ShareLanForm(lans, viaOk, cfg.SharedRoutes))
            {
                var answer = f.ShowDialog(main);
                if (answer == DialogResult.Cancel) return;

                var routes = new List<string>();
                string shownList = "";
                if (answer == DialogResult.OK)
                {
                    var cidrs = new List<string>();
                    for (int i = 0; i < f.Lans.Items.Count && i < lans.Count; i++)
                        if (f.Lans.GetItemChecked(i)) cidrs.Add(lans[i].Cidr);
                    foreach (var extra in f.Extra.Text.Split(new[] { ',', ';', ' ' }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        var c = NormalizeCidr(extra.Trim());
                        if (c == null) { Error("Faixa inválida: " + extra.Trim() + "\nUse o formato 192.168.0.0/24."); return; }
                        if (!cidrs.Contains(c)) cidrs.Add(c);
                    }
                    if (cidrs.Count == 0) { Error("Marque pelo menos uma rede local ou informe uma faixa."); return; }
                    bool via = f.Via.Checked && viaOk;
                    foreach (var c in cidrs) routes.Add(via ? LocalLan.ToVia(cfg.SiteId, c) : c);
                    shownList = string.Join(", ", cidrs) + (via ? " (sem conflito)" : " (direto)");
                }

                var r = RunBusy(routes.Count > 0 ? "Compartilhando a rede local..." : "Parando de compartilhar...",
                    bf => TailscaleClient.AdvertiseRoutes(routes));
                if (r.Cancelled) return;
                if (!r.Ok) { Error("O cliente retornou erro:\n" + r.Output); return; }
                cfg.SharedRoutes = shownList;
                cfg.Save();
                if (routes.Count > 0)
                    MessageBox.Show(main, "Rede local anunciada: " + shownList + "\n\nAgora o administrador precisa aprovar no painel " +
                        "(rede da loja > Sub-redes desta máquina). Depois disso, os técnicos já conseguem acessar.",
                        "RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Information);
                else
                    MessageBox.Show(main, "Esta máquina parou de compartilhar a rede local.", "RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Information);
                Refresh();
            }
        }

        static string NormalizeCidr(string s)
        {
            var parts = s.Split('/');
            System.Net.IPAddress ip;
            int bits;
            if (parts.Length != 2 || !System.Net.IPAddress.TryParse(parts[0], out ip) || !int.TryParse(parts[1], out bits)) return null;
            if (ip.AddressFamily != System.Net.Sockets.AddressFamily.InterNetwork || bits < 8 || bits > 32) return null;
            var b = ip.GetAddressBytes();
            uint n = ((uint)b[0] << 24) | ((uint)b[1] << 16) | ((uint)b[2] << 8) | b[3];
            uint mask = bits == 0 ? 0 : 0xffffffffu << (32 - bits);
            n &= mask;
            if (!LocalLan.IsPrivate(n)) return null;
            return string.Format("{0}.{1}.{2}.{3}/{4}", n >> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255, bits);
        }

        void OpenPanel()
        {
            try { Process.Start(cfg.PanelUrl + "/entrar"); } catch (Exception e) { Error(e.Message); }
        }

        void Settings()
        {
            using (var f = new SettingsForm(cfg, IsStartupEnabled()))
            {
                if (f.ShowDialog(main) != DialogResult.OK) return;
                var url = f.PanelUrl.Text.Trim().TrimEnd('/');
                if (!url.StartsWith("https://", StringComparison.OrdinalIgnoreCase) && !url.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                    url = "https://" + url;
                if (url != cfg.PanelUrl) { cfg.PanelUrl = url; cfg.LoginServer = ""; }
                cfg.NotifyPeers = f.Notify.Checked;
                cfg.AutoReconnect = f.AutoReconnect.Checked;
                cfg.AutoUpdate = f.AutoUpdate.Checked;
                if (f.ReceiveFiles.Checked && !cfg.ReceiveFiles)
                {
                    // libera a porta no firewall do Windows (só para a faixa da VPN e só para este programa)
                    var exe = Application.ExecutablePath;
                    var r = RunBusy("Liberando o recebimento de arquivos...", bf => TailscaleClient.RunElevatedScript(FileTransfer.FirewallScript(exe), 30000));
                    if (r.Ok) cfg.ReceiveFiles = true;
                    else Error(r.Cancelled ? "O recebimento de arquivos continua desligado (o Windows não deu permissão)."
                        : "Não foi possível liberar o firewall do Windows para receber arquivos.");
                }
                else if (!f.ReceiveFiles.Checked) cfg.ReceiveFiles = false;
                cfg.Save();
                UpdateReceiver(current);
                SetStartup(f.Startup.Checked);
                DiagnoseSoon();
            }
        }

        public static bool IsStartupEnabled()
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(RunKey))
                    return k != null && k.GetValue(RunName) != null;
            }
            catch { return false; }
        }

        public static void SetStartup(bool on)
        {
            try
            {
                using (var k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (on) k.SetValue(RunName, "\"" + Application.ExecutablePath + "\" --minimized");
                    else if (k.GetValue(RunName) != null) k.DeleteValue(RunName);
                }
            }
            catch { }
        }

        void ExitApp()
        {
            if (receiver != null) receiver.Stop();
            FlushSessions();
            timer.Stop();
            updateTimer.Stop();
            diagTimer.Stop();
            tray.Visible = false;
            main.AllowClose = true;
            main.Close();
            ExitThread();
        }

        /// <summary>Ao fechar: encerra as sessões abertas e tenta enviar ao painel (no máximo 3 segundos, sem travar o fechamento).</summary>
        void FlushSessions()
        {
            try
            {
                connTracker.CloseAll(DateTime.UtcNow);
                var batch = connTracker.TakeFinished().Take(50).ToList();
                if (batch.Count == 0 || !current.Connected || string.IsNullOrEmpty(current.SelfIPv4) || string.IsNullOrEmpty(cfg.PanelUrl)) return;
                var ip = current.SelfIPv4;
                var url = cfg.PanelUrl;
                Task.Run(() => { try { PanelApi.ReportSessions(url, ip, batch); } catch (Exception) { } }).Wait(3000);
            }
            catch (Exception) { }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                tray.Dispose();
                timer.Dispose();
                foreach (var i in icons.Values) i.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
