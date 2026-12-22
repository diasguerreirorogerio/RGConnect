using System;
using System.Drawing;
using System.Windows.Forms;

namespace RGConnectTray
{
    /// <summary>Utilitários para montar formulários simples em código.</summary>
    static class UI
    {
        public static readonly Font Base = new Font("Segoe UI", 9.75f);
        public static readonly Font Bold = new Font("Segoe UI", 9.75f, FontStyle.Bold);
        public static readonly Font Title = new Font("Segoe UI Semibold", 13f);
        public static readonly Font Small = new Font("Segoe UI", 8.5f);

        public static Label Label(string text, Font font = null)
        {
            return new Label { Text = text, AutoSize = true, Font = font ?? Base, Margin = new Padding(0, 8, 0, 2) };
        }

        public static TextBox Text(string value = "", bool password = false)
        {
            return new TextBox { Text = value, Font = Base, Width = 300, UseSystemPasswordChar = password, Margin = new Padding(0, 0, 0, 4) };
        }

        public static Button Button(string text, DialogResult result = DialogResult.None)
        {
            return new Button { Text = text, DialogResult = result, AutoSize = true, Font = Base, Padding = new Padding(8, 2, 8, 2) };
        }

        /// <summary>
        /// Coloca o conteúdo do diálogo. O Padding do formulário só vale para controles com Dock;
        /// sem isso o texto fica colado na borda da janela.
        /// </summary>
        public static void Fill(Form f, Control content)
        {
            content.Dock = DockStyle.Fill;
            f.Controls.Add(content);
        }

        public static void Dialog(Form f, string title)
        {
            f.Text = title;
            f.Font = Base;
            f.FormBorderStyle = FormBorderStyle.FixedDialog;
            f.MaximizeBox = false;
            f.MinimizeBox = false;
            f.ShowInTaskbar = false;
            f.StartPosition = FormStartPosition.CenterParent;
            f.AutoSize = true;
            f.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            f.Padding = new Padding(16);
            f.Icon = Icons.TrayIcon(IconState.On);
        }
    }

    public class JoinForm : Form
    {
        public readonly RadioButton ByPassword = new RadioButton { Text = "Nome e senha da rede", AutoSize = true, Checked = true, Font = UI.Base };
        public readonly RadioButton ByInvite = new RadioButton { Text = "Código de convite", AutoSize = true, Font = UI.Base };
        public readonly TextBox Network = UI.Text();
        public readonly TextBox Password = UI.Text("", true);
        public readonly TextBox Invite = UI.Text();
        public readonly TextBox Hostname = UI.Text();
        readonly Label lNet, lPass, lInvite;
        readonly Label title = UI.Label("Entrar em uma rede RGConnect", UI.Title);
        readonly Label note = new Label { AutoSize = true, MaximumSize = new Size(320, 0), ForeColor = Color.DarkGoldenrod, Font = UI.Small, Visible = false };

        public JoinForm(string defaultHost, string currentNetwork)
        {
            UI.Dialog(this, "Entrar em uma rede");
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };

            flow.Controls.Add(title);
            flow.Controls.Add(note);
            if (!string.IsNullOrEmpty(currentNetwork))
                flow.Controls.Add(new Label
                {
                    Text = "Esta máquina está na rede \"" + currentNetwork + "\" e vai trocar para a nova rede.",
                    AutoSize = true, MaximumSize = new Size(320, 0), ForeColor = Color.DarkGoldenrod, Font = UI.Small,
                });

            var radios = new FlowLayoutPanel { FlowDirection = FlowDirection.LeftToRight, AutoSize = true, Margin = new Padding(0, 8, 0, 0) };
            radios.Controls.Add(ByPassword);
            radios.Controls.Add(ByInvite);
            flow.Controls.Add(radios);

            lNet = UI.Label("Nome da rede");
            lPass = UI.Label("Senha da rede");
            lInvite = UI.Label("Código do convite");
            flow.Controls.Add(lNet); flow.Controls.Add(Network);
            flow.Controls.Add(lPass); flow.Controls.Add(Password);
            flow.Controls.Add(lInvite); flow.Controls.Add(Invite);

