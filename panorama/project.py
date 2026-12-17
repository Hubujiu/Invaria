"""Bounded Agent packets, referential validation and reversible projections."""

import re
from collections import Counter, defaultdict
from pathlib import PurePosixPath

from model import key

SCHEMA = "invaria.labels/1"


def intro(g):
    for path in ("README.md", "README.rst"):
        for i, row in enumerate(g["files"].get(path, []), 1):
            if len(row) > 22 and not re.match(r"^\s*([-*+#!<|=>.\[\x60~]|https?:)", row):
                ref = "e" + key(g["pin"], path, i, i)
                g["evidence"][ref] = dict(pin=g["pin"], file=path, line=i, end=i)
                return dict(
                    text=re.sub(r"\[([^]]+)\]\([^)]+\)", r"\1", row[:260]).replace(chr(96), ""), ref=ref
                )
    return dict(text="用途待核对", ref=None)


def group(g):
    actions = defaultdict(list)
    for ident, n in g["nodes"].items():
        if n["kind"] != "action" or n["scope"] != "source":
            continue
        f = PurePosixPath(n["file"])
        stem = str(f.with_suffix(""))
        # Public library methods are usable entry points in their own right.
        if n["language"] == "python" and not n["symbol"].startswith("_") and not n.get("nested"):
            stem += " · " + n["name"]
        actions[stem].append(ident)
    entries = {
        r["dst"] for r in g["edges"] if r["kind"] == "triggers" and g["nodes"][r["src"]]["kind"] == "entry"
    }
    rows = []
    stems = Counter(k.rsplit("/", 1)[-1] for k in actions)
    for k, ids in actions.items():
        ids.sort(key=lambda i: (i not in entries, g["nodes"][i].get("nested", False)))
        stem = k.split("/")[-1].replace("_", " ")
        if stems[k.rsplit("/", 1)[-1]] > 1:
            stem = k
        rows.append(
            dict(id="f" + key(k), title=stem, origin="program", actions=ids, refs=[g["nodes"][ids[0]]["ref"]])
        )
    # Prefer distinct modules with a statically declared entry, then round-robin files.
    ordered = defaultdict(list)
    for row in sorted(rows, key=lambda r: r["actions"][0] not in entries):
        ordered[g["nodes"][row["actions"][0]]["file"]].append(row)
    ranked = ((j, r) for items in ordered.values() for j, r in enumerate(items))
    return [r for _, r in sorted(ranked, key=lambda pair: pair[0])]


def packet(g, offset=0, limit=22, query=""):
    """Source text is untrusted input. Don't offer unbounded file or repo reads."""
    if offset < 0 or not 1 <= limit <= 32:
        raise ValueError("packet offset/limit")
    rows = []
    # Keep overview packets diverse even if the repository starts with a large file.
    priority = {f["actions"][0]: k for k, f in enumerate(g["groups"])}
    ordered = sorted(
        g["nodes"].items(),
        key=lambda item: (
            priority.get(item[0], len(priority)),
            item[1]["kind"] not in {"entry", "action", "entity"},
            item[1]["file"],
            g["evidence"][item[1]["ref"]]["line"],
        ),
    )
    for ident, n in ordered:
        if n["scope"] != "source" or n["kind"] not in {"entity", "action", "entry", "target"}:
            continue
        e = g["evidence"][n["ref"]]
        if query.casefold() not in (n["file"] + " " + n["name"]).casefold():
            continue
        rows.append(
            dict(
                id=ident,
                ref=n["ref"],
                kind=n["kind"],
                name=n["name"][:110],
                at=n["file"] + ":" + str(e["line"]),
                excerpt=g["files"][n["file"]][e["line"] - 1][:180],
                parameters=n.get("parameters", [])[:8],
            )
        )
    batch = rows[offset : offset + limit]
    lookup = {r["id"]: r for r in batch}
    for e in g["edges"]:
        if (
            e["src"] in lookup
            and e["kind"] not in {"owns", "depends", "links", "compiles"}
            and e["mode"] != "unknown"
        ):
            facts = lookup[e["src"]].setdefault("facts", [])
            if len(facts) < 4 and e["dst"]:
                target = g["nodes"][e["dst"]]
                facts.append(dict(kind=e["kind"], target=target["name"][:85], ref=e["ref"], mode=e["mode"]))
    return dict(pin=g["pin"], description=g["intro"], offset=offset, total=len(rows), rows=batch)


