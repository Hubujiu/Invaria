"""Source coordinates and fact constructors. No architecture configuration here."""
from bisect import bisect_right
from hashlib import sha256
import json
import re


def structural_digest(parts):
    # Frame each item. Literal contents may include whitespace and delimiters.
    h = sha256()
    for part in parts:
        h.update(len(part).to_bytes(8, 'little'))
        h.update(part)
    return h.hexdigest()


def cst_fingerprint(node):
    def parts():
        stack = [node]
        while stack:
            n = stack.pop()
            if n is None:
                yield b')'
                continue
            if 'comment' in n.type and not n.text.startswith((b'//go:', b'//export ', b'// +build')):
                continue
            yield n.type.encode()
            if n.child_count:
                stack.append(None)
                stack.extend(reversed(n.children))
            else:
                yield n.text
    return structural_digest(parts())


class Graph:
    def __init__(self, files, engine):
        self.data = dict(engine=engine, files=sorted(files), scopes={f: {} for f in files}, dependencies={}, exports={}, symbols=[], imports=[],
                         calls=[], accesses=[], references=[], problems=[], provides=[], requires=[], anchors=[], parseErrors=[])
        self.sources = {k: v.encode() for k, v in files.items()}
        self.starts = {k: [0] + [m.end() for m in re.finditer(rb'\r\n?|\n', v)]
                       for k, v in self.sources.items()}
        self.ids = {}
        self.seen = set()
        self._digests = {}

    def loc(self, file, start, end=None):
        """Physical UTF-8 byte offsets in, 1-based UTF-16 columns out (also for #line)."""
        offsets = self.starts[file]
        row = bisect_right(offsets, start)
        prefix = self.sources[file][offsets[row-1]:start].decode('utf-8')
        return dict(file=file, line=row, column=len(prefix.encode('utf-16-le')) // 2 + 1,
                    end=bisect_right(offsets, max(start, (end or start) - 1)))

    def add(self, key, site, **rest):
        row = {**site, **rest}
        stamp = key, json.dumps(row, sort_keys=True)
        if stamp not in self.seen:
            self.data[key].append(row)
            self.seen.add(stamp)

    def problem(self, site, message, kind="ambiguous-link"):
        self.add("problems", site, message=message, kind=kind)

    def error(self, site, message, code="SYNTAX"):
        self.add("parseErrors", site, message=message, code=code)

    def anchor(self, site, kind, caller, **data):
        self.add("anchors", site, **data, kind=kind+"-anchor",
                 **{"from":caller or site["file"]+"#<module>"})

    def symbol(self, site, name, kind, export=True, doc="", ident=None, storage=None, signature=None, typed=False, node=None, slot=None):
        key = site["file"] + '#' + (ident or name)
        row = dict(**site, id=key, name=name, kind=kind, doc=doc or "")
        if slot:
            row['slot'] = slot
        if storage:
            row['storage']=storage
        if signature and kind == 'function':
            row.update(signature=signature, signatureKind='typed' if typed else 'syntax')
        if key in self.ids and self.ids[key] != row:
            self.problem(site, "Ambiguous definition " + name)
            return None
        if node is not None:
            # A declaration group may supply hundreds of individual names.
            if node not in self._digests:
                self._digests[node] = cst_fingerprint(node)
            self.data['scopes'][site['file']][key] = self._digests[node]
        self.ids[key] = row
        self.add("symbols", row)
        if export:
            self.expose(site, name, key)
        return key

    def expose(self, site, name, target):
        key = site["file"] + '#' + name
        if self.data["exports"].get(key, target) != target:
            self.problem(site, "Ambiguous export " + name)
        else:
            self.data["exports"][key] = target

    def depend(self, caller, dest):
        # A reference to a constant can affect a decision without implying
        # any call, mutable storage read, or other runtime effect.
        self.data['dependencies'].setdefault(caller, set()).add(dest)

    def ref(self, site, caller, dest, kind, method=None, via=None, resolution=None):
        row = {**site, "from": caller or site["file"] + '#<module>'}
        if resolution:
            row["resolution"] = resolution
        if via:
            row["via"] = via
        if isinstance(dest, dict):
            self.add("requires", row, **dest, kind=kind, method=method)
        elif kind == "call":
            self.add("calls", row, to=dest)
        else:
            self.add("accesses", row, binding=dest, kind=kind, method=method)
