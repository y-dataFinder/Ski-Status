"""Generate the SKISTATUS app icons (white-on-black split-flap tile with a pixel "S").

Run from the repo root:   python3 tools/make_icons.py
Needs Pillow (pip install pillow). Re-running overwrites icons/ with identical files,
so the script is the source of truth for the artwork (no fonts or other inputs needed).
"""
from pathlib import Path

from PIL import Image, ImageDraw

OUT_DIR = Path(__file__).resolve().parent.parent / "icons"

BLACK = (0, 0, 0)
TILE = (26, 26, 26)      # same grey as the flap tiles in styles.css
WHITE = (255, 255, 255)

# 5x7 pixel "S", in the spirit of the VT323 terminal font used on the board.
GLYPH = [
    ".###.",
    "#...#",
    "#....",
    ".###.",
    "....#",
    "#...#",
    ".###.",
]

# (filename, size in px, fraction of the canvas the tile occupies)
# Maskable icons get cropped to a circle/squircle by Android, so the tile stays inside
# the central "safe zone" (80% of the canvas); 0.62 leaves a margin on top of that.
ICONS = [
    ("icon-192.png", 192, 0.80),
    ("icon-512.png", 512, 0.80),
    ("icon-512-maskable.png", 512, 0.62),
    ("apple-touch-icon.png", 180, 0.74),   # iOS rounds the corners itself
]

SUPERSAMPLE = 4  # draw big, then shrink: smooths the rounded corners


def draw_icon(size: int, tile_fraction: float) -> Image.Image:
    s = size * SUPERSAMPLE
    img = Image.new("RGB", (s, s), BLACK)
    d = ImageDraw.Draw(img)

    # The flap tile: a tall rounded rectangle, centred.
    tile_h = s * tile_fraction
    tile_w = tile_h * 0.74
    x0, y0 = (s - tile_w) / 2, (s - tile_h) / 2
    x1, y1 = x0 + tile_w, y0 + tile_h
    d.rounded_rectangle([x0, y0, x1, y1], radius=tile_h * 0.07, fill=TILE)

    # The glyph, built from square cells so no font file is needed.
    rows, cols = len(GLYPH), len(GLYPH[0])
    cell = tile_h * 0.70 / rows
    gx0 = (s - cols * cell) / 2
    gy0 = (s - rows * cell) / 2
    for r, row in enumerate(GLYPH):
        for c, ch in enumerate(row):
            if ch == "#":
                d.rectangle(
                    [gx0 + c * cell, gy0 + r * cell, gx0 + (c + 1) * cell, gy0 + (r + 1) * cell],
                    fill=WHITE,
                )

    # The hinge: a black line across the middle of the tile, over the glyph.
    hinge = max(tile_h * 0.018, SUPERSAMPLE)
    d.rectangle([x0, s / 2 - hinge / 2, x1, s / 2 + hinge / 2], fill=BLACK)

    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT_DIR.mkdir(exist_ok=True)
    for filename, size, fraction in ICONS:
        icon = draw_icon(size, fraction)
        icon.save(OUT_DIR / filename, optimize=True)
        # QC: confirm what was written is the size the manifest claims.
        with Image.open(OUT_DIR / filename) as check:
            assert check.size == (size, size), f"{filename}: got {check.size}"
        print(f"wrote icons/{filename}  {size}x{size}")


if __name__ == "__main__":
    main()
