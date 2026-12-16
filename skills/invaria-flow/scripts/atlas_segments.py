"""Embed a large analysis as independently readable, offline gzip members."""
import base64
import gzip
import io
import json
import re
import zlib
from pathlib import Path

SCHEMA = "invaria-segments/1"
LOADER = Path(__file__).resolve().parents[1] / "templates" / "atlas-segments.js"
TAG = b'<script id="%s" type="application/json">%s</script>'
DATA_MARKER = TAG % (b"payload", b"/*PROJECT_DATA*/")
JS_MARKER = b"/*SEGMENT_LOADER*/"
GROUP = 24
# Only these fields move out of the main index. Unknown fields stay in place.
COLUMNS = ("cfg", "view", "calls", "branches", "returns", "assertions", "decorators", "decoratorSites",
           "params", "responses")
MASK = {name: 1 << i for i, name in enumerate(COLUMNS)}


def _script(name, value):
    raw = json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=True, allow_nan=False)
    buffer = io.BytesIO()
    # A fixed empty filename, timestamp and portable OS byte avoid host-specific headers.
    with gzip.GzipFile(filename="", fileobj=buffer, mode="wb", compresslevel=3, mtime=0) as stream:
        stream.write(raw.encode("ascii"))
    return TAG % (name.encode("ascii"), base64.b64encode(buffer.getvalue()))


def _links(fn, ids):
    """Mirror the map's single-target test. The call itself remains in its function."""
    return [[ids[c["target"]], i] for i, c in enumerate(fn.get("calls", ()))
            if c.get("target") and c["target"] in ids and len(c.get("candidates") or ()) <= 1]


def _search(fn):
    return ([r.get("value") for r in fn.get("returns", ())]
            + [b.get("condition") for b in fn.get("branches", ())])


def _dangling(fn):
    return any(c.get("candidates") and not c.get("target") for c in fn.get("calls", ()))


def _lines(rows):
    """Index available source buttons without loading the text of every diagnostic."""
    items = rows.items() if isinstance(rows, dict) else enumerate(rows)
    spans = []
    for n in sorted(int(k) for k, text in items if isinstance(text, str)):
        if spans and spans[-1][1] + 1 == n:
            spans[-1][1] = n
        else:
            spans.append([n, n])
    return spans


def render(template: bytes, data: dict) -> bytes:
    """Build one self-contained page. Neither the analysis nor the template is modified."""
    if data.get("schema") != "invaria-analysis/1":
        raise ValueError("Expected a single analysis for the segmented atlas")
    if template.count(DATA_MARKER) != 1 or template.count(JS_MARKER) != 1:
        raise ValueError("Missing or repeated atlas segment marker")
    scripts = []

    def add(value):
        key = f"c{len(scripts)}"
        scripts.append(_script(key, value))
        return key

    root = dict(data, functions=[])
    functions = data["functions"]
    ids = {fn["id"]: i for i, fn in enumerate(functions)}
    index, links = [], []
    for start in range(0, len(functions), GROUP):
        rows = functions[start:start + GROUP]
        body = [{k: v for k, v in fn.items() if k in MASK} for fn in rows]
        key = add(body)
        for offset, fn in enumerate(rows):
            root["functions"].append({k: v for k, v in fn.items() if k not in MASK})
            index.append([key, offset, sum(MASK[k] for k in body[offset]), _dangling(fn)])
            links.append(_links(fn, ids))
    files, lines_available = {}, {}
    for field in ("excerpts", "beforeExcerpts"):
        if field not in data:
            continue
        files[field] = {}
        root[field] = {}
        for path, lines in sorted(data[field].items()):
            # The same file may arrive as an AST line map or from persisted JSON.
            if isinstance(lines, dict):
                lines = {str(k): v for k, v in lines.items()}
            if field == "excerpts":
                lines_available[path] = _lines(lines)
            files[field][path] = add({path: lines})
    plan = dict(schema=SCHEMA, root=root, columns=COLUMNS, index=index, links=links, files=files,
                lines=lines_available)
    scripts.append(_script("searchTerms", [_search(fn) for fn in functions]))
    scripts.append(_script("payload", plan))
    loader = LOADER.read_text("utf8").encode("utf8")
    return template.replace(JS_MARKER, loader).replace(DATA_MARKER, b"\n".join(scripts))


def _restore(page):
    chunks = {}
    for tag in re.finditer(rb'<script id="([^"]+)" type="application/json">([^<]*)</script>', page):
        key = tag[1].decode("ascii")
        if key in chunks:
            raise ValueError("Duplicate atlas segment: " + key)
        chunks[key] = tag[2]

    def take(key):
        return json.loads(gzip.decompress(base64.b64decode(chunks.pop(key), validate=True)))

    plan = take("payload")
    root = plan["root"]
    if plan["schema"] != SCHEMA or root["schema"] != "invaria-analysis/1" or plan["columns"] != list(COLUMNS):
        raise ValueError("Unsupported atlas segment schema")
    terms = take("searchTerms")
    ids = {fn["id"]: i for i, fn in enumerate(root["functions"])}
    rows = []
    for fn, index, links, search in zip(root["functions"], plan["index"], plan["links"], terms, strict=True):
        key, offset, mask, dangling = index
        if offset == 0:
            if rows:
                raise ValueError("Unused atlas function rows")
            rows = take(key)
            block = key
            size = len(rows)
        if not rows or block != key or offset != size - len(rows):
            raise ValueError("Invalid atlas function offset")
        detail = rows.pop(0)
        if (detail.keys() & fn.keys() or not detail.keys() <= MASK.keys()
                or mask != sum(MASK[k] for k in detail)):
            raise ValueError("Invalid atlas function fields")
        fn.update(detail)
        if links != _links(fn, ids) or search != _search(fn) or dangling != _dangling(fn):
            raise ValueError("Invalid atlas lookup index")
    for field, sources in plan["files"].items():
        if field not in ("excerpts", "beforeExcerpts") or root[field] != {}:
            raise ValueError("Invalid atlas source index")
        for path, key in sources.items():
            entry = take(key)
            if list(entry) != [path]:
                raise ValueError("Mismatched atlas source segment")
            root[field][path] = entry[path]
    if rows or chunks:
        raise ValueError("Unused atlas data")
    if plan["lines"] != {path: _lines(lines) for path, lines in root.get("excerpts", {}).items()}:
        raise ValueError("Invalid source line index")
    return root


def restore(page: bytes) -> dict:
    """Reconstruct a generated report for offline verification without running its JS."""
    try:
        return _restore(page)
    except (KeyError, IndexError, AttributeError, TypeError, ValueError, OSError, EOFError, zlib.error) as exc:
        raise ValueError("Invalid or damaged atlas segments") from exc
