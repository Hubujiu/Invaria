"""Subset Noto Sans SC to the glyphs used by this demo. See vendor/NOTO-LICENSE."""
import gzip
import pathlib
import re
from fontTools import subset
from fontTools.ttLib import TTFont

root = pathlib.Path(__file__).resolve().parents[1]
sources = [p.read_text(encoding="utf8") for p in (root/"ui").glob("*") if p.is_file()]
sources.extend(p.read_text(encoding="utf8") for p in (root/"vendor").glob("*.json"))
sources.extend(p.read_text(encoding="utf8") for folder in ("model", "lib") for p in (root/folder).glob("*.mjs"))
glyphs = set(re.findall(r"[\u3000-\u9fff\uff00-\uffef]", "".join(sources)))
options = subset.Options()
options.flavor = "woff2"
options.hinting = False
font = TTFont(root/"output/sources/noto-sc.ttf")
subsetter = subset.Subsetter(options=options)
subsetter.populate(text="".join(sorted(glyphs)))
subsetter.subset(font)
font.flavor = "woff2"
font.save(root/"vendor/noto-sc.woff2")
print(len(glyphs), "glyphs", (root/"vendor/noto-sc.woff2").stat().st_size, "bytes")
