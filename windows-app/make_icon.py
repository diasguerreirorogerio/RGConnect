"""Gera o rgconnect.ico (mesmo desenho do ícone da bandeja). Uso: python3 make_icon.py"""
from pathlib import Path
from PIL import Image, ImageDraw

BRAND = (31, 111, 235, 255)
GREEN = (46, 160, 67, 255)


def draw(size: int) -> Image.Image:
    s = size * 4  # desenha maior e reduz, para suavizar
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([2, 2, s - 3, s - 3], radius=int(s * 0.22), fill=BRAND)
    pts = [(s * 0.5, s * 0.24), (s * 0.25, s * 0.70), (s * 0.75, s * 0.70)]
    w = max(4, int(s / 14))
    for a, b in [(0, 1), (1, 2), (2, 0)]:
        d.line([pts[a], pts[b]], fill="white", width=w)
    nr = max(6, s * 0.11)
    for x, y in pts:
        d.ellipse([x - nr, y - nr, x + nr, y + nr], fill="white")
    dr = s * 0.36
    x0, y0 = s - dr - 2, s - dr - 2
    d.ellipse([x0, y0, x0 + dr, y0 + dr], fill="white")
    inset = s * 0.05
    d.ellipse([x0 + inset, y0 + inset, x0 + dr - inset, y0 + dr - inset], fill=GREEN)
    return img.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    out = Path(__file__).parent / "RGConnectTray" / "rgconnect.ico"
    big = draw(256)
    big.save(out, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("ícone gerado:", out)
