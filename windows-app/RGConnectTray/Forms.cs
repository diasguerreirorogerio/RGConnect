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

        public JoinForm(string defaultHost, string currentNetwork)
        {
            UI.Dialog(this, "Entrar em uma rede");
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };

            flow.Controls.Add(UI.Label("Entrar em uma rede RGConnect", UI.Title));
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

            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, Width = 300, Margin = new Padding(0, 14, 0, 0) };
            var ok = UI.Button("Entrar", DialogResult.OK);
            var cancel = UI.Button("Cancelar", DialogResult.Cancel);
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(ok);
            flow.Controls.Add(buttons);
            AcceptButton = ok;
            CancelButton = cancel;

            Controls.Add(flow);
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
            flow.Controls.Add(Notify);
            flow.Controls.Add(Startup);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, Width = 360, Margin = new Padding(0, 14, 0, 0) };
            var ok = UI.Button("Salvar", DialogResult.OK);
            var cancel = UI.Button("Cancelar", DialogResult.Cancel);
            buttons.Controls.Add(cancel);
            buttons.Controls.Add(ok);
            flow.Controls.Add(buttons);
            AcceptButton = ok;
            CancelButton = cancel;
            Controls.Add(flow);
        }
    }

    /// <summary>Janela de espera enquanto um comando demora.</summary>
    public class BusyForm : Form
    {
        readonly Label msg;

        public BusyForm(string text)
        {
            UI.Dialog(this, "RGConnect");
            ControlBox = false;
            msg = new Label { Text = text, AutoSize = true, MaximumSize = new Size(340, 0), Font = UI.Base, Margin = new Padding(0, 0, 0, 10) };
            var bar = new ProgressBar { Style = ProgressBarStyle.Marquee, Width = 340, MarqueeAnimationSpeed = 25 };
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(msg);
            flow.Controls.Add(bar);
            Controls.Add(flow);
        }

        public void SetText(string text)
        {
            if (InvokeRequired) { BeginInvoke(new Action(() => SetText(text))); return; }
            msg.Text = text;
        }
    }
}
