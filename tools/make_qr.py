"""Generate icons/qr.svg: a QR code that opens the live SKISTATUS site.

Run from the repo root:   python3 tools/make_qr.py
No packages needed. The encoder below is a small, self-contained implementation of the
QR standard (byte mode, error-correction level M, versions 1-5), which is plenty for a
short URL. Re-run it if the site address ever changes, then scan the result with a phone
to confirm it opens the site.
"""
from pathlib import Path

URL = "https://y-datafinder.github.io/Ski-Status/"
OUT = Path(__file__).resolve().parent.parent / "icons" / "qr.svg"
QUIET = 4  # blank modules around the code; scanners need this margin

# version -> (data bytes per block, number of blocks, error-correction bytes per block), level M
VERSIONS = {1: (16, 1, 10), 2: (28, 1, 16), 3: (44, 1, 26), 4: (32, 2, 18), 5: (43, 2, 24)}

# --- Reed-Solomon over GF(256): the error-correction bytes that let a scanner recover
# from smudges. EXP/LOG tables turn multiplication into addition of exponents.
EXP, LOG = [0] * 512, [0] * 256
_x = 1
for _i in range(255):
    EXP[_i], LOG[_x] = _x, _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    EXP[_i] = EXP[_i - 255]


def gf_mul(a: int, b: int) -> int:
    return 0 if a == 0 or b == 0 else EXP[LOG[a] + LOG[b]]


def rs_remainder(data: list, n_ec: int) -> list:
    # Generator polynomial (x - a^0)(x - a^1)...(x - a^(n-1)), highest power first,
    # leading 1 left out.
    gen = [0] * (n_ec - 1) + [1]
    root = 1
    for _ in range(n_ec):
        for j in range(n_ec):
            gen[j] = gf_mul(gen[j], root)
            if j + 1 < n_ec:
                gen[j] ^= gen[j + 1]
        root = gf_mul(root, 2)
    # Polynomial long division; what is left over is the error-correction bytes.
    rem = [0] * n_ec
    for byte in data:
        factor = byte ^ rem[0]
        rem = rem[1:] + [0]
        for j in range(n_ec):
            rem[j] ^= gf_mul(gen[j], factor)
    return rem


