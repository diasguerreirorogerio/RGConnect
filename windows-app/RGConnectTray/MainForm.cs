using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Linq;
using System.Windows.Forms;

namespace RGConnectTray
{
    /// <summary>Janela principal no estilo Hamachi: estado, IP próprio e lista de máquinas da rede.</summary>
    public class MainForm : Form
    {
        public event EventHandler JoinRequested;
        public event EventHandler ToggleRequested;
        public event EventHandler LeaveRequested;
        public event EventHandler PanelRequested;
        public event EventHandler SettingsRequested;
        public event EventHandler ExitRequested;
        public event EventHandler RefreshRequested;
        public event EventHandler ShareLanRequested;
        public event EventHandler DiagnosticsRequested;
        public event EventHandler MigrateRequested;
        public event EventHandler UpdateRequested;
        public event Action<Peer> SendFileRequested;

        public bool AllowClose;

        readonly PictureBox logo = new PictureBox { Size = new Size(48, 48), SizeMode = PictureBoxSizeMode.Zoom, Margin = new Padding(0, 0, 10, 0) };
        readonly Label lblName = new Label { AutoSize = true, Font = UI.Title };
        readonly LinkLabel lblIp = new LinkLabel { AutoSize = true, Font = UI.Base, LinkBehavior = LinkBehavior.HoverUnderline };
        readonly Label lblNet = new Label { AutoSize = true, Font = UI.Small, ForeColor = SystemColors.GrayText };
        readonly Button btnPower = new Button { Size = new Size(120, 36), Font = UI.Bold, FlatStyle = FlatStyle.Flat };
        readonly ListView list = new ListView
        {
            View = View.Details, FullRowSelect = true, HideSelection = false, MultiSelect = false,
            Dock = DockStyle.Fill, Font = UI.Base, BorderStyle = BorderStyle.None, ShowItemToolTips = true,
        };
        readonly ToolStripStatusLabel statusText = new ToolStripStatusLabel { Spring = true, TextAlign = ContentAlignment.MiddleLeft };
        // aparece quando a verificação da máquina encontra algo; clicar abre "Verificar esta máquina"
        readonly ToolStripStatusLabel statusWarn = new ToolStripStatusLabel
        {
            IsLink = true, Visible = false, LinkBehavior = LinkBehavior.HoverUnderline,
            LinkColor = Color.FromArgb(0xb4, 0x5f, 0x06), ActiveLinkColor = Color.FromArgb(0xb4, 0x5f, 0x06), VisitedLinkColor = Color.FromArgb(0xb4, 0x5f, 0x06),
        };
        readonly ToolStripMenuItem miToggle = new ToolStripMenuItem("Ligar");
        readonly ToolStripMenuItem miLeave = new ToolStripMenuItem("Sair da rede...");
        readonly ToolStripMenuItem miShare = new ToolStripMenuItem("Compartilhar a rede local desta máquina...");
        readonly ToolStripMenuItem miMigrate = new ToolStripMenuItem("Mover para o servidor novo...") { Visible = false };
        readonly ListViewGroup gOnline = new ListViewGroup("online", "Online");
        readonly ListViewGroup gOffline = new ListViewGroup("offline", "Offline");
        readonly ToolTip tip = new ToolTip();

        Status last;

