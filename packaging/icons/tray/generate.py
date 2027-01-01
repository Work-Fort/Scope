#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Renders the tray / menu bar icons from the WorkFort icon's SVGs.

Standard library only (no image libraries in CI or the AUR build), so the PNGs
are committed and this script only reruns when the design changes:

    python3 packaging/icons/tray/generate.py

* tray-64.png: ../workfort-icon-small.svg in full color, for Linux
  (Waybar / StatusNotifierItem) and Windows.
* tray-template-64.png: tray-template.svg, a black glyph on transparent for
  the macOS menu bar; it is drawn as a template image, which macOS tints for
  light and dark.

Both also go to go/scope/internal/desktop/icons, which the desktop app embeds.

It reads only the SVG features those two files use, and fails on others: rect,
polygon and path (M L H V C Z), groups with translate/scale, flat fills and one
kind of radial gradient (userSpaceOnUse).
"""
import math
import os
import re
import struct
import xml.etree.ElementTree as ET
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
EMBEDDED = os.path.join(HERE, "../../../go/scope/internal/desktop/icons")
SVG = "{http://www.w3.org/2000/svg}"
SAMPLES = 8  # supersamples per axis
CURVE_STEPS = 24  # line segments per curve


def rgb(color):
    if not re.fullmatch(r"#[0-9A-Fa-f]{6}", color):
        raise ValueError(f"unsupported color {color!r}")
    return tuple(int(color[i:i + 2], 16) for i in (1, 3, 5))


def gradient(el):
    """A radial gradient as a function from a point to its color."""
    if el.get("gradientUnits") != "userSpaceOnUse":
        raise ValueError("unsupported gradientUnits")
    cx, cy, r = (float(el.get(k)) for k in ("cx", "cy", "r"))
    stops = [(float(s.get("offset")), rgb(s.get("stop-color"))) for s in el]

    def color(x, y):
        t = math.hypot(x - cx, y - cy) / r
        if t <= stops[0][0]:
            return stops[0][1]
        for (t0, c0), (t1, c1) in zip(stops, stops[1:]):
            if t <= t1:
                k = (t - t0) / (t1 - t0)
                return tuple(a + (b - a) * k for a, b in zip(c0, c1))
        return stops[-1][1]

    return color


def rounded_rect(el):
    """A rect as a polygon; rx rounds all four corners."""
    x, y, w, h, r = (float(el.get(k, 0)) for k in ("x", "y", "width", "height", "rx"))
    corners = ((x + w - r, y + r, -90), (x + w - r, y + h - r, 0),
               (x + r, y + h - r, 90), (x + r, y + r, 180))
    return [(cx + r * math.cos(math.radians(start + 90 * i / CURVE_STEPS)),
             cy + r * math.sin(math.radians(start + 90 * i / CURVE_STEPS)))
            for cx, cy, start in corners for i in range(CURVE_STEPS + 1)]


def path(d):
    """The closed outlines of a path's data, as polygons."""
    tokens = re.findall(r"[A-Za-z]|-?[\d.]+", d)
    polygons, points, command = [], [], ""

    def number():
        return float(tokens.pop(0))

    while tokens:
        if tokens[0].isalpha():
            command = tokens.pop(0)
        if command == "Z":
            polygons.append(points)
            points = []
        elif command in ("M", "L"):
            points.append((number(), number()))
        elif command == "H":
            points.append((number(), points[-1][1]))
        elif command == "V":
            points.append((points[-1][0], number()))
        elif command == "C":
            curve = [points[-1]] + [(number(), number()) for _ in range(3)]
            for i in range(1, CURVE_STEPS + 1):
                t = i / CURVE_STEPS
                k = ((1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3)
                points.append(tuple(sum(f * p[axis] for f, p in zip(k, curve)) for axis in (0, 1)))
        else:
            raise ValueError(f"unsupported path command {command!r}")
    if points:
        raise ValueError("unsupported open path")
    return polygons


def transform(text, scale, dx, dy):
    """Applies an SVG transform list inside the one of (scale, dx, dy)."""
    if re.sub(r"(translate|scale)\([^)]*\)|\s", "", text):
        raise ValueError(f"unsupported transform {text!r}")
    for kind, args in re.findall(r"(\w+)\(([^)]*)\)", text):
        values = [float(v) for v in args.replace(",", " ").split()]
        if kind == "scale":
            (factor,) = values
            scale *= factor
        else:
            tx, ty = values
            dx, dy = dx + scale * tx, dy + scale * ty
    return scale, dx, dy


KNOWN = {"viewBox", "width", "height", "role", "aria-label", "transform", "fill", "fill-rule",
         "x", "y", "rx", "points", "d"}


def shapes(svg):
    """The SVG's shapes, bottom first: (polygons, color function) in view box units."""
    root = ET.parse(svg).getroot()
    if root.get("viewBox") != "0 0 256 256":
        raise ValueError("unsupported viewBox")
    gradients = {f"url(#{g.get('id')})": gradient(g) for g in root.iter(SVG + "radialGradient")}
    found = []

    def walk(el, at):
        kind = el.tag.removeprefix(SVG)
        if kind == "defs":
            return
        if unknown := set(el.attrib) - KNOWN:
            raise ValueError(f"unsupported attributes {unknown} of {kind}")
        at = transform(el.get("transform", ""), *at)
        if kind in ("svg", "g"):
            if el.get("fill"):
                raise ValueError("unsupported fill of a group")
            for child in el:
                walk(child, at)
            return
        if kind == "rect":
            polygons = [rounded_rect(el)]
        elif kind == "polygon":
            n = [float(v) for v in el.get("points").replace(",", " ").split()]
            polygons = [list(zip(n[::2], n[1::2]))]
        elif kind == "path":
            polygons = path(el.get("d"))
        else:
            raise ValueError(f"unsupported element {kind}")
        if len(polygons) > 1 and el.get("fill-rule") != "evenodd":
            raise ValueError("unsupported fill-rule")
        fill = el.get("fill", "#000000")
        if fill in gradients:
            if at != (1, 0, 0):
                raise ValueError("unsupported gradient in a moved group")
            color = gradients[fill]
        else:
            color = (lambda c: lambda x, y: c)(rgb(fill))
        scale, dx, dy = at
        found.append(([[(scale * x + dx, scale * y + dy) for x, y in p] for p in polygons], color))

    walk(root, (1, 0, 0))
    return found


def crossings(polygons, y):
    """Where the outlines cross the horizontal line at y, left to right."""
    return sorted(
        (xj - xi) * (y - yi) / (yj - yi) + xi
        for p in polygons
        for (xi, yi), (xj, yj) in zip(p, p[1:] + p[:1])
        if (yi > y) != (yj > y))


def render(size, svg):
    layers = shapes(svg)
    step = 256 / size
    rows = []
    for py in range(size):
        sums = [[0, 0, 0, 0] for _ in range(size)]
        for sy in range(SAMPLES):
            y = (py + (sy + 0.5) / SAMPLES) * step
            line = [None] * (size * SAMPLES)
            for polygons, color in layers:
                xs = crossings(polygons, y)
                for left, right in zip(xs[::2], xs[1::2]):
                    first = math.ceil(left / step * SAMPLES - 0.5)
                    for i in range(max(first, 0), len(line)):
                        x = (i + 0.5) / SAMPLES * step
                        if x >= right:
                            break
                        line[i] = color(x, y)
            for i, c in enumerate(line):
                if c is not None:
                    total = sums[i // SAMPLES]
                    for k in range(3):
                        total[k] += c[k]
                    total[3] += 1
        row = bytearray([0])  # filter: none
        for r, g, b, a in sums:
            if a:
                row += bytes((round(r / a), round(g / a), round(b / a), round(255 * a / SAMPLES ** 2)))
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
    size = 64
    for name, svg in (("tray", "../workfort-icon-small.svg"), ("tray-template", "tray-template.svg")):
        data = render(size, os.path.join(HERE, svg))
        for folder in (HERE, EMBEDDED):
            out = os.path.normpath(os.path.join(folder, f"{name}-{size}.png"))
            with open(out, "wb") as f:
                f.write(data)
            print(out)


if __name__ == "__main__":
    main()
