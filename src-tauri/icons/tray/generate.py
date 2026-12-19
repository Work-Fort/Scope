#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Renders the tray / top-bar variants of the Star-Fort Citadel logo.

Standard library only (no image libraries in CI or the AUR build), so the PNGs
are committed and this script only reruns when the design changes:

    python3 src-tauri/icons/tray/generate.py

Shapes follow ../workfort-logo.svg (256x256 view box), simplified for 16-24 px
panels:

* tray-64.png: monochrome badge for Linux (Waybar / StatusNotifierItem)
  and Windows: a dark slate hexagon with a light keep ring, turret and core.
  The light glyph reads on dark panels and the dark badge on light ones.
* tray-template-64.png: black glyph on transparent for the macOS menu
  bar; it is drawn as a template image, which macOS tints for light and dark.
"""
import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
SAMPLES = 4  # supersamples per axis

DARK = (0x0F, 0x17, 0x2A)
LIGHT = (0xF1, 0xF5, 0xF9)
BLACK = (0, 0, 0)


def hexagon(r):
    """Pointy-top regular hexagon centred in the view box, circumradius r."""
    return [
        (128 + r * math.cos(math.radians(a)), 128 + r * math.sin(math.radians(a)))
        for a in (-90, -30, 30, 90, 150, 210)
    ]


def inside(poly, x, y):
    hit = False
    j = len(poly) - 1
    for i, (xi, yi) in enumerate(poly):
        xj, yj = poly[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            hit = not hit
        j = i
    return hit


OUTER = hexagon(122)
RING_OUT = hexagon(98)
RING_IN = hexagon(84)
TURRET = [(80, 170), (80, 94), (102, 94), (102, 110), (116, 110), (116, 94),
          (140, 94), (140, 110), (154, 110), (154, 94), (176, 94), (176, 170)]
CORE = [(128, 134), (138, 140), (138, 152), (128, 158), (118, 152), (118, 140)]


def gate(x, y):
    """The arched keep gate (cut out of the turret)."""
    if 110 <= x <= 146 and 138 <= y <= 170:
        return True
    return y < 138 and (x - 128) ** 2 + (y - 138) ** 2 <= 18 ** 2


def glyph(x, y):
    """Light parts of the logo: keep ring, turret (minus gate) and core."""
    if inside(RING_OUT, x, y) and not inside(RING_IN, x, y):
        return True
    if inside(CORE, x, y):
        return True
    return inside(TURRET, x, y) and not gate(x, y)


def badge(x, y):
    if not inside(OUTER, x, y):
        return None
    return LIGHT if glyph(x, y) else DARK


def template(x, y):
    return BLACK if glyph(x, y) else None


def render(size, shade):
    rows = []
    step = 256 / size
    for py in range(size):
        row = bytearray([0])  # filter: none
        for px in range(size):
            r = g = b = a = 0
            for sy in range(SAMPLES):
                for sx in range(SAMPLES):
                    x = (px + (sx + 0.5) / SAMPLES) * step
                    y = (py + (sy + 0.5) / SAMPLES) * step
                    c = shade(x, y)
                    if c is not None:
                        r += c[0]
                        g += c[1]
                        b += c[2]
                        a += 1
            if a:
                row += bytes((r // a, g // a, b // a, round(255 * a / SAMPLES ** 2)))
            else:
                row += bytes(4)
        rows.append(bytes(row))
    return png(size, b"".join(rows))


def png(size, raw):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def main():
    for size in (64,):
        for name, shade in (("tray", badge), ("tray-template", template)):
            path = os.path.join(HERE, f"{name}-{size}.png")
            with open(path, "wb") as f:
                f.write(render(size, shade))
            print(path)


if __name__ == "__main__":
    main()