def context(g, ident, offset):
    """Fetch a bounded excerpt plus a few directly adjacent facts by indexed ID."""
    if ident not in g["nodes"] or offset < 0:
        raise ValueError("unknown node or offset")
    n = g["nodes"][ident]
    site = g["evidence"][n["ref"]]
    start = site["line"] + offset
    if start > site["end"]:
        raise ValueError("outside selected definition")
    lines = g["files"][site["file"]][start - 1 : min(site["end"], start + 23)]
    edges = [
        e
        for e in g["edges"]
        if ident in (e["src"], e["dst"]) and start <= g["evidence"][e["ref"]]["line"] < start + 24
    ][:18]
    return dict(
        pin=g["pin"],
        id=ident,
        ref=n["ref"],
        file=site["file"],
        line=start,
        lines=[line[:240] for line in lines],
        edges=edges,
    )


def validate(g, doc, allowed=None):
    """An annotation can only label/group known facts. It cannot add a call or a read/write."""
    if (
        not isinstance(doc, dict)
        or set(doc) != {"schema", "pin", "labels"}
        or doc["schema"] != SCHEMA
        or doc["pin"] != g["pin"]
    ):
        raise ValueError("wrong annotation schema or pin")
    if not isinstance(doc["labels"], list) or len(doc["labels"]) > 512:
        raise ValueError("invalid label batch")
    nodes = g["nodes"]
    checked = []
    for row in doc["labels"]:
        if not isinstance(row, dict) or set(row) - {"kind", "text", "refs", "ids", "values"}:
            raise ValueError("unrecognized annotation fields")
        kind = row.get("kind")
        if kind not in {"purpose", "role", "capability", "entity", "action", "virtual"}:
            raise ValueError("unknown label kind")
        if not isinstance(row.get("text"), str) or not 1 <= len(row["text"].strip()) <= 240:
            raise ValueError("invalid label text")
        refs, ids, values = (row.get(k, []) for k in ("refs", "ids", "values"))
        for seq in (refs, ids, values):
            if not isinstance(seq, list) or len(seq) > 128 or not all(isinstance(i, str) for i in seq):
                raise ValueError("invalid reference list")
        if any(
            r not in g["evidence"]
            or g["evidence"][r]["pin"] != g["pin"]
            or (allowed is not None and r not in allowed)
            for r in refs
        ):
            raise ValueError("unknown or out-of-batch evidence")
        if any(i not in nodes or nodes[i]["scope"] != "source" for i in ids):
            raise ValueError("invalid annotated node")
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate subject")
        for ref in refs:
            site = g["evidence"][ref]
            if ref != "e" + key(g["pin"], site["file"], site["line"], site["end"]) or not (
                site["file"] in g["files"]
                and 1 <= site["line"] <= site["end"] <= len(g["files"][site["file"]])
            ):
                raise ValueError("evidence location mismatch")
        if ids and any(nodes[i]["ref"] not in refs for i in ids):
            raise ValueError("missing node evidence")
        if kind in {"capability", "action", "entity", "virtual"} and refs:
            required = "entity" if kind == "entity" else "action"
            if not ids or any(nodes[i]["kind"] != required for i in ids):
                raise ValueError("wrong label subject")
            if kind in {"entity", "action"} and len(ids) != 1:
                raise ValueError("one label per subject")
        if kind == "virtual" and refs:
            params = {i + "." + p["name"]: p["ref"] for i in ids for p in nodes[i]["parameters"]}
            if not values or any(v not in params or params[v] not in refs for v in values):
                raise ValueError("virtual entities require cited parameters")
        elif values:
            raise ValueError("only virtual entities have parameter mappings")
        checked.append(
            dict(
                kind=kind,
                text=row["text"].strip(),
                refs=refs,
                ids=ids,
                values=values,
                status="annotated" if refs else "pending",
            )
        )
    return checked


def prepare(g):
    g["intro"] = intro(g)
    g["groups"] = group(g)
    return g