            flow.Controls.Add(UI.Label("Nome desta máquina na rede"));
            Hostname.Text = defaultHost;
            flow.Controls.Add(Hostname);
            flow.Controls.Add(new Label { Text = "Letras, números e hífen.", AutoSize = true, ForeColor = SystemColors.GrayText, Font = UI.Small });

            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Width = 300, Margin = new Padding(0, 14, 0, 0) };
            var ok = UI.Button("Entrar", DialogResult.OK);
            var cancel = UI.Button("Cancelar", DialogResult.Cancel);
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(ok);
            flow.Controls.Add(buttons);
            AcceptButton = ok;
            CancelButton = cancel;

            UI.Fill(this, flow);
            ByPassword.CheckedChanged += (s, e) => UpdateMode();
            UpdateMode();
            Network.CharacterCasing = CharacterCasing.Lower;
            Invite.CharacterCasing = CharacterCasing.Upper;

            ok.Click += (s, e) =>
            {
                string err = null;
                if (ByPassword.Checked && Network.Text.Trim().Length == 0) err = "Informe o nome da rede.";
                else if (ByPassword.Checked && Password.Text.Length == 0) err = "Informe a senha da rede.";
                else if (ByInvite.Checked && Invite.Text.Trim().Length == 0) err = "Informe o código do convite.";
                else if (Hostname.Text.Trim().Length == 0) err = "Informe o nome da máquina.";
                if (err != null)
                {
                    MessageBox.Show(this, err, "RGConnect", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    DialogResult = DialogResult.None;
                }
            };
        }

        /// <summary>
        /// Modo "mover para o servidor novo": a máquina continua na MESMA rede (nome fixo), só a senha precisa ser informada.
        /// </summary>
        public void UseMigration(string network, string fromHost, string toHost)
        {
            Text = "Mover para o servidor novo";
            title.Text = "Mover para o servidor novo";
            note.Text = "Esta máquina usa o servidor " + fromHost + ". Vai passar para " + toHost + ", na mesma rede. Informe a senha da rede para entrar de novo.";
            note.Visible = true;
            ByPassword.Checked = true;
            ByInvite.Visible = false;
            ByPassword.Visible = false;   // só há um jeito de entrar na migração: a senha da rede
            Network.Text = network;
            Network.ReadOnly = true;
            lNet.Text = "Rede (não muda)";
            AcceptButtonText("Mover");
            Password.Focus();
        }

        void AcceptButtonText(string text) { var b = AcceptButton as Button; if (b != null) b.Text = text; }

        public void UseInvite(string code)
        {
            ByInvite.Checked = true;
            Invite.Text = code;
        }

