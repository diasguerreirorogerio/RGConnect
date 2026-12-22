using System.Drawing;
using System.Windows.Forms;

namespace RGConnectTray
{
    /// <summary>Janela para digitar a senha do banco uma vez nesta máquina.</summary>
    public class PgPasswordForm : Form
    {
        public readonly TextBox Password = UI.Text("", true);
        public bool Saved;

        public PgPasswordForm(PgBackupConfig c)
        {
            UI.Dialog(this, "Backup do banco");
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = "Senha do banco para o backup", AutoSize = true, Font = UI.Title, UseMnemonic = false });
            flow.Controls.Add(new Label
            {
                Text = "O suporte ligou o backup do banco \"" + c.Db + "\" desta máquina, todo dia às " + c.Hour + "h. Digite a senha do usuário \""
                    + c.User + "\" do PostgreSQL. Ela fica guardada só neste computador, cifrada pelo Windows; o painel não vê.",
                AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Base, UseMnemonic = false, Margin = new Padding(0, 6, 0, 6),
            });
            Password.Width = 380;
            flow.Controls.Add(Password);
            var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = false, Size = new Size(380, 40), WrapContents = false, Margin = new Padding(0, 12, 0, 0) };
            var save = UI.Button("Salvar");
            var later = UI.Button("Agora não");
            save.Click += (s, e) => { if (Password.Text.Length == 0) return; Saved = true; Close(); };
            later.Click += (s, e) => Close();
            buttons.Controls.Add(save);
            buttons.Controls.Add(later);
            flow.Controls.Add(buttons);
            UI.Fill(this, flow);
            AutoSize = false;
            ClientSize = new Size(420, 250);
            AcceptButton = save;
            CancelButton = later;
        }
    }
}