        public MainForm()
        {
            Text = "RGConnect";
            Font = UI.Base;
            Icon = Icons.TrayIcon(IconState.On);
            StartPosition = FormStartPosition.CenterScreen;
            Size = new Size(460, 600);
            MinimumSize = new Size(380, 400);

            // menu
            var menu = new MenuStrip { Font = UI.Base };
            var mRede = new ToolStripMenuItem("Rede");
            mRede.DropDownItems.Add(new ToolStripMenuItem("Entrar em uma rede...", null, (s, e) => Raise(JoinRequested)));
            mRede.DropDownItems.Add(miToggle);
            mRede.DropDownItems.Add(new ToolStripSeparator());
            mRede.DropDownItems.Add(miShare);
            mRede.DropDownItems.Add(miMigrate);
            miMigrate.Click += (s, e) => Raise(MigrateRequested);
            miShare.Click += (s, e) => Raise(ShareLanRequested);
            mRede.DropDownItems.Add(new ToolStripSeparator());
            mRede.DropDownItems.Add(miLeave);
            miToggle.Click += (s, e) => Raise(ToggleRequested);
            miLeave.Click += (s, e) => Raise(LeaveRequested);
            var mFerr = new ToolStripMenuItem("Ferramentas");
            mFerr.DropDownItems.Add(new ToolStripMenuItem("Atualizar lista", null, (s, e) => Raise(RefreshRequested)) { ShortcutKeys = Keys.F5 });
            mFerr.DropDownItems.Add(new ToolStripMenuItem("Abrir painel web", null, (s, e) => Raise(PanelRequested)));
            mFerr.DropDownItems.Add(new ToolStripMenuItem("Verificar esta máquina...", null, (s, e) => Raise(DiagnosticsRequested)));
            mFerr.DropDownItems.Add(new ToolStripMenuItem("Configurações...", null, (s, e) => Raise(SettingsRequested)));
            mFerr.DropDownItems.Add(new ToolStripMenuItem("Procurar atualização", null, (s, e) => Raise(UpdateRequested)));
            mFerr.DropDownItems.Add(new ToolStripSeparator());
            mFerr.DropDownItems.Add(new ToolStripMenuItem("Fechar o RGConnect", null, (s, e) => Raise(ExitRequested)));
            var mAjuda = new ToolStripMenuItem("Ajuda");
            mAjuda.DropDownItems.Add(new ToolStripMenuItem("Sobre", null, (s, e) => MessageBox.Show(this,
                "RGConnect " + AppInfo.Version + "\nRede privada no estilo Hamachi.\n\nUsa o cliente Tailscale (WireGuard) com o servidor RGConnect.\n" +
                "A janela pode ser fechada: o RGConnect continua na bandeja, perto do relógio.",
                "Sobre o RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Information)));
            menu.Items.Add(mRede);
            menu.Items.Add(mFerr);
            menu.Items.Add(mAjuda);
            MainMenuStrip = menu;

            // topo
            var header = new TableLayoutPanel { Dock = DockStyle.Top, Height = 84, ColumnCount = 3, Padding = new Padding(12, 10, 12, 6), BackColor = SystemColors.Window };
            header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            var info = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false, Margin = new Padding(0) };
            info.Controls.Add(lblName);
            info.Controls.Add(lblIp);
            info.Controls.Add(lblNet);
            lblName.Margin = new Padding(0);
            lblIp.Margin = new Padding(2, 0, 0, 0);
            lblNet.Margin = new Padding(2, 0, 0, 0);
            header.Controls.Add(logo, 0, 0);
            header.Controls.Add(info, 1, 0);
            header.Controls.Add(btnPower, 2, 0);
            btnPower.Anchor = AnchorStyles.Right;
            btnPower.FlatAppearance.BorderSize = 0;
            btnPower.ForeColor = Color.White;
            btnPower.Cursor = Cursors.Hand;
            btnPower.Click += (s, e) => Raise(ToggleRequested);
            lblIp.LinkClicked += (s, e) => { if (last != null && last.SelfIPv4.Length > 0) Copy(last.SelfIPv4, lblIp); };
            tip.SetToolTip(lblIp, "Clique para copiar o IP desta máquina");

            // lista
            list.Columns.Add("Máquina", 150);
            list.Columns.Add("IP", 110);
            list.Columns.Add("Status", 115);
            list.Columns.Add("Sistema", 105);
            list.Groups.Add(gOnline);
            list.Groups.Add(gOffline);
            var images = new ImageList { ImageSize = new Size(16, 16), ColorDepth = ColorDepth.Depth32Bit };
            images.Images.Add("on", Icons.Dot(Icons.StateColor(IconState.On), 16));
            images.Images.Add("off", Icons.Dot(Icons.StateColor(IconState.Off), 16));
            list.SmallImageList = images;
            list.ContextMenuStrip = BuildPeerMenu();
            list.DoubleClick += (s, e) => { var p = Selected(); if (p != null) Copy(p.IPv4, null); };
            list.Resize += (s, e) => FitColumns();

            var status = new StatusStrip { Font = UI.Small, SizingGrip = false };
            status.Items.Add(statusText);
            status.Items.Add(statusWarn);
            statusWarn.Click += (s, e) => Raise(DiagnosticsRequested);

            var sep = new Panel { Dock = DockStyle.Top, Height = 1, BackColor = SystemColors.ControlLight };
            Controls.Add(list);
            Controls.Add(sep);
            Controls.Add(header);
            Controls.Add(menu);
            Controls.Add(status);

            Render(new Status());
        }

        /// <summary>Mostra "Rede > Mover para o servidor novo" só quando a verificação achou que esta máquina usa o servidor antigo.</summary>
        public void SetMigrationAvailable(bool yes) { miMigrate.Visible = yes; }

        /// <summary>Mostra, na barra de baixo, quantos pontos a verificação da máquina encontrou (0 esconde).</summary>
        public void SetProblems(int n)
        {
            statusWarn.Visible = n > 0;
            statusWarn.Text = "\u26A0 " + n + (n == 1 ? " problema" : " problemas") + ": clique para ver";
        }

        void Raise(EventHandler h) { if (h != null) h(this, EventArgs.Empty); }

        ContextMenuStrip BuildPeerMenu()
        {
            var m = new ContextMenuStrip { Font = UI.Base };
            var rdp = new ToolStripMenuItem("Área de Trabalho Remota", null, (s, e) => OnPeer(p => Start("mstsc.exe", "/v:" + p.IPv4)));
            var files = new ToolStripMenuItem("Abrir pastas compartilhadas", null, (s, e) => OnPeer(p => Start("explorer.exe", "\\\\" + p.IPv4)));
            var web = new ToolStripMenuItem("Abrir no navegador", null, (s, e) => OnPeer(p => Start("http://" + p.IPv4, null)));
            var ping = new ToolStripMenuItem("Ping", null, (s, e) => OnPeer(p => Start("cmd.exe", "/k ping -t " + p.IPv4)));
            var send = new ToolStripMenuItem("Enviar arquivo...", null, (s, e) => OnPeer(p => { if (SendFileRequested != null) SendFileRequested(p); }));
            var cip = new ToolStripMenuItem("Copiar IP", null, (s, e) => OnPeer(p => Copy(p.IPv4, null)));
            var cname = new ToolStripMenuItem("Copiar nome", null, (s, e) => OnPeer(p => Copy(p.DnsName.Length > 0 ? p.DnsName : p.Name, null)));
            var subnets = new ToolStripMenuItem("Sub-redes desta máquina");
            m.Items.AddRange(new ToolStripItem[] { cip, cname, new ToolStripSeparator(), rdp, files, web, ping, send, new ToolStripSeparator(), subnets });
            m.Opening += (s, e) =>
            {
                var p = Selected();
                if (p == null) { e.Cancel = true; return; }
                send.Enabled = p.Online;
                subnets.DropDownItems.Clear();
                subnets.Visible = p.Routes.Count > 0;
                foreach (var r in p.Routes)
                {
                    string example;
                    var text = Routes.Describe(r, out example);
                    var item = new ToolStripMenuItem(text);
                    item.DropDownItems.Add(new ToolStripMenuItem("Copiar exemplo de endereço: " + example, null, (s2, e2) => Copy(example, null)));
                    item.DropDownItems.Add(new ToolStripMenuItem("Área de Trabalho Remota em...", null, (s2, e2) =>
                    {
                        var host = Prompt("Endereço na sub-rede (ex.: " + example + "):", example);
                        if (!string.IsNullOrEmpty(host)) Start("mstsc.exe", "/v:" + host);
                    }));
                    item.DropDownItems.Add(new ToolStripMenuItem("Ping em...", null, (s2, e2) =>
                    {
                        var host = Prompt("Endereço na sub-rede (ex.: " + example + "):", example);
                        if (!string.IsNullOrEmpty(host)) Start("cmd.exe", "/k ping -t " + host);
                    }));
                    subnets.DropDownItems.Add(item);
                }
            };
            return m;
        }

        string Prompt(string label, string value)
        {
            using (var f = new Form())
            {
                UI.Dialog(f, "RGConnect");
                var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
                flow.Controls.Add(UI.Label(label));
                var tb = UI.Text(value);
                flow.Controls.Add(tb);
                var ok = UI.Button("OK", DialogResult.OK);
                var cancel = UI.Button("Cancelar", DialogResult.Cancel);
                var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Width = 300, Margin = new Padding(0, 10, 0, 0) };
                buttons.Controls.Add(cancel);
                buttons.Controls.Add(ok);
                flow.Controls.Add(buttons);
                UI.Fill(f, flow);
                f.AcceptButton = ok;
                f.CancelButton = cancel;
                return f.ShowDialog(this) == DialogResult.OK ? tb.Text.Trim() : null;
            }
        }

        Peer Selected()
        {
            if (list.SelectedItems.Count == 0) return null;
            return list.SelectedItems[0].Tag as Peer;
        }

        void OnPeer(Action<Peer> a)
        {
            var p = Selected();
            if (p != null && p.IPv4.Length > 0) a(p);
        }

        void Start(string file, string args)
        {
            try
            {
                if (args == null) Process.Start(file);
                else Process.Start(file, args);
            }
            catch (Exception e)
            {
                MessageBox.Show(this, e.Message, "RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        void Copy(string text, Control anchor)
        {
            if (string.IsNullOrEmpty(text)) return;
            try
            {
                Clipboard.SetText(text);
                statusText.Text = "Copiado: " + text;
            }
            catch { }
        }

        void FitColumns()
        {
            int w = list.ClientSize.Width - list.Columns[1].Width - list.Columns[2].Width - list.Columns[3].Width - 4;
            if (w > 80) list.Columns[0].Width = w;
        }

        public static string Ago(DateTime? utc)
        {
            if (utc == null) return "offline";
            var s = (DateTime.UtcNow - utc.Value).TotalSeconds;
            if (s < 120) return "visto agora";
            if (s < 3600) return "há " + (int)(s / 60) + " min";
            if (s < 86400) return "há " + (int)(s / 3600) + " h";
            return "há " + (int)(s / 86400) + " dias";
        }

        public void Render(Status st)
        {
            last = st;
            IconState state;
            string power;
            Color powerColor;

            if (!st.Installed)
            {
                state = IconState.Off;
                lblName.Text = "Cliente não instalado";
                lblIp.Text = "";
                lblNet.Text = "Clique em Instalar para começar.";
                power = "Instalar"; powerColor = Color.FromArgb(31, 111, 235);
            }
            else if (!st.ServiceOk)
            {
                state = IconState.Error;
                lblName.Text = "Serviço parado";
                lblIp.Text = "";
                lblNet.Text = "O serviço do Tailscale não respondeu. " + st.Error;
                power = "Ligar"; powerColor = Color.FromArgb(46, 160, 67);
            }
            else if (st.BackendState == "NeedsLogin" || st.BackendState == "NoState" || st.BackendState.Length == 0)
            {
                state = IconState.Off;
                lblName.Text = "Fora de uma rede";
                lblIp.Text = "";
                lblNet.Text = "Clique em Entrar para escolher a rede.";
                power = "Entrar"; powerColor = Color.FromArgb(31, 111, 235);
            }
            else
            {
                bool on = st.Connected;
                state = on ? IconState.On : (st.BackendState == "Starting" ? IconState.Connecting : IconState.Off);
                lblName.Text = st.SelfName.Length > 0 ? st.SelfName : st.SelfHost;
                lblIp.Text = st.SelfIPv4.Length > 0 ? st.SelfIPv4 + (on ? "" : "  (desligado)") : "";
                lblNet.Text = st.NetworkDisplay.Length > 0 ? "Rede: " + st.NetworkDisplay : "";
                power = on ? "Desligar" : "Ligar";
                powerColor = on ? Color.FromArgb(90, 99, 112) : Color.FromArgb(46, 160, 67);
            }

            logo.Image = Icons.Logo(48, state);
            btnPower.Text = power;
            btnPower.BackColor = powerColor;
            miToggle.Text = st.Connected ? "Desligar" : "Ligar";
            miToggle.Enabled = st.Installed && st.LoggedIn;
            miLeave.Enabled = st.Installed && st.LoggedIn;
            miShare.Enabled = st.Installed && st.LoggedIn;

            // lista de máquinas (preserva a seleção)
            string selectedId = Selected() != null ? Selected().Id : null;
            list.BeginUpdate();
            list.Items.Clear();
            foreach (var p in st.Peers)
            {
                var it = new ListViewItem(p.Name)
                {
                    Tag = p,
                    ImageKey = p.Online ? "on" : "off",
                    Group = p.Online ? gOnline : gOffline,
                    ToolTipText = p.DnsName,
                };
                if (p.Routes.Count > 0)
                {
                    var lines = new List<string>();
                    foreach (var r in p.Routes) { string ex; lines.Add(Routes.Describe(r, out ex) + "  ex.: " + ex); }
                    it.ToolTipText = p.DnsName + "\nDá acesso às sub-redes:\n" + string.Join("\n", lines);
                }
                it.SubItems.Add(p.IPv4);
                it.SubItems.Add(p.Online ? Latency.StatusText(p) : Ago(p.LastSeen));
                if (p.Online && p.LatencyMs >= 0 && !p.LatencyDirect)
                    it.ToolTipText += "\nConexão passando pelo servidor retransmissor (mais lenta que a direta).";
                it.SubItems.Add(OsName(p.OS) + (p.Routes.Count > 0 ? " + LAN" : ""));
                if (!p.Online) it.ForeColor = SystemColors.GrayText;
                list.Items.Add(it);
                if (p.Id == selectedId) it.Selected = true;
            }
            list.EndUpdate();
            int online = st.Peers.Count(p => p.Online);
            gOnline.Header = "Online (" + online + ")";
            gOffline.Header = "Offline (" + (st.Peers.Count - online) + ")";
            FitColumns();

            if (st.Connected)
                statusText.Text = st.Peers.Count == 0
                    ? "Conectado. Nenhuma outra máquina na rede ainda."
                    : "Conectado. " + online + " de " + st.Peers.Count + " máquinas online.";
            else if (st.Installed && st.LoggedIn)
                statusText.Text = "Desligado. Clique em Ligar para voltar à rede.";
            else
                statusText.Text = "";
        }

        static string OsName(string os)
        {
            switch ((os ?? "").ToLowerInvariant())
            {
                case "windows": return "Windows";
                case "linux": return "Linux";
                case "macos": return "macOS";
                case "android": return "Android";
                case "ios": return "iOS";
                default: return os ?? "";
            }
        }

        public void ShowStatusMessage(string text)
        {
            statusText.Text = text;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!AllowClose && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
                return;
            }
            base.OnFormClosing(e);
        }
    }
}