def project(g, labels=()):
    """Keep machine edges immutable. A feature is a selection, never an asserted trace."""
    nodes = g["nodes"]
    features, aliases, virtual, roles, pending = [], {}, {}, [], []
    if not any(r["kind"] == "role" for r in labels):
        api = next((n for n in nodes.values() if n.get("role") == "api"), None)
        executable = next((n for n in nodes.values() if n.get("role") == "executable"), None)
        if api or executable:
            roles.append(
                dict(
                    text="公开 API 调用方（候选）" if api else "可执行程序使用者（候选）",
                    refs=[(api or executable)["ref"]],
                )
            )
    purpose = g["intro"]
    claimed = set()
    for r in labels:
        if r["status"] == "pending":
            pending.append(r)
            continue
        kind = r["kind"]
        if kind == "purpose":
            purpose = dict(text=r["text"], ref=r["refs"][0], origin="agent", refs=r["refs"])
        elif kind == "role":
            roles.append(r)
        elif kind == "capability":
            claimed.update(r["ids"])
            features.append(
                dict(
                    id="f" + key(sorted(r["ids"])),
                    title=r["text"],
                    actions=list(dict.fromkeys(r["ids"])),
                    origin="agent",
                    refs=r["refs"],
                )
            )
        elif kind == "virtual":
            v = "v" + key(sorted(r["values"]))
            virtual[v] = dict(
                id=v,
                kind="entity",
                form="virtual",
                scope="source",
                name=r["text"],
                ref=r["refs"][0],
                file=g["evidence"][r["refs"][0]]["file"],
                values=r["values"],
                subjects=r["ids"],
                refs=r["refs"],
            )
        else:
            aliases[r["ids"][0]] = r
    for f in g["groups"]:
        rest = [i for i in f["actions"] if i not in claimed]
        if rest:
            features.append(dict(f, actions=rest, refs=[nodes[rest[0]]["ref"]]))
    calls, uses, back, local = defaultdict(list), defaultdict(set), defaultdict(set), defaultdict(list)
    for e in g["edges"]:
        a, b = e["src"], e["dst"]
        if not b or e["mode"] == "unknown":
            continue
        if e["kind"] == "owns" and nodes[a]["kind"] == nodes[b]["kind"] == "action":
            local[a].append(b)
        if e["kind"] == "calls" and nodes[b]["scope"] == "source":
            calls[a].append(b)
        if e["kind"] in {"read", "write", "accepts"}:
            uses[a].add(b)
            if nodes[b].get("parent"):
                uses[a].add(nodes[b]["parent"])
        if e["kind"] == "owns" and nodes[a]["kind"] == "entity" and nodes[b]["kind"] == "action":
            uses[b].add(a)
    for v, item in virtual.items():
        for i in item["subjects"]:
            uses[i].add(v)
    for f in features:
        direct = f["actions"]
        # One hop. Never flood all connected components with a shared helper.
        f["local"] = list(dict.fromkeys(y for x in direct for y in local[x] if y not in direct))
        extra = list(dict.fromkeys(y for x in direct for y in calls[x] if y not in direct))
        f["related"] = extra
        f["entities"] = sorted({y for x in direct + extra + f["local"] for y in uses[x]})
        for i in direct + extra + f["local"] + f["entities"]:
            back[i].add(f["id"])
    if len({f["id"] for f in features}) != len(features):
        raise ValueError("duplicate feature group")
    core = sorted(
        (i for i in back if i in virtual or nodes[i]["kind"] == "entity"),
        key=lambda i: (i not in aliases and i not in virtual, -len(back[i]), i),
    )
    picked = []
    for f in features[:9]:
        if set(f["entities"]) & set(picked):
            continue
        match = next((i for i in core if i in f["entities"] and i not in picked), None)
        if match:
            picked.append(match)
    core = picked + [i for i in core if i not in picked]
    g["access"] = access_index(g)
    g["view"] = dict(
        features=features,
        aliases=aliases,
        virtual=virtual,
        roles=roles,
        purpose=purpose,
        pending=pending,
        core=core,
        reverse={k: sorted(v) for k, v in back.items()},
    )
    return g


def access_index(g):
    """Group direct sites, calls into known writers, and unresolved aliases separately."""
    direct, unknown, callers = defaultdict(list), defaultdict(list), defaultdict(list)
    for e in g["edges"]:
        if e["kind"] == "calls" and e["dst"]:
            callers[e["dst"]].append(e)
        if e["kind"] not in {"read", "write"}:
            continue
        if e["mode"] == "unknown":
            for i in [e["dst"]] if e["dst"] else e.get("possible", []):
                unknown[i].append(e["id"])
        else:
            direct[e["dst"]].append(e)
    result = {}
    for i in sorted(set(direct) | set(unknown)):
        writers = {e["src"] for e in direct[i] if e["kind"] == "write"}
        via = [e["id"] for w in sorted(writers) for e in callers[w] if e["src"] != w]
        shared = [w for w in sorted(writers) if len({e["src"] for e in callers[w] if e["src"] != w}) >= 2]
        result[i] = dict(direct=[e["id"] for e in direct[i]], via=via, shared=shared, unknown=unknown[i])
    return result
