"""Gera os ícones do painel instalável (PWA) com o mesmo desenho do app da bandeja (windows-app/make_icon.py).
Uso (na pasta panel):  python3 tools/make-pwa-icons.py     Os PNG ficam em public/static/icons e são versionados."""
from pathlib import Path
from PIL import Image, ImageDraw

BRAND = (31, 111, 235, 255)
GREEN = (46, 160, 67, 255)
OUT = Path(__file__).resolve().parent.parent / "public" / "static" / "icons"


def draw(size: int, *, rounded: bool, safe: float = 1.0) -> Image.Image:
    """rounded: cantos arredondados com fundo transparente (ícone normal). Sem rounded: quadrado cheio (maskable e iOS, que
    recortam sozinhos). safe < 1 encolhe o desenho para caber na zona segura do ícone maskable (o sistema recorta as bordas)."""
    s = size * 4
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if rounded:
        d.rounded_rectangle([2, 2, s - 3, s - 3], radius=int(s * 0.22), fill=BRAND)
    else:
        d.rectangle([0, 0, s, s], fill=BRAND)
    k = lambda v: s * (0.5 + (v - 0.5) * safe)  # aproxima do centro
    pts = [(k(0.5), k(0.24)), (k(0.25), k(0.70)), (k(0.75), k(0.70))]
    w = max(4, int(s / 14 * safe))
    for a, b in [(0, 1), (1, 2), (2, 0)]:
        d.line([pts[a], pts[b]], fill="white", width=w)
    nr = max(6, s * 0.11 * safe)
    for x, y in pts:
        d.ellipse([x - nr, y - nr, x + nr, y + nr], fill="white")
    dr = s * 0.36 * safe
    x0, y0 = k(1.0) - dr - (2 if rounded else 0) - (s * 0.06 * (1 - safe) if not rounded else 0), k(1.0) - dr - (2 if rounded else 0) - (s * 0.06 * (1 - safe) if not rounded else 0)
    d.ellipse([x0, y0, x0 + dr, y0 + dr], fill="white")
    inset = s * 0.05 * safe
    d.ellipse([x0 + inset, y0 + inset, x0 + dr - inset, y0 + dr - inset], fill=GREEN)
    return img.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    draw(192, rounded=True).save(OUT / "icon-192.png", optimize=True)
    draw(512, rounded=True).save(OUT / "icon-512.png", optimize=True)
    # maskable: quadrado cheio e o desenho dentro dos 80% centrais (zona segura)
    draw(512, rounded=False, safe=0.66).save(OUT / "icon-maskable-512.png", optimize=True)
    # iOS: sem transparência (o iOS recorta os cantos)
    draw(180, rounded=False, safe=0.9).convert("RGB").save(OUT / "apple-touch-icon.png", optimize=True)
    print("ícones gerados em", OUT)
