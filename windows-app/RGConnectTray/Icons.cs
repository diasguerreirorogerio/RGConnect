using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;

namespace RGConnectTray
{
    public enum IconState { Off, Connecting, On, Error }

    /// <summary>Ícones desenhados em tempo de execução (sem arquivos .ico).</summary>
    public static class Icons
    {
        [DllImport("user32.dll", SetLastError = true)]
        static extern bool DestroyIcon(IntPtr handle);

        static readonly Color Brand = Color.FromArgb(31, 111, 235);

        public static Color StateColor(IconState s)
        {
            switch (s)
            {
                case IconState.On: return Color.FromArgb(46, 160, 67);
                case IconState.Connecting: return Color.FromArgb(210, 153, 34);
                case IconState.Error: return Color.FromArgb(207, 34, 46);
                default: return Color.FromArgb(140, 149, 159);
            }
        }

        public static Bitmap Logo(int size, IconState state)
        {
            var bmp = new Bitmap(size, size);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                g.Clear(Color.Transparent);
                float r = size * 0.22f;
                var rect = new RectangleF(0.5f, 0.5f, size - 1.5f, size - 1.5f);
                using (var path = RoundRect(rect, r))
                using (var b = new SolidBrush(state == IconState.Off ? Color.FromArgb(90, 99, 112) : Brand))
                    g.FillPath(b, path);

                // três nós ligados (rede)
                float cx = size / 2f;
                var pts = new[]
                {
                    new PointF(cx, size * 0.24f),
                    new PointF(size * 0.25f, size * 0.70f),
                    new PointF(size * 0.75f, size * 0.70f),
                };
                using (var pen = new Pen(Color.White, Math.Max(1.5f, size / 14f)))
                {
                    g.DrawLine(pen, pts[0], pts[1]);
                    g.DrawLine(pen, pts[1], pts[2]);
                    g.DrawLine(pen, pts[2], pts[0]);
                }
                float nr = Math.Max(2f, size * 0.11f);
                using (var w = new SolidBrush(Color.White))
                    foreach (var p in pts) g.FillEllipse(w, p.X - nr, p.Y - nr, nr * 2, nr * 2);

                // indicador de estado no canto
                float dr = size * 0.36f;
                var dot = new RectangleF(size - dr - 0.5f, size - dr - 0.5f, dr, dr);
                using (var bg = new SolidBrush(Color.White)) g.FillEllipse(bg, dot);
                dot.Inflate(-size * 0.05f, -size * 0.05f);
                using (var sb = new SolidBrush(StateColor(state))) g.FillEllipse(sb, dot);
            }
            return bmp;
        }

        public static Icon TrayIcon(IconState state)
        {
            using (var bmp = Logo(32, state))
            {
                var h = bmp.GetHicon();
                var icon = (Icon)Icon.FromHandle(h).Clone();
                try { DestroyIcon(h); } catch { /* fora do Windows (testes no Mono) */ }
                return icon;
            }
        }

        public static Bitmap Dot(Color c, int size)
        {
            var bmp = new Bitmap(size, size);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (var b = new SolidBrush(c)) g.FillEllipse(b, 2, 2, size - 5, size - 5);
            }
            return bmp;
        }

        static GraphicsPath RoundRect(RectangleF r, float radius)
        {
            var p = new GraphicsPath();
            float d = radius * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }
}
