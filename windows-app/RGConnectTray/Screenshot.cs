using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;

namespace RGConnectTray
{
    /// <summary>Pedido de print da tela que veio do painel (app 1.16+).</summary>
    public class ScreenshotOrder
    {
        public long Id;
        public string By = "";
        public int Seconds = 60;
    }

    /// <summary>
    /// Print da tela sob pedido: a parte sem janelas. A loja sempre precisa aceitar (ScreenshotAskForm); sem resposta em 1 minuto,
    /// nada sai. A imagem vai em JPEG, reduzida para no máximo 1920 pixels de largura e 3 MB.
    /// </summary>
    public static class Screenshot
    {
        public const int MaxWidth = 1920;
        public const int MaxBytes = 3 * 1024 * 1024;

        public static ScreenshotOrder Parse(Dictionary<string, object> d)
        {
            var o = Json.Obj(d, "screenshot");
            if (o == null) return null;
            var r = new ScreenshotOrder { Id = Json.Long(o, "id"), By = Json.Str(o, "by") };
            var s = Json.Long(o, "seconds");
            if (s >= 10 && s <= 600) r.Seconds = (int)s;
            return r.Id > 0 ? r : null;
        }

        public static string Question(ScreenshotOrder o)
        {
            var quem = string.IsNullOrEmpty(o.By) ? "O suporte" : "O suporte (" + o.By + ")";
            return quem + " pediu uma imagem da tela deste computador. Feche antes o que não deve aparecer. Enviar?";
        }

        /// <summary>Tamanho final mantendo a proporção, com no máximo `maxWidth` de largura.</summary>
        public static Size Fit(Size s, int maxWidth)
        {
            if (s.Width <= maxWidth || s.Width <= 0) return s;
            return new Size(maxWidth, Math.Max(1, (int)Math.Round(s.Height * (double)maxWidth / s.Width)));
        }

        /// <summary>Reduz e codifica em JPEG; baixa a qualidade até caber em 3 MB. null se não couber.</summary>
        public static byte[] Encode(Bitmap src)
        {
            var size = Fit(src.Size, MaxWidth);
            using (var bmp = new Bitmap(size.Width, size.Height))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(src, new Rectangle(Point.Empty, size));
                }
                var codec = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
                foreach (var q in new long[] { 75, 55, 35 })
                {
                    using (var ms = new MemoryStream())
                    using (var p = new EncoderParameters(1))
                    {
                        p.Param[0] = new EncoderParameter(Encoder.Quality, q);
                        bmp.Save(ms, codec, p);
                        if (ms.Length <= MaxBytes) return ms.ToArray();
                    }
                }
            }
            return null;
        }

        /// <summary>Tira o print de todas as telas (a área virtual inteira). null se falhar (por exemplo, sessão bloqueada).</summary>
        public static byte[] Capture()
        {
            try
            {
                var area = System.Windows.Forms.SystemInformation.VirtualScreen;
                using (var bmp = new Bitmap(area.Width, area.Height))
                {
                    using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(area.Location, Point.Empty, area.Size);
                    return Encode(bmp);
                }
            }
            catch (Exception) { return null; }
        }
    }
}
