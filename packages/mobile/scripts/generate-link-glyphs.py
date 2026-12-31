"""Draws assets/fonts/AoLinkGlyphs.ttf: Lucide's pull request icons and GitHub's mark as font glyphs.

    pip install fonttools shapely svgelements
    python3 packages/mobile/scripts/generate-link-glyphs.py packages/mobile/assets/fonts/AoLinkGlyphs.ttf

lib/chat/linkGlyphs.ts maps each state to its character.
"""

import sys

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from shapely import affinity
from shapely.geometry import LineString, Polygon
from shapely.geometry.polygon import orient
from shapely.ops import unary_union
from svgelements import Close, Line, Move, Path

NAME = "AoLinkGlyphs"
UNITS, SIZE, MIDDLE, LEFT, GAP = 1000, 900, 355, 20, 190
ASCENT, DESCENT = 920, 220
STROKE = 2.1

DOTS = "M15 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0M3 6a3 3 0 1 0 6 0a3 3 0 1 0-6 0"
STATES = {
    "open": (0x25CB, DOTS + "M13 6h3a2 2 0 0 1 2 2v7M6 9v12"),
    "draft": (0x25CD, DOTS + "M18 6V5M18 11v-1M6 9v12"),
    "merged": (0x25CF, DOTS + "M6 21V9a9 9 0 0 0 9 9"),
    "closed": (0x2297, DOTS + "M15.5 3.5l5 5M15.5 8.5l5-5M18 11.62V15M6 9v12"),
}
GITHUB = (
    0x25C7,
    "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49"
    "-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07"
    "-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2"
    ".82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27"
    ".82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013"
    " 0 0016 8c0-4.42-3.58-8-8-8z",
)


def polylines(path):
    lines = []
    for sub in Path(path).as_subpaths():
        points = []
        for segment in Path(sub):
            if isinstance(segment, Move):
                points = [(segment.end.x, segment.end.y)]
                continue
            steps = 1 if isinstance(segment, (Line, Close)) else 24
            points += [(p.x, p.y) for p in (segment.point(i / steps) for i in range(1, steps + 1))]
        lines.append(points)
    return lines


def glyph(shape, box):
    scale = SIZE / box
    shape = affinity.affine_transform(shape, [scale, 0, 0, -scale, LEFT, MIDDLE + SIZE / 2]).simplify(1.5)
    pen = TTGlyphPen(None)
    for polygon in [shape] if shape.geom_type == "Polygon" else shape.geoms:
        polygon = orient(polygon, -1.0)
        for ring in (polygon.exterior, *polygon.interiors):
            first, *rest = [(round(x), round(y)) for x, y in ring.coords[:-1]]
            pen.moveTo(first)
            for point in rest:
                pen.lineTo(point)
            pen.closePath()
    return pen.glyph()


glyphs = {".notdef": TTGlyphPen(None).glyph()}
characters = {}
for name, (code, path) in STATES.items():
    outline = unary_union([LineString(line).buffer(STROKE / 2, quad_segs=8) for line in polylines(path)])
    glyphs[name], characters[code] = glyph(outline, 24), name
glyphs["github"] = glyph(Polygon(polylines(GITHUB[1])[0]).buffer(0), 16)
characters[GITHUB[0]] = "github"

font = FontBuilder(UNITS, isTTF=True)
font.setupGlyphOrder(list(glyphs))
font.setupCharacterMap(characters)
font.setupGlyf(glyphs)
table = font.font["glyf"]
widths = {".notdef": (500, 0)}
for name in glyphs:
    if name != ".notdef":
        table[name].recalcBounds(table)
        widths[name] = (LEFT + SIZE + GAP, table[name].xMin)
font.setupHorizontalMetrics(widths)
font.setupHorizontalHeader(ascent=ASCENT, descent=-DESCENT)
font.setupNameTable({"familyName": NAME, "styleName": "Regular", "psName": NAME, "fullName": NAME})
font.setupOS2(sTypoAscender=ASCENT, sTypoDescender=-DESCENT, usWinAscent=ASCENT, usWinDescent=DESCENT)
font.setupPost()
font.font["head"].created = font.font["head"].modified = 3_850_000_000
font.font.recalcTimestamp = False
font.save(sys.argv[1])
