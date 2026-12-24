"""Cuts the four fonts the bills use down to the characters they need.

usage: python3 make-fonts.py <Arimo regular> <Arimo bold> <Tinos bold> <Tinos bold italic>

Writes sans.ttf, sans-bold.ttf, serif-bold.ttf, serif-bold-italic.ttf, and
fonts.json with the glyph numbers and widths the PDF writer needs. Run it only
when a font changes: the output is committed.
"""
import json, os, sys
from fontTools import subset
from fontTools.ttLib import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
NAMES = ["sans", "sans-bold", "serif-bold", "serif-bold-italic"]
CHARS = [*range(0x20, 0x7F), *range(0xA0, 0x100), 0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2026, 0x20B9, 0x2212]

out = {}
for name, src in zip(NAMES, sys.argv[1:5]):
    font = TTFont(src)
    opts = subset.Options(hinting=False, layout_features=[], name_IDs=[0, 1, 2, 3, 4, 5, 6, 13, 14], notdef_outline=True)
    sub = subset.Subsetter(opts)
    sub.populate(unicodes=CHARS)
    sub.subset(font)
    path = os.path.join(HERE, name + ".ttf")
    font.save(path)
    font = TTFont(path)
    k = 1000 / font["head"].unitsPerEm
    order = {g: i for i, g in enumerate(font.getGlyphOrder())}
    head, hhea = font["head"], font["hhea"]
    out[name] = {
        "ps": font["name"].getDebugName(6),
        "ascent": round(hhea.ascent * k, 1),
        "descent": round(hhea.descent * k, 1),
        "cap": round(getattr(font["OS/2"], "sCapHeight", 0) * k, 1) or 716,
        "bbox": [round(v * k) for v in (head.xMin, head.yMin, head.xMax, head.yMax)],
        "italic": font["post"].italicAngle,
        "glyphs": {str(cp): [order[g], round(font["hmtx"][g][0] * k, 2)] for cp, g in sorted(font.getBestCmap().items())},
    }
    print(name, os.path.getsize(path), "bytes,", len(out[name]["glyphs"]), "characters")
json.dump(out, open(os.path.join(HERE, "fonts.json"), "w"), separators=(",", ":"))
