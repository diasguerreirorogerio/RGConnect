using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace RGConnectTray
{
    /// <summary>
    /// Janela "Conversar com o suporte" (app 1.19+). Enquanto aberta, busca a conversa no painel a cada 5 segundos. Fecha pelo X; a próxima
    /// resposta da equipe abre de novo (pela consulta de cada minuto).
    /// </summary>
    public class ChatForm : Form
    {
        readonly TextBox history = new TextBox { Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Font = UI.Base, BackColor = SystemColors.Window, Dock = DockStyle.Fill };
        readonly TextBox input = new TextBox { Multiline = true, Font = UI.Base, MaxLength = Chat.MaxChars, ScrollBars = ScrollBars.Vertical, AcceptsReturn = true, Height = 56, Dock = DockStyle.Fill };
        readonly Label status = new Label { AutoSize = true, ForeColor = SystemColors.GrayText, Font = UI.Small, Margin = new Padding(0, 4, 0, 0) };
        readonly Button send = UI.Button("Enviar");
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = Chat.PollSeconds * 1000 };
        readonly List<ChatLine> lines = new List<ChatLine>();
        readonly Func<long, List<ChatLine>> poll;
        readonly Action<string> post;
        long lastId;
        int polling;
        int sending;

        /// <param name="poll">busca a conversa depois do id informado (roda fora da tela; pode lançar)</param>
        /// <param name="post">manda uma mensagem (roda fora da tela; pode lançar PanelException com a explicação)</param>
        public ChatForm(string machine, Func<long, List<ChatLine>> poll, Action<string> post)
        {
            this.poll = poll;
            this.post = post;
            Text = "Conversar com o suporte";
            Font = UI.Base;
            Icon = Icons.TrayIcon(IconState.On);
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = true;
            MinimizeBox = true;
            MaximizeBox = false;
            ClientSize = new Size(460, 440);
            MinimumSize = new Size(360, 320);
            Padding = new Padding(12);

            var grid = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 5 };
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            grid.RowStyles.Add(new RowStyle(SizeType.Absolute, 64));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            grid.Controls.Add(new Label { Text = "O suporte vê o nome desta máquina (" + machine + "). Não escreva senhas aqui.", AutoSize = true, MaximumSize = new Size(430, 0), Font = UI.Small, ForeColor = SystemColors.GrayText, Margin = new Padding(0, 0, 0, 6) }, 0, 0);
            grid.Controls.Add(history, 0, 1);
            grid.Controls.Add(input, 0, 2);
            var bottom = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, WrapContents = false, Dock = DockStyle.Fill, Margin = new Padding(0, 6, 0, 0) };
            var close = UI.Button("Fechar");
            close.Click += (s, e) => Close();
            bottom.Controls.Add(close);
            bottom.Controls.Add(send);
            grid.Controls.Add(bottom, 0, 3);
            grid.Controls.Add(status, 0, 4);
            Controls.Add(grid);

            history.Text = Chat.Render(lines);
            send.Click += (s, e) => Send();
            input.KeyDown += (s, e) =>
            {
                if (e.KeyCode == Keys.Enter && !e.Shift) { e.SuppressKeyPress = true; Send(); }
            };
            timer.Tick += (s, e) => Poll();
            Shown += (s, e) => { input.Focus(); Poll(); timer.Start(); };
            FormClosed += (s, e) => { timer.Stop(); timer.Dispose(); };
        }

        /// <summary>Busca o que há de novo agora (também chamado quando chega resposta pela consulta de cada minuto).</summary>
        public void Poll()
        {
            if (IsDisposed || Interlocked.Exchange(ref polling, 1) == 1) return;
            var after = lastId;
            Task.Run(() =>
            {
                List<ChatLine> fresh = null;
                string err = null;
                try { fresh = poll(after); } catch (Exception e) { err = e.Message; }
                try
                {
                    BeginInvoke((Action)(() =>
                    {
                        Interlocked.Exchange(ref polling, 0);
                        if (err != null) { status.Text = "Sem contato com o servidor agora. Tentando de novo..."; return; }
                        status.Text = "";
                        if (fresh.Count == 0) return;
                        lastId = Chat.Merge(lines, fresh);
                        history.Text = Chat.Render(lines);
                        history.SelectionStart = history.TextLength;
                        history.ScrollToCaret();
                    }));
                }
                catch (InvalidOperationException) { Interlocked.Exchange(ref polling, 0); }   // janela fechada no meio
            });
        }

        void Send()
        {
            var err = Chat.Validate(input.Text);
            if (err != null) { status.Text = err; return; }
            if (Interlocked.Exchange(ref sending, 1) == 1) return;
            var text = HelpDesk.Clean(input.Text, Chat.MaxChars);
            send.Enabled = false;
            status.Text = "Enviando...";
            Task.Run(() =>
            {
                string fail = null;
                try { post(text); } catch (Exception e) { fail = e.Message; }
                try
                {
                    BeginInvoke((Action)(() =>
                    {
                        Interlocked.Exchange(ref sending, 0);
                        send.Enabled = true;
                        if (fail != null) { status.Text = "Não foi enviada: " + fail; return; }
                        input.Clear();
                        status.Text = "";
                        Poll();
                    }));
                }
                catch (InvalidOperationException) { Interlocked.Exchange(ref sending, 0); }
            });
        }
    }
}
