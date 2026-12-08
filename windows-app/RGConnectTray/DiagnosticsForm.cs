using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Windows.Forms;

namespace RGConnectTray
{
    /// <summary>Janela "Verificar esta máquina": uma linha por verificação, com o que fazer quando algo está errado.</summary>
    public class DiagnosticsForm : Form
    {
        public event EventHandler RerunRequested;
        /// <summary>O usuário clicou no botão de uma verificação (ex.: "migrar").</summary>
        public event Action<string> ActionRequested;

        readonly FlowLayoutPanel rows = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoScroll = true,
            Padding = new Padding(8, 4, 8, 4), BackColor = SystemColors.Window,
        };
        readonly Label lblSummary = new Label { AutoSize = true, Font = UI.Bold, Margin = new Padding(0, 6, 0, 6) };
        readonly Button btnAgain = UI.Button("Verificar de novo");
        readonly Button btnCopy = UI.Button("Copiar relatório");
        readonly Button btnClose = UI.Button("Fechar", DialogResult.Cancel);
        string report = "";

        public DiagnosticsForm()
        {
            Text = "Verificar esta máquina";
            Font = UI.Base;
            Icon = Icons.TrayIcon(IconState.On);
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;
            MinimizeBox = false;
            MaximizeBox = true;
            Size = new Size(640, 600);
            MinimumSize = new Size(480, 360);
            CancelButton = btnClose;

            var top = new Panel { Dock = DockStyle.Top, Height = 40, Padding = new Padding(16, 0, 16, 0) };
            top.Controls.Add(lblSummary);
            lblSummary.Location = new Point(16, 8);

            var buttons = new FlowLayoutPanel { Dock = DockStyle.Bottom, Height = 64, FlowDirection = FlowDirection.RightToLeft, Padding = new Padding(16, 12, 16, 16) };
            buttons.Controls.Add(btnClose);
            buttons.Controls.Add(btnCopy);
            buttons.Controls.Add(btnAgain);

            btnAgain.Click += (s, e) => { if (RerunRequested != null) RerunRequested(this, EventArgs.Empty); };
            btnCopy.Click += (s, e) =>
            {
                try { Clipboard.SetText(report); btnCopy.Text = "Copiado"; } catch (Exception) { btnCopy.Text = "Não foi possível copiar"; }
            };
            btnCopy.Enabled = false;

            // sem rolagem lateral: o texto quebra na largura da janela
            rows.HorizontalScroll.Enabled = false;
            rows.HorizontalScroll.Visible = false;
            rows.HorizontalScroll.Maximum = 0;
            rows.AutoScroll = true;
            Controls.Add(rows);
            Controls.Add(top);
            Controls.Add(buttons);
            Resize += (s, e) => FitRows();
            SetBusy();
        }

        public void SetBusy()
        {
            btnAgain.Enabled = false;
            btnCopy.Enabled = false;
            btnCopy.Text = "Copiar relatório";
            lblSummary.Text = "Verificando... (pode levar alguns segundos)";
        }

        public void ShowResult(List<DiagCheck> checks, string reportText)
        {
            report = reportText;
            btnAgain.Enabled = true;
            btnCopy.Enabled = true;
            btnCopy.Text = "Copiar relatório";
            int problems = Diagnostics.Problems(checks);
            lblSummary.Text = problems == 0 ? "Tudo certo nesta máquina." : problems + (problems == 1 ? " ponto precisa de atenção." : " pontos precisam de atenção.");
            lblSummary.ForeColor = problems == 0 ? Color.FromArgb(0x1a, 0x7f, 0x37) : Color.FromArgb(0xb4, 0x5f, 0x06);

            rows.SuspendLayout();
            foreach (Control c in rows.Controls.Cast<Control>().ToList()) { rows.Controls.Remove(c); c.Dispose(); }
            // o que precisa de atenção primeiro; dentro de cada grupo, a ordem natural das verificações
            foreach (var c in checks.OrderBy(x => Rank(x.Level)))
                rows.Controls.Add(Row(c, a => { if (ActionRequested != null) ActionRequested(a); }));
            rows.ResumeLayout();
            FitRows();
            ScrollToTop();
        }

        /// <summary>Volta a lista para o início. Precisa ser depois do layout: antes, o Windows rola de volta para o fim.</summary>
        void ScrollToTop()
        {
            rows.AutoScrollPosition = new Point(0, 0);
            if (IsHandleCreated) BeginInvoke(new Action(() => { rows.AutoScrollPosition = new Point(0, 0); }));
        }

        static int Rank(DiagLevel l) { return l == DiagLevel.Fail ? 0 : l == DiagLevel.Warn ? 1 : l == DiagLevel.Info ? 2 : 3; }

        static string Glyph(DiagLevel l) { return l == DiagLevel.Ok ? "✔" : l == DiagLevel.Info ? "●" : l == DiagLevel.Warn ? "⚠" : "✖"; }

        static Color Tint(DiagLevel l)
        {
            return l == DiagLevel.Ok ? Color.FromArgb(0x1a, 0x7f, 0x37)
                : l == DiagLevel.Info ? Color.FromArgb(0x57, 0x60, 0x6a)
                : l == DiagLevel.Warn ? Color.FromArgb(0xb4, 0x5f, 0x06)
                : Color.FromArgb(0xcf, 0x22, 0x2e);
        }

        static string ActionText(string a) { return a == "migrar" ? "Mover para o servidor novo..." : a; }

        static Control Row(DiagCheck c, Action<string> onAction)
        {
            var t = new TableLayoutPanel { AutoSize = true, ColumnCount = 2, RowCount = 1, Margin = new Padding(0, 0, 0, 8), Tag = c };
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 30));
            t.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            t.Controls.Add(new Label { Text = Glyph(c.Level), Font = new Font("Segoe UI Symbol", 13f), ForeColor = Tint(c.Level), AutoSize = true, Margin = new Padding(0, 0, 0, 0) }, 0, 0);
            var text = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, Margin = new Padding(0) };
            text.Controls.Add(new Label { Text = c.Title, Font = UI.Bold, AutoSize = true, Margin = new Padding(0, 2, 0, 0) });
            if (c.Detail.Length > 0) text.Controls.Add(new Label { Text = c.Detail, Font = UI.Small, ForeColor = SystemColors.GrayText, AutoSize = true, Margin = new Padding(0, 1, 0, 0) });
            if (c.Fix.Length > 0) text.Controls.Add(new Label { Text = "Como corrigir: " + c.Fix, Font = UI.Small, AutoSize = true, Margin = new Padding(0, 1, 0, 0) });
            if (c.Action.Length > 0)
            {
                var b = UI.Button(ActionText(c.Action));
                b.Margin = new Padding(0, 6, 0, 0);
                var action = c.Action;
                b.Click += (s, e) => onAction(action);
                text.Controls.Add(b);
            }
            t.Controls.Add(text, 1, 0);
            return t;
        }

        /// <summary>Quebra o texto na largura da janela (labels com AutoSize não quebram sozinhos).</summary>
        void FitRows()
        {
            int w = Math.Max(200, rows.ClientSize.Width - rows.Padding.Horizontal - 30 - SystemInformation.VerticalScrollBarWidth - 12);
            foreach (Control t in rows.Controls)
            {
                var tl = t as TableLayoutPanel;
                if (tl == null) continue;
                var text = tl.GetControlFromPosition(1, 0);
                if (text == null) continue;
                foreach (Control l in text.Controls) l.MaximumSize = new Size(w, 0);
            }
        }
    }
}