        void UpdateMode()
        {
            bool pw = ByPassword.Checked;
            lNet.Visible = Network.Visible = pw;
            lPass.Visible = Password.Visible = pw;
            lInvite.Visible = Invite.Visible = !pw;
        }
    }

    public class SettingsForm : Form
    {
        public readonly TextBox PanelUrl = UI.Text();
        public readonly CheckBox Notify = new CheckBox { Text = "Avisar quando máquinas ficarem online ou offline", AutoSize = true, Font = UI.Base };
        public readonly CheckBox Startup = new CheckBox { Text = "Iniciar o RGConnect junto com o Windows", AutoSize = true, Font = UI.Base };
        public readonly CheckBox AutoReconnect = new CheckBox { Text = "Religar sozinho se a VPN ficar desligada sem eu pedir", AutoSize = true, Font = UI.Base };
        public readonly CheckBox AutoUpdate = new CheckBox { Text = "Instalar versões novas sem perguntar (só versões assinadas)", AutoSize = true, Font = UI.Base };
        public readonly CheckBox ReceiveFiles = new CheckBox { Text = "Receber arquivos do suporte pela VPN", AutoSize = true, Font = UI.Base };

        public SettingsForm(AppConfig cfg, bool startup)
        {
            UI.Dialog(this, "Configurações");
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(UI.Label("Endereço do painel RGConnect"));
            PanelUrl.Text = cfg.PanelUrl;
            PanelUrl.Width = 360;
            flow.Controls.Add(PanelUrl);
            flow.Controls.Add(new Label { Text = "Normalmente já vem preenchido. Só altere se o servidor mudar.", AutoSize = true, ForeColor = SystemColors.GrayText, Font = UI.Small });
            Notify.Checked = cfg.NotifyPeers;
            Notify.Margin = new Padding(0, 12, 0, 0);
            Startup.Checked = startup;
            AutoReconnect.Checked = cfg.AutoReconnect;
            AutoUpdate.Checked = cfg.AutoUpdate;
            ReceiveFiles.Checked = cfg.ReceiveFiles;
            flow.Controls.Add(Notify);
            flow.Controls.Add(Startup);
            flow.Controls.Add(AutoReconnect);
            flow.Controls.Add(AutoUpdate);
            flow.Controls.Add(ReceiveFiles);
            flow.Controls.Add(new Label
            {
                Text = "Os arquivos chegam em Documentos\\Arquivos RGConnect. Só a equipe de suporte consegue mandar. " +
                       "Ao ligar, o Windows pede permissão de administrador uma vez, para liberar o firewall.",
                AutoSize = true, MaximumSize = new Size(360, 0), ForeColor = SystemColors.GrayText, Font = UI.Small,
            });
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Width = 360, Margin = new Padding(0, 14, 0, 0) };
            var ok = UI.Button("Salvar", DialogResult.OK);
            var cancel = UI.Button("Cancelar", DialogResult.Cancel);
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(ok);
            flow.Controls.Add(buttons);
            AcceptButton = ok;
            CancelButton = cancel;
            UI.Fill(this, flow);
        }
    }

    /// <summary>Pedido de ajuda: uma frase curta que chega ao suporte no Telegram e no WhatsApp.</summary>
    public class HelpRequestForm : Form
    {
        public readonly TextBox Message = new TextBox { Multiline = true, Font = UI.Base, Width = 360, Height = 90, MaxLength = HelpDesk.MaxChars, ScrollBars = ScrollBars.Vertical, AcceptsReturn = true };
        readonly Label error = new Label { AutoSize = true, ForeColor = Color.Firebrick, Font = UI.Small, Visible = false, MaximumSize = new Size(360, 0) };
        readonly Label counter = new Label { AutoSize = true, ForeColor = SystemColors.GrayText, Font = UI.Small };

        public HelpRequestForm(string machine)
        {
            UI.Dialog(this, "Pedir ajuda ao suporte");
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = "O que está acontecendo?", AutoSize = true, Font = UI.Bold, Margin = new Padding(0, 0, 0, 2) });
            flow.Controls.Add(new Label { Text = "O suporte recebe o pedido na hora, com o nome desta máquina (" + machine + ").", AutoSize = true, MaximumSize = new Size(360, 0), Font = UI.Small, ForeColor = SystemColors.GrayText, Margin = new Padding(0, 0, 0, 6) });
            flow.Controls.Add(Message);
            counter.Text = "0 de " + HelpDesk.MaxChars;
            Message.TextChanged += (s, e) => { counter.Text = Message.TextLength + " de " + HelpDesk.MaxChars; error.Visible = false; };
            flow.Controls.Add(counter);
            flow.Controls.Add(new Label { Text = "Não escreva senhas aqui.", AutoSize = true, ForeColor = SystemColors.GrayText, Font = UI.Small });
            flow.Controls.Add(error);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Width = 360, Margin = new Padding(0, 14, 0, 0) };
            var ok = UI.Button("Enviar pedido", DialogResult.OK);
            var cancel = UI.Button("Cancelar", DialogResult.Cancel);
            ok.Click += (s, e) =>
            {
                var err = HelpDesk.Validate(Message.Text);
                if (err == null) return;
                error.Text = err;
                error.Visible = true;
                DialogResult = DialogResult.None;
            };
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(ok);
            flow.Controls.Add(buttons);
            CancelButton = cancel;
            UI.Fill(this, flow);
        }
    }

    /// <summary>Mensagem do suporte mostrada na tela da loja. Fica por cima das outras janelas até a pessoa fechar.</summary>
    public class SupportMessageForm : Form
    {
        public SupportMessageForm(SupportMessage m)
        {
            UI.Dialog(this, "Mensagem do suporte");
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = HelpDesk.Header(m), AutoSize = true, ForeColor = SystemColors.GrayText, Font = UI.Small });
            flow.Controls.Add(new Label { Text = m.Text, AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Title, UseMnemonic = false, Margin = new Padding(0, 6, 0, 0) });
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Width = 380, Margin = new Padding(0, 16, 0, 0) };
            var ok = UI.Button("Entendi", DialogResult.OK);
            buttons.Controls.Add(ok);
            flow.Controls.Add(buttons);
            AcceptButton = ok;
            CancelButton = ok;
            UI.Fill(this, flow);
        }
    }

    /// <summary>
    /// Aviso de reinício pedido pelo suporte: por cima das outras janelas, com contagem. Não fecha pelo X: só "Reiniciar agora" ou
    /// "Adiar 15 minutos" (uma vez). Resultado: Postponed = true se adiou; senão reinicia quando a contagem acaba.
    /// </summary>
    public class RebootForm : Form
    {
        public bool Postponed;
        int left;
        readonly Label clock = new Label { AutoSize = false, Size = new Size(380, 56), Font = new Font("Segoe UI Semibold", 26f), Margin = new Padding(0, 10, 0, 0) };
        readonly Timer timer = new Timer { Interval = 1000 };
        bool done;

        public RebootForm(RebootOrder o)
        {
            UI.Dialog(this, "Reinício pedido pelo suporte");
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            left = o.Seconds;
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = Reboot.Message(o), AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Title, UseMnemonic = false });
            clock.Text = Reboot.Countdown(left);
            flow.Controls.Add(clock);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Width = 380, Margin = new Padding(0, 16, 0, 0) };
            var now = UI.Button("Reiniciar agora");
            now.Click += (s, e) => Finish(false);
            buttons.Controls.Add(now);
            if (o.CanPostpone)
            {
                var later = UI.Button("Adiar 15 minutos");
                later.Click += (s, e) => Finish(true);
                buttons.Controls.Add(later);
            }
            else flow.Controls.Add(new Label { Text = "O reinício já foi adiado uma vez.", AutoSize = true, Font = UI.Small, ForeColor = SystemColors.GrayText });
            flow.Controls.Add(buttons);
            UI.Fill(this, flow);
            // tamanho fixo: o AutoSize do FlowLayoutPanel no Mono deixava a linha dos botões de fora
            buttons.AutoSize = false;
            buttons.Size = new Size(380, 40);
            AutoSize = false;
            ClientSize = new Size(420, 260);
            timer.Tick += (s, e) => { left--; clock.Text = Reboot.Countdown(left); if (left <= 0) Finish(false); };
            Shown += (s, e) => timer.Start();
            FormClosing += (s, e) => { if (!done && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
        }

        void Finish(bool postpone)
        {
            if (done) return;
            done = true;
            timer.Stop();
            Postponed = postpone;
            Close();
        }

        protected override void Dispose(bool disposing) { if (disposing) timer.Dispose(); base.Dispose(disposing); }
    }

    /// <summary>
    /// Pergunta da loja antes do print: Enviar ou Não enviar, com contagem. Sem resposta até o fim da contagem, nada sai (Answer = null).
    /// </summary>
    public class ScreenshotAskForm : Form
    {
        public bool? Answer;
        int left;
        readonly Label clock = new Label { AutoSize = false, Size = new Size(380, 24), Font = UI.Small, ForeColor = SystemColors.GrayText };
        readonly Timer timer = new Timer { Interval = 1000 };

        public ScreenshotAskForm(ScreenshotOrder o)
        {
            UI.Dialog(this, "Pedido do suporte");
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            left = o.Seconds;
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = Screenshot.Question(o), AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Title, UseMnemonic = false });
            clock.Text = Tick();
            flow.Controls.Add(clock);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = false, Size = new Size(380, 40), WrapContents = false, Margin = new Padding(0, 12, 0, 0) };
            var yes = UI.Button("Enviar");
            var no = UI.Button("Não enviar");
            yes.Click += (s, e) => { Answer = true; Close(); };
            no.Click += (s, e) => { Answer = false; Close(); };
            buttons.Controls.Add(yes);
            buttons.Controls.Add(no);
            flow.Controls.Add(buttons);
            UI.Fill(this, flow);
            AutoSize = false;
            ClientSize = new Size(420, 230);
            // Enter não envia sem querer: o botão padrão é "Não enviar"
            AcceptButton = no;
            CancelButton = no;
            timer.Tick += (s, e) => { left--; clock.Text = Tick(); if (left <= 0) { Answer = null; Close(); } };
            Shown += (s, e) => timer.Start();
            FormClosed += (s, e) => timer.Stop();
        }

        string Tick() { return "Sem resposta em " + Reboot.Countdown(left) + ", nada é enviado."; }

        protected override void Dispose(bool disposing) { if (disposing) timer.Dispose(); base.Dispose(disposing); }
    }

    /// <summary>Primeira ação rápida nesta máquina (ou serviço novo): pergunta se pode preparar a tarefa do Windows (pede o UAC).</summary>
    public class QuickPrepareForm : Form
    {
        public bool? Answer;
        int left = 120;
        readonly Label clock = new Label { AutoSize = false, Size = new Size(380, 24), Font = UI.Small, ForeColor = SystemColors.GrayText };
        readonly Timer timer = new Timer { Interval = 1000 };

        public QuickPrepareForm(QuickOrder o)
        {
            UI.Dialog(this, "Ações rápidas do suporte");
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = QuickActions.Question(o), AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Base, UseMnemonic = false });
            clock.Text = Tick();
            flow.Controls.Add(clock);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = false, Size = new Size(380, 40), WrapContents = false, Margin = new Padding(0, 12, 0, 0) };
            var yes = UI.Button("Preparar");
            var no = UI.Button("Agora não");
            yes.Click += (s, e) => { Answer = true; Close(); };
            no.Click += (s, e) => { Answer = false; Close(); };
            buttons.Controls.Add(yes);
            buttons.Controls.Add(no);
            flow.Controls.Add(buttons);
            UI.Fill(this, flow);
            AutoSize = false;
            ClientSize = new Size(420, 230);
            AcceptButton = no;
            CancelButton = no;
            timer.Tick += (s, e) => { left--; clock.Text = Tick(); if (left <= 0) { Answer = null; Close(); } };
            Shown += (s, e) => timer.Start();
            FormClosed += (s, e) => timer.Stop();
        }

        string Tick() { return "Sem resposta em " + Reboot.Countdown(left) + ", nada é feito."; }

        protected override void Dispose(bool disposing) { if (disposing) timer.Dispose(); base.Dispose(disposing); }
    }

    /// <summary>Pedido de acesso da equipe (redes com a autorização da loja ligada): Permitir ou Negar, com 2 minutos para responder.</summary>
    public class ConsentForm : Form
    {
        public bool? Answer;
        int left;
        readonly Label clock = new Label { AutoSize = false, Size = new Size(380, 24), Font = UI.Small, ForeColor = SystemColors.GrayText };
        readonly Timer timer = new Timer { Interval = 1000 };

        public ConsentForm(ConsentOrder o)
        {
            UI.Dialog(this, "Pedido de acesso do suporte");
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            left = o.Seconds;
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = Consent.Question(o), AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Title, UseMnemonic = false });
            var why = Consent.ReasonLine(o);
            if (why.Length > 0) flow.Controls.Add(new Label { Text = why, AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Base, UseMnemonic = false, Margin = new Padding(0, 6, 0, 0) });
            clock.Text = Tick();
            flow.Controls.Add(clock);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = false, Size = new Size(380, 40), WrapContents = false, Margin = new Padding(0, 12, 0, 0) };
            var yes = UI.Button("Permitir");
            var no = UI.Button("Negar");
            yes.Click += (s, e) => { Answer = true; Close(); };
            no.Click += (s, e) => { Answer = false; Close(); };
            buttons.Controls.Add(yes);
            buttons.Controls.Add(no);
            flow.Controls.Add(buttons);
            UI.Fill(this, flow);
            AutoSize = false;
            ClientSize = new Size(420, why.Length > 0 ? 265 : 230);
            // Enter não permite sem querer: o botão padrão é "Negar"
            AcceptButton = no;
            CancelButton = no;
            timer.Tick += (s, e) => { left--; clock.Text = Tick(); if (left <= 0) { Answer = null; Close(); } };
            Shown += (s, e) => timer.Start();
            FormClosed += (s, e) => timer.Stop();
        }

        string Tick() { return "Sem resposta em " + Reboot.Countdown(left) + ", o acesso não é liberado."; }

        protected override void Dispose(bool disposing) { if (disposing) timer.Dispose(); base.Dispose(disposing); }
    }

    /// <summary>Escolha das redes locais que esta máquina vai oferecer como sub-rede.</summary>
    public class ShareLanForm : Form
    {
        public readonly CheckedListBox Lans = new CheckedListBox { Width = 380, Height = 90, Font = UI.Base, CheckOnClick = true };
        public readonly TextBox Extra = UI.Text();
        public readonly RadioButton Via = new RadioButton { Text = "Sem conflito (4via6): recomendado", AutoSize = true, Font = UI.Base, Checked = true };
        public readonly RadioButton Direct = new RadioButton { Text = "Direto (IPv4): só se a faixa for única entre as lojas", AutoSize = true, Font = UI.Base };

        public ShareLanForm(System.Collections.Generic.List<LanInfo> lans, bool viaAvailable, string currentShared)
        {
            UI.Dialog(this, "Compartilhar a rede local");
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(UI.Label("Compartilhar a rede local desta máquina", UI.Title));
            flow.Controls.Add(new Label
            {
                Text = "Os técnicos da rede de suporte e as máquinas da mesma rede passam a acessar os equipamentos da rede local " +
                       "(impressoras, PDVs, câmeras, outros computadores). O administrador precisa aprovar no painel.",
                AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Small, ForeColor = SystemColors.GrayText,
            });
            if (!string.IsNullOrEmpty(currentShared))
                flow.Controls.Add(new Label { Text = "Compartilhando agora: " + currentShared, AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Small, ForeColor = Color.DarkGreen });

            flow.Controls.Add(UI.Label("Redes locais encontradas"));
            foreach (var l in lans) Lans.Items.Add(l.Cidr + "   (" + l.Interface + ", este PC: " + l.LocalIp + ")", lans.Count == 1);
            if (lans.Count == 0) Lans.Items.Add("(nenhuma rede local privada encontrada)");
            Lans.Enabled = lans.Count > 0;
            flow.Controls.Add(Lans);
            flow.Controls.Add(UI.Label("Outra faixa (opcional)"));
            Extra.Width = 380;
            flow.Controls.Add(Extra);
            flow.Controls.Add(new Label { Text = "Ex.: 192.168.10.0/24. Separe várias por vírgula.", AutoSize = true, Font = UI.Small, ForeColor = SystemColors.GrayText });

            flow.Controls.Add(UI.Label("Modo"));
            flow.Controls.Add(Via);
            flow.Controls.Add(Direct);
            if (!viaAvailable)
            {
                Via.Enabled = false;
                Via.Checked = false;
                Direct.Checked = true;
                flow.Controls.Add(new Label
                {
                    Text = "O modo sem conflito fica disponível quando a máquina entra na rede pelo próprio app.",
                    AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Small, ForeColor = Color.DarkGoldenrod,
                });
            }

            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Width = 380, Margin = new Padding(0, 14, 0, 0) };
            var ok = UI.Button("Compartilhar", DialogResult.OK);
            var cancel = UI.Button("Cancelar", DialogResult.Cancel);
            var stop = UI.Button("Parar de compartilhar", DialogResult.Abort);
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(ok);
            buttons.Controls.Add(stop);
            flow.Controls.Add(buttons);
            AcceptButton = ok;
            CancelButton = cancel;
            UI.Fill(this, flow);
        }
    }

    /// <summary>Janela de espera enquanto um comando demora.</summary>
    public class BusyForm : Form
    {
        readonly Label msg;
        readonly Button cancel = new Button { Text = "Cancelar", AutoSize = true, Visible = false, Font = UI.Base, Margin = new Padding(0, 10, 0, 0) };
        volatile bool cancelRequested;

        public bool CancelRequested { get { return cancelRequested; } }

        /// <summary>Mostra o botão Cancelar (para esperas longas, como a aprovação do administrador).</summary>
        public void AllowCancel()
        {
            if (InvokeRequired) { BeginInvoke(new Action(AllowCancel)); return; }
            cancel.Visible = true;
        }

        public BusyForm(string text)
        {
            UI.Dialog(this, "RGConnect");
            ControlBox = false;
            msg = new Label { Text = text, AutoSize = true, MaximumSize = new Size(340, 0), Font = UI.Base, Margin = new Padding(0, 0, 0, 10) };
            var bar = new ProgressBar { Style = ProgressBarStyle.Marquee, Width = 340, MarqueeAnimationSpeed = 25 };
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(msg);
            flow.Controls.Add(bar);
            flow.Controls.Add(cancel);
            cancel.Click += (s, e) => { cancelRequested = true; cancel.Enabled = false; SetText("Cancelando..."); };
            UI.Fill(this, flow);
        }

        public void SetText(string text)
        {
            if (InvokeRequired) { BeginInvoke(new Action(() => SetText(text))); return; }
            msg.Text = text;
        }
    }
}