def encode(text: str):
    payload = text.encode("utf-8")
    for version, (per_block, blocks, n_ec) in VERSIONS.items():
        capacity = per_block * blocks
        if len(payload) + 2 <= capacity:        # 2 bytes of header (mode + length)
            break
    else:
        raise ValueError("text too long for this small encoder")

    # Bit stream: mode 0100 (bytes), 8-bit length, the bytes, terminator, padding.
    bits = [0, 1, 0, 0] + [(len(payload) >> i) & 1 for i in range(7, -1, -1)]
    for b in payload:
        bits += [(b >> i) & 1 for i in range(7, -1, -1)]
    bits += [0] * min(4, capacity * 8 - len(bits))
    bits += [0] * (-len(bits) % 8)
    data = [int("".join(map(str, bits[i:i + 8])), 2) for i in range(0, len(bits), 8)]
    data += [0xEC, 0x11] * capacity
    data = data[:capacity]

    # Split into blocks, add error correction, interleave.
    chunks = [data[i * per_block:(i + 1) * per_block] for i in range(blocks)]
    ecs = [rs_remainder(c, n_ec) for c in chunks]
    codewords = [c[i] for i in range(per_block) for c in chunks] + [e[i] for i in range(n_ec) for e in ecs]

    size = 17 + 4 * version
    dark = [[False] * size for _ in range(size)]       # dark[y][x]
    fixed = [[False] * size for _ in range(size)]      # modules that are not data

    def put(x, y, value):
        if 0 <= x < size and 0 <= y < size:
            dark[y][x], fixed[y][x] = value, True

    # Finder patterns (the three big corner squares) with their white separators.
    for cx, cy in ((3, 3), (size - 4, 3), (3, size - 4)):
        for dy in range(-4, 5):
            for dx in range(-4, 5):
                ring = max(abs(dx), abs(dy))
                put(cx + dx, cy + dy, ring in (0, 1, 3))
    # Timing patterns (dotted lines joining the finders).
    for i in range(8, size - 8):
        put(i, 6, i % 2 == 0)
        put(6, i, i % 2 == 0)
    # Alignment pattern (small square, versions 2+).
    if version >= 2:
        a = 4 * version + 10
        for dy in range(-2, 3):
            for dx in range(-2, 3):
                put(a + dx, a + dy, max(abs(dx), abs(dy)) != 1)
    # Reserve the format-information strips (filled in per mask below).
    for i in range(9):
        for x, y in ((8, i), (i, 8)):
            if not fixed[y][x]:
                put(x, y, False)
    for i in range(8):
        put(size - 1 - i, 8, False)
        put(8, size - 1 - i, False)
    put(8, size - 8, True)                              # the always-dark module

    # Data modules: zigzag up and down in two-column strips from the bottom right.
    n_bits = len(codewords) * 8
    i, right = 0, size - 1
    data_cells = []
    while right >= 1:
        if right == 6:
            right = 5
        upward = ((right + 1) & 2) == 0
        for vert in range(size):
            y = size - 1 - vert if upward else vert
            for x in (right, right - 1):
                if not fixed[y][x]:
                    if i < n_bits:
                        dark[y][x] = bool((codewords[i >> 3] >> (7 - (i & 7))) & 1)
                    i += 1
                    data_cells.append((x, y))
        right -= 2

    masks = [
        lambda x, y: (x + y) % 2 == 0, lambda x, y: y % 2 == 0, lambda x, y: x % 3 == 0,
        lambda x, y: (x + y) % 3 == 0, lambda x, y: (x // 3 + y // 2) % 2 == 0,
        lambda x, y: x * y % 2 + x * y % 3 == 0, lambda x, y: (x * y % 2 + x * y % 3) % 2 == 0,
        lambda x, y: ((x + y) % 2 + x * y % 3) % 2 == 0,
    ]

    def with_mask(m):
        grid = [row[:] for row in dark]
        for x, y in data_cells:
            if masks[m](x, y):
                grid[y][x] = not grid[y][x]
        # 15 format bits: level M (00) + mask number, protected by a BCH code.
        fmt = m
        rem = fmt
        for _ in range(10):
            rem = (rem << 1) ^ ((rem >> 9) * 0x537)
        word = ((fmt << 10) | rem) ^ 0x5412
        bit = lambda k: bool((word >> k) & 1)
        for k in range(6):
            grid[k][8] = bit(k)
        grid[7][8], grid[8][8], grid[8][7] = bit(6), bit(7), bit(8)
        for k in range(9, 15):
            grid[8][14 - k] = bit(k)
        for k in range(8):
            grid[8][size - 1 - k] = bit(k)
        for k in range(8, 15):
            grid[size - 15 + k][8] = bit(k)
        return grid

    def penalty(grid):
        # The standard's scoring: avoid long runs, 2x2 blocks, finder look-alikes, imbalance.
        score = 0
        lines = grid + [list(col) for col in zip(*grid)]
        for line in lines:
            run = 1
            for a, b in zip(line, line[1:]):
                run = run + 1 if a == b else 1
                if run == 5:
                    score += 3
                elif run > 5:
                    score += 1
            s = "".join("1" if v else "0" for v in line)
            score += 40 * (s.count("10111010000") + s.count("00001011101"))
        for y in range(size - 1):
            for x in range(size - 1):
                if grid[y][x] == grid[y][x + 1] == grid[y + 1][x] == grid[y + 1][x + 1]:
                    score += 3
        share = sum(map(sum, grid)) * 100 // (size * size)
        return score + 10 * (abs(share - 50) // 5)

    best = min(range(8), key=lambda m: penalty(with_mask(m)))
    return with_mask(best), version


def to_svg(grid) -> str:
    size = len(grid)
    total = size + 2 * QUIET
    path = "".join(f"M{x + QUIET},{y + QUIET}h1v1h-1z" for y in range(size) for x in range(size) if grid[y][x])
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" shape-rendering="crispEdges">'
        f'<title>QR code: {URL}</title>'
        f'<rect width="{total}" height="{total}" fill="#fff"/><path d="{path}" fill="#000"/></svg>\n'
    )


def main() -> None:
    grid, version = encode(URL)
    OUT.write_text(to_svg(grid))
    print(f"wrote icons/qr.svg  (QR version {version}, {len(grid)}x{len(grid)} modules) -> {URL}")


if __name__ == "__main__":
    main()
