using System;
using System.Drawing;
using System.Windows.Forms;

namespace RGConnectTray
{
    /// <summary>
    /// Pergunta do suporte na tela da loja, com prazo (scripts e instalações que a rede pede para a loja autorizar). Por cima das outras
    /// janelas; Enter e Esc respondem "Negar"; sem resposta no prazo, Answer fica null.
    /// </summary>
    public class AskForm : Form
    {
        public bool? Answer;
        int left;
        readonly string noAnswer;
        readonly Label clock = new Label { AutoSize = false, Size = new Size(380, 24), Font = UI.Small, ForeColor = SystemColors.GrayText };
        readonly Timer timer = new Timer { Interval = 1000 };

        public AskForm(string title, string question, string detail, int seconds, string noAnswerText)
        {
            UI.Dialog(this, title);
            TopMost = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            left = seconds;
            noAnswer = noAnswerText;
            var flow = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
            flow.Controls.Add(new Label { Text = question, AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Title, UseMnemonic = false });
            if (!string.IsNullOrEmpty(detail)) flow.Controls.Add(new Label { Text = detail, AutoSize = true, MaximumSize = new Size(380, 0), Font = UI.Base, UseMnemonic = false, Margin = new Padding(0, 6, 0, 0) });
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
            ClientSize = new Size(420, string.IsNullOrEmpty(detail) ? 230 : 280);
            AcceptButton = no;
            CancelButton = no;
            timer.Tick += (s, e) => { left--; clock.Text = Tick(); if (left <= 0) { Answer = null; Close(); } };
            Shown += (s, e) => timer.Start();
            FormClosed += (s, e) => timer.Stop();
        }

        string Tick() { return "Sem resposta em " + Reboot.Countdown(left) + ", " + noAnswer; }

        protected override void Dispose(bool disposing) { if (disposing) timer.Dispose(); base.Dispose(disposing); }
    }
}
