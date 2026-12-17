"""Build a bounded, source-anchored review of two already analyzed commits."""

from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from source_snapshot import kind as source_kind


PIN = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
HUNK = re.compile(rb"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", re.M)
STATUS = {"A": "added", "D": "deleted", "M": "modified", "R": "renamed", "T": "type-changed"}
MAX_BYTES = 32 * 1024 * 1024
MAX_LINES = 250_000
DIFF_TREE = ("diff-tree", "-r", "--no-commit-id", "--no-ext-diff", "--no-textconv",
             "--no-color", "--find-renames=50%", "-z")


def _pins(base, head):
    if not (PIN.fullmatch(base) and PIN.fullmatch(head) and len(base) == len(head)):
        raise ValueError("需提供同一仓库的两个完整 Git 提交号")


def _path(name):
    if (not isinstance(name, str) or re.search(r"[\\:\x00-\x1f]", name)
            or any(part in ("", ".", "..", ".git") for part in name.split("/"))):
        raise ValueError("需要安全的仓库相对文件路径")
    return name


def _git(env, cwd, *args, data=b""):
    # Never change the process's own working directory or load Python from the target.
    cmd = ["git", "--no-pager", "--no-replace-objects", "--literal-pathspecs", "-C", str(cwd),
           "-c", "core.hooksPath=" + os.devnull, "-c", "core.fsmonitor=false", *args]
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(cmd, env=env, input=data, stdout=output, stderr=subprocess.PIPE, timeout=60)
        if result.returncode:
            raise ValueError("Git 读取失败，请核对仓库、提交与本地对象是否完整")
        if output.tell() > MAX_BYTES:
            raise ValueError("补丁超过 32 MiB，请按目录或文件缩小范围")
        output.seek(0)
        return output.read()


def _numstat(raw):
    parts = iter(raw.split(b"\0")[:-1])
    for record in parts:
        added, deleted, path = record.split(b"\t", 2)
        names = [path] if path else [next(parts), next(parts)]
        yield [name.decode("utf8", "surrogateescape") for name in names], (
            None if added == b"-" else int(added)), (None if deleted == b"-" else int(deleted))


def _totals(rows, graphql_schema=None):
    total = added = deleted = binary = unsupported = 0
    for names, plus, minus in rows:
        total += 1
        added += plus or 0
        deleted += minus or 0
        binary += plus is None
        unsupported += not any(source_kind(name) or name == graphql_schema for name in names if name)
    return dict(totalFiles=total, totalAddedLines=added, totalDeletedLines=deleted,
                binaryFiles=binary, unsupportedFiles=unsupported)


def _scoped_patch(env, cwd, base, head, scope, stats):
    def patch(paths):
        if paths == []:
            return b""
        return _git(env, cwd, *DIFF_TREE, "--raw", "--patch", "--unified=0", base, head, "--", *(paths or []))

    if not scope or sum(len(name.encode()) + 3 for name in scope) <= 20_000:
        return patch(scope)
    # A snapshot filter can expand to thousands of paths, exceeding Windows argv.
    # Batch only changed files, keeping both ends of each selected rename together.
    selected = set(scope)
    batches, length = [[]], 0
    for names, _, _ in stats:
        paths = [p for p in names if p in selected]
        size = sum(len(p.encode()) + 3 for p in paths)
        if length + size > 20_000:
            batches.append([])
            length = 0
        batches[-1].extend(paths)
        length += size
    headers, bodies, size = [], [], 0
    for batch in batches:
        raw = patch(batch)
        size += len(raw)
        if size > MAX_BYTES:
            raise ValueError("补丁超过 32 MiB，请按目录或文件缩小范围")
        if raw:
            header, _, body = raw.partition(b"\0\0")
            headers.append(header)
            bodies.append(body)
    return b"\0".join(headers) + b"\0\0" + b"".join(bodies) if headers else b""


def git_diff(repo, base, head, paths=None, *, graphql_schema=None):
    """Read two trees, without a checkout. Only positions survive in the returned diff."""
    _pins(base, head)
    root = Path(repo).resolve(strict=True)
    if isinstance(paths, str):
        paths = [paths]
    scope = sorted({_path(name) for name in paths}) if paths is not None else None
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ATTR_NOSYSTEM="1",
               GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="",
               GIT_TERMINAL_PROMPT="0", GIT_CEILING_DIRECTORIES=str(root.parent), LC_ALL="C")
    location = _git(env, root, "rev-parse", "--path-format=absolute", "--git-path", "objects")
    # Read the object database through an empty bare repo. Local config, attributes,
    # refs, replace objects, index and worktree edits cannot change the comparison.
    with tempfile.TemporaryDirectory(prefix="invaria-pr-") as tmp:
        fmt = "sha1" if len(base) == 40 else "sha256"
        _git(env, tmp, "init", "--quiet", "--bare", "--template=", "--object-format=" + fmt)
        env["GIT_OBJECT_DIRECTORY"] = os.fsdecode(location.rstrip(b"\n"))
        pins = f"{base}\n{head}\n".encode()
        if _git(env, tmp, "cat-file", "--batch-check=%(objecttype)", data=pins) != b"commit\ncommit\n":
            raise ValueError("两个提交号必须都指向本地 Git 提交")
        stats = None
        if scope is not None:
            # Export counts only. No out-of-scope paths or source enter the report.
            stats = list(_numstat(_git(env, tmp, *DIFF_TREE, "--numstat", base, head, "--")))
        raw = _scoped_patch(env, tmp, base, head, scope, stats)
    files, moves = _parse(raw)
    return dict(base=base, head=head, files=files, moves=moves, paths=scope,
                totals=_totals(stats, graphql_schema) if stats is not None else None)


def _block(blocks, name, start, lines):
    # Git may move separator blank lines along with a whole declaration.
    while lines and not lines[-1].strip():
        lines.pop()
    offset = next((i for i, line in enumerate(lines) if line.strip()), len(lines))
    if offset < len(lines):
        digest = sha256(b"\n".join(lines[offset:])).digest()
        blocks[digest].append((name, start + offset, len(lines) - offset))


def _parse(raw):
    if not raw:
        return [], []
    names, _, patch = raw.partition(b"\0\0")
    parts = iter(names.split(b"\0"))
    patches = iter(re.split(rb"^diff --git ", patch, flags=re.M)[1:])
    old, new, files = defaultdict(list), defaultdict(list), []
    total = 0
    for header in parts:
        code = header.split()[-1].decode("ascii")
        path = _path(next(parts).decode("utf-8"))
        name = _path(next(parts).decode("utf-8")) if code.startswith("R") else path
        chunk = next(patches)
        if code == "T":
            chunk += next(patches)  # deleting one type and creating another
        hunks = []
        matches = list(HUNK.finditer(chunk))
        for i, match in enumerate(matches):
            a, n, b, m = map(int, match.groups(default=b"1"))
            total += n + m
            if total > MAX_LINES:
                raise ValueError("变更超过 25 万行，请缩小范围")
            hunks.append(dict(oldLine=a, oldCount=n, line=b, count=m))
            body = chunk[match.end():matches[i+1].start() if i+1 < len(matches) else None]
            if code != "T" and b"\n\\ No newline" not in body:
                _block(old, path, a, re.findall(rb"^-(.*)$", body, re.M))
                _block(new, name, b, re.findall(rb"^\+(.*)$", body, re.M))
        files.append(dict(oldFile=None if code == "A" else path, file=name, status=STATUS[code[0]],
                          binary=bool(re.search(rb"^Binary files ", chunk, re.M)), hunks=hunks))
    if next(patches, None) is not None:
        raise ValueError("Git 补丁与文件清单不一致")
    moves = []
    for digest, rows in old.items():
        if len(rows) == len(new.get(digest, [])) == 1:
            path, a, n = rows[0]
            name, b, _ = new[digest][0]
            if (path, a) != (name, b):
                moves.append(dict(oldFile=path, oldLine=a, file=name, line=b, count=n))
    return files, moves


def _location(fn, **extra):
    return dict(id=fn["id"], file=fn["file"], symbol=fn["symbol"], line=fn["line"]) | extra


def _test(fn):
    if fn.get("test") is False and any(not d.get("testOnly") for d in fn.get("declarations", [])):
        return False
    return bool(fn.get("test") or re.search(r"(^|[./])(test_|Test[A-Z]|test$)", fn["symbol"])
                or re.search(r"(^|/)(tests?/|test_[^/]+$)|[._](test|spec)\.", fn["file"]))


def _parameters(fn, edits):
    """Keep the argument expressions as written. Never import or expand fixtures."""
    return [dict(site, changed=_overlaps(edits, site["line"], site["end"]))
            for site in fn.get("decoratorSites", [])
            if re.match(r"(?:\w+\.)*mark\.parametrize\s*\(", site["text"])]


class _Index:
    def __init__(self, doc, side):
        self.side = side
        self.functions = {}
        self.by_file = defaultdict(list)
        self.callers = defaultdict(list)
        self.hits = defaultdict(list)
        self.test_sites = {}
        self.diagnostics = {d.get("file") for d in doc.get("diagnostics", [])} | set(doc.get("skipped", []))
        self.unclassified = set(doc.get("architecture", {}).get("unclassified", []))
        names = Counter((fn["file"], fn["symbol"]) for fn in doc["functions"])
        self.duplicates = set()
        self.ambiguous = set()
        for fn in doc["functions"]:
            key = fn["id"]
            if key in self.functions or not 1 <= fn["line"] <= fn["end"]:
                raise ValueError("重复标识或无效函数范围 " + key)
            self.functions[key] = fn
            if names[fn["file"], fn["symbol"]] > 1 and not _java_method(fn):
                self.duplicates.add(key)
            self.by_file[_path(fn["file"])].append(fn)
            for call in fn["calls"]:
                if call.get("target"):
                    self.callers[call["target"]].append((fn, call, True))
                else:
                    for candidate in call.get("candidates", []):
                        self.callers[candidate].append((fn, call, False))

    def unavailable(self, file):
        return file in self.diagnostics and not self.by_file.get(file)

    def assertions_for(self, test, call):
        """Line overlap is stronger than an assertion later in a changed test."""
        key = test["id"]
        if key not in self.test_sites:
            lines = sorted({c["line"] for c in test["calls"] if c.get("target")})
            sites, later = defaultdict(list), []
            edits = self.hits.get(key, [])
            parameters_changed = any(p["changed"] for p in _parameters(test, edits))
            for item in _assertions(test):
                lo, hi = item["line"], item.get("end", item["line"])
                included = lines[bisect_left(lines, lo):bisect_right(lines, hi)]
                for line in included:
                    sites[line].append(item)
                if (not included and test.get("testBasis") in (None, "declaration")
                        and (parameters_changed or _overlaps(edits, lo, hi))):
                    later.append(item)
            later.sort(key=lambda a: a["line"])
            self.test_sites[key] = sites, later
        sites, later = self.test_sites[key]
        if call["line"] in sites:
            return sites[call["line"]], "call"
        # At most one lead per call. Do not infer data flow or execution order.
        pos = bisect_right(later, call.get("end", call["line"]), key=lambda a: a["line"])
        return later[pos:pos+1], "same-test"

    def assign(self, file, lines, missed):
        """A nested function owns its own lines. Crossing or tied ranges need review."""
        spans = []
        for fn in self.by_file[file]:
            spans.append((fn["line"], fn["end"], fn))
            # Exact decorator spans avoid absorbing unrelated comments and blank lines.
            for site in fn.get("decoratorSites", []):
                if not 1 <= site["line"] <= site["end"] < fn["line"]:
                    raise ValueError("无效装饰器位置 " + fn["id"])
                spans.append((site["line"], site["end"], fn))
        functions = iter(sorted(spans, key=lambda span: span[0]))
        pending, active = next(functions, None), []
        for line in sorted(lines):
            while pending and pending[0] <= line:
                active.append(pending)
                pending = next(functions, None)
            active = [span for span in active if span[1] >= line]
            if active:
                lo, hi, inner = min(active, key=lambda span: span[1] - span[0])
                if all(f is inner or (a <= lo and b >= hi and (a, b) != (lo, hi)) for a, b, f in active):
                    self.hits[inner["id"]].append(line)
                    continue
            reason = "多处定义重叠，无法唯一定位" if active else "变更行不在已解析的函数内"
            if (missed and missed[-1]["side"] == self.side and missed[-1]["file"] == file
                    and missed[-1]["reason"] == reason and missed[-1]["end"] == line - 1):
                missed[-1]["end"] = line
            else:
                missed.append(dict(side=self.side, file=file, line=line, end=line, reason=reason))


def _assign(files, before, after):
    missed, totals = [], Counter()
    for row in files:
        name, old = _path(row["file"]), row["oldFile"]
        if old:
            _path(old)
        if not row["hunks"] and (row["status"] != "renamed" or row.get("binary")):
            side = "before" if row["status"] == "deleted" else "after"
            reason = "二进制文件没有可比文本行" if row.get("binary") else "文件属性或空文件变化"
            missed.append(dict(side=side, file=name, line=None, end=None, reason=reason))
        for index, path, start, size in ((before, old, "oldLine", "oldCount"), (after, name, "line", "count")):
            lines = set()
            for hunk in row["hunks"]:
                pos, count = hunk[start], hunk[size]
                if (type(pos) is not int or type(count) is not int or min(pos, count) < 0
                        or (count and (not pos or not path))):
                    raise ValueError("无效补丁位置")
                totals[index.side] += count
                if totals.total() > MAX_LINES:
                    raise ValueError("变更超过 25 万行，请缩小范围")
                lines.update(range(pos, pos + count))
            if lines:
                index.assign(path, lines, missed)
    return missed, totals


def _java_method(fn):
    return fn.get("language") == "java" and not fn.get("anonymous")


def _java_pairs(before, after, renames):
    """Match declarations by syntax. A line number or '#2' is local to one revision."""
    def groups(index, aliases):
        result = defaultdict(lambda: defaultdict(list))
        for fn in index.functions.values():
            if not _java_method(fn):
                continue
            file = aliases.get(fn["file"], fn["file"])
            sig = fn.get("javaSignature")
            # Without a signature the unsuffixed display name can only block a match.
            name = sig["qualified"] if sig else fn["symbol"].partition("#")[0]
            key = (sig["constructor"], tuple(sig["types"])) if sig else None
            result[file, name][key].append(fn["id"])
        return result

    old, new = groups(before, renames), groups(after, {})
    pairs = {}
    for name in old.keys() | new.keys():
        left, right = old.get(name, {}), new.get(name, {})
        a = {key for keys in left.values() for key in keys}
        b = {key for keys in right.values() for key in keys}
        if None not in left and None not in right:
            if len(a) == len(b) == 1 and next(iter(left))[0] == next(iter(right))[0]:
                # A parameter edit on a single declaration is still a modification.
                pairs[next(iter(a))] = next(iter(b))
                continue
            for sig in left.keys() & right.keys():
                if len(left[sig]) == len(right[sig]) == 1:
                    src, dst = left[sig][0], right[sig][0]
                    pairs[src] = dst
                    a.remove(src)
                    b.remove(dst)
        # Changed signatures on both sides, duplicate declarations or incomplete
        # types cannot establish an overload's identity. Keep their own anchors.
        for index, remaining, typed in ((before, a, left), (after, b, right)):
            if (a and b) or None in left or None in right:
                index.ambiguous.update(remaining)
            else:
                for keys in typed.values():
                    if len(keys) > 1:
                        index.ambiguous.update(keys)
    return pairs


def _pair(before, after, diff):
    renames = {r["oldFile"]: r["file"] for r in diff["files"] if r["status"] == "renamed"}
    java = _java_pairs(before, after, renames)
    pairs, moved, used = {}, set(), set()
    blocks = defaultdict(list)
    for block in diff.get("moves", []):
        blocks[block["oldFile"]].append(block)
    for items in blocks.values():
        items.sort(key=lambda b: b["oldLine"])
    by_symbol = defaultdict(list)
    for dst in after.functions.values():
        by_symbol[dst["file"], dst["symbol"]].append(dst)
    for key, src in before.functions.items():
        name = renames.get(src["file"], src["file"])
        options = by_symbol[name, src["symbol"]]
        method = _java_method(src)
        dst = after.functions.get(java.get(key) if method else key)
        # Some adapters suffix declaration IDs with their source line and column.
        if not method and dst is None and len(options) == 1 and key not in before.duplicates:
            dst = options[0]
        source = blocks.get(src["file"], [])
        pos = bisect_right(source, src["line"], key=lambda b: b["oldLine"])
        if pos and key not in before.ambiguous:
            block = source[pos - 1]
            offset = src["line"] - block["oldLine"]
            choices = [dst] if method and dst else by_symbol[block["file"], src["symbol"]]
            matches = [f for f in choices if f["file"] == block["file"]
                       and f["id"] not in after.ambiguous
                       and (not method or f.get("javaSignature") == src["javaSignature"])
                       and src["end"] < block["oldLine"] + block["count"]
                       and f["line"] == block["line"] + offset and f["end"] - f["line"] == src["end"] - src["line"]]
            if len(matches) == 1 and (not dst or matches[0] is dst):
                dst = matches[0]
                moved.add(key)
        if dst and dst["id"] not in used:
            pairs[key] = dst["id"]
            used.add(dst["id"])
            if name != src["file"] and key not in before.hits and dst["id"] not in after.hits:
                moved.add(key)
    # An unpaired deletion can share its old display ID with a *different*
    # declaration at the head. Only the review key is scoped, never a source ID.
    for key in before.functions:
        if key not in pairs:
            pairs[key] = "before:" + key if key in after.functions else key
    return pairs, moved


def _delta(old, new, field, pairs=None):
    # Preserve duplicate occurrences and detect changes to evaluation order independently.
    keys = {"calls": ("name", "target", "condition"),
            "responses": ("framework", "receiver", "kind", "method", "status", "text", "condition"),
            "assignments": ("text", "condition", "scope")}.get(
                field, ("kind", "condition", "value", "cases", "guard", "default"))

    def items(fn):
        result, counts = {}, Counter()
        for row in (fn or {}).get(field, []):
            facts = {k: row[k] for k in keys if k in row}
            if field == "calls" and fn is old and facts.get("target"):
                facts["target"] = pairs.get(facts["target"], facts["target"])
            key = json.dumps(facts, sort_keys=True, ensure_ascii=False)
            counts[key] += 1
            result[key, counts[key]] = row
        return result
    a, b = items(old), items(new)
    return dict(removed=[v for k, v in a.items() if k not in b],
                added=[v for k, v in b.items() if k not in a],
                reordered=[k for k in a if k in b] != [k for k in b if k in a])


def _assertions(fn):
    if fn.get("assertions"):
        return fn["assertions"]
    return [dict(line=c["line"], end=c["line"], text=c["name"])
            for c in fn["calls"] if re.search(r"(^|\.)(?:assert(?:[A-Z_.].*)?|expect)$", c["name"])]


def _overlaps(lines, start, end):
    pos = bisect_left(lines, start)
    return pos < len(lines) and lines[pos] <= end


def _assignments(fn, anchor):
    """Only whole parser-identified statements that overlap an actual edit."""
    rows = []
    for node in fn.get("cfg", {}).get("nodes", []):
        if not node.get("assignment") or not _overlaps(anchor["lines"], node["line"], node["end"]):
            continue
        row = {k: node[k] for k in ("line", "end", "text", "condition", "conditionTruncated", "scope")
               if k in node}
        rows.append(dict(row, node=node["id"]))
    return dict(assignments=rows)


def _responses(row, before, after):
    if row.get("mapping") == "uncertain" or not any(f and f.get("responses") for f in (before, after)):
        return
    # Losing the handler binding also loses extraction, even when the body is unchanged.
    for fn in (before, after):
        if fn and not fn.get("responses") and not any(d.get("kind") == "http" for d in fn.get("declarations", [])):
            row["gaps"].append("一侧未定位到对应的 HTTP 注册，无法对比响应动作。")
            return
    changes = _delta(before, after, "responses")
    if any(changes.values()):
        row["responses"] = changes


def _evidence(row, sides, changed, pairs, limit, risks):
    upstream, downstream, assertions, candidates = {}, {}, {}, {}
    unresolved = set()

    def identity(fn, side):
        return pairs.get(fn["id"], fn["id"]) if side == "before" else fn["id"]

    for index, fn in sides:
        if not fn:
            continue
        side, fid = index.side, fn["id"]
        edits = index.hits.get(fid, [])
        changed_calls = {c["line"] for c in row["calls"]["added" if side == "after" else "removed"]}

        def assertion_sites(test, call=None):
            touched = index.hits.get(test["id"], [])
            rows, basis = index.assertions_for(test, call) if call else (_assertions(test), "changed")
            for item in rows:
                lo, hi = item["line"], item.get("end", item["line"])
                edited = _overlaps(touched, lo, hi)
                if call is None and not edited:
                    continue
                text = item["text"]
                key = (identity(test, side), text)
                previous = assertions.get(key)
                if previous and (side == "before" or basis == "same-test" or previous["basis"] != "same-test"):
                    continue
                site = _location(test, line=lo, end=hi, side=side, text=text, changed=edited, basis=basis)
                if call:
                    site["callLine"] = call["line"]
                if basis == "same-test":
                    site["confidence"] = "candidate"
                if params := _parameters(test, touched):
                    site["parameters"] = params
                assertions[key] = site

        def neighbor(other, caller, call, incoming, resolved):
            key = identity(other, side)
            if key == row["id"]:
                return
            site = _location(other, side=side, callFile=caller["file"], callLine=call["line"],
                             line=call["line"] if incoming else other["line"])
            issue = risks.get((key, fid, call["line"])) if incoming and side == "after" else None
            if issue:
                site.update(findingLine=issue["line"], confidence=issue["confidence"])
            if call.get("condition"):
                site["condition"] = call["condition"]
            if resolved:
                collection = upstream if incoming else downstream
                if issue:
                    collection[key] = site
                current = collection.setdefault(key, site)
                if side == "before" and current["side"] == "after" and current.get("condition") != site.get("condition"):
                    current.update(previousCondition=site.get("condition", ""), previousCallLine=call["line"])
                    if key in candidates and "findingLine" not in candidates[key]:
                        candidates[key].update(current, reason="调用条件已变，需核对何时执行")
            if key not in changed and not _test(other) and not row["test"]:
                reason = "直接调用了变更函数，需核对结果处理" if incoming else "变更行调用了该函数，需核对输入"
                if not resolved:
                    reason = "调用存在多个候选或无法静态确定目标"
                if key not in candidates or issue:
                    candidates[key] = dict(site, via=row["id"], reason=issue["message"] if issue else reason,
                                           direction="upstream" if incoming else "downstream",
                                           resolution="target" if resolved else "candidate")

        if _test(fn):
            assertion_sites(fn)
        for caller, call, resolved in index.callers.get(fid, []):
            if _test(caller):
                if resolved:
                    assertion_sites(caller, call)
            else:
                neighbor(caller, caller, call, True, resolved)
        for call in fn["calls"]:
            target = call.get("target")
            current = pairs.get(target, target) if side == "before" else target
            if (call["line"] not in changed_calls and current not in changed
                    and not _overlaps(edits, call["line"], call.get("end", call["line"]))):
                continue
            options = [target] if target else call.get("candidates", [])
            if not target or target not in index.functions:
                unresolved.add((side, call["line"]))
            for option in options:
                if option in index.functions:
                    neighbor(index.functions[option], fn, call, False, bool(target))

    def priority(item):
        return ("findingLine" not in item, item.get("basis") == "same-test",
                not item.get("changed"), item["side"] != "after",
                item["file"], item["line"], item["id"])

    row["omitted"] = {}
    for field, items in (("upstream", upstream), ("downstream", downstream), ("assertions", assertions)):
        row[field] = sorted(items.values(), key=priority)[:limit]
        row["omitted"][field] = len(items) - len(row[field])
    row["omitted"]["candidates"] = max(0, len(candidates) - limit)
    if not row["test"] and row["status"] != "moved" and row.get("mapping") != "uncertain":
        checks = [item for item in assertions.values() if item["side"] == "after"]
        if not row["after"]:
            row["gaps"].append("请核对原调用方是否已迁移，特别是仓库外的调用。")
        elif not checks:
            row["gaps"].append("未定位到含直接调用的新版断言，请核对间接测试或补回归用例。")
        elif all(c["basis"] == "same-test" for c in checks):
            row["gaps"].append("同一测试中调用行之后有断言，尚未确认这些断言检查了调用结果。")
        elif not any(c["changed"] for c in checks) and any(
                any(row[field].values()) for field in ("branches", "returns")):
            row["gaps"].append("条件或结果发生变化，未找到随之修改的直接断言。")
        if unresolved:
            row["gaps"].append(f"有 {len(unresolved)} 处调用未绑定仓内目标，可能来自外部依赖或动态派发。")
    return sorted(candidates.items(), key=lambda x: priority(x[1]))[:limit]


def _provider(item, owner):
    if item.get("target"):
        return item["target"]
    targets = {c["target"] for c in owner.get("calls", []) if c.get("target")
               and c["line"] == item.get("callLine", item["line"])}
    return next(iter(targets)) if len(targets) == 1 else None


def _new_case(item, original, owner):
    """Cite only an explicit new case on the same selector, never an inferred fallback."""
    labels = {str(item["value"]), repr(item["value"]), json.dumps(item["value"], ensure_ascii=False)}
    for old in original["branches"]:
        if old["line"] != item["line"] or not old.get("cases"):
            continue
        for branch in owner["branches"]:
            if (branch.get("kind"), branch.get("condition")) != (old.get("kind"), old.get("condition")):
                continue
            for label in branch.get("cases", []):
                if str(label) not in labels or label in old["cases"]:
                    continue
                node = next((n for n in owner.get("cfg", {}).get("nodes", [])
                             if n["kind"] == "case" and n["text"] == f"case {label}"), branch)
                return _location(owner, line=node["line"], side="after", value=item["value"])


def _layer_gap(original, owner, target, new, pairs):
    """A forbidden dependency can disappear from policy coverage without being removed."""
    if not new.unclassified:
        return None
    if owner["file"] in new.unclassified:
        return _location(owner, side="after", missing="source")
    previous = {pairs.get(c["target"], c["target"]) for c in original["calls"] if c.get("target")}
    for call in owner["calls"]:
        callee = new.functions.get(call.get("target"))
        if not callee or callee["file"] not in new.unclassified:
            continue
        # An unrelated unclassified dependency on this same caller must not
        # discredit a real repair elsewhere. Match the original target first.
        if callee["id"] == target:
            missing = "target"
        elif any(c.get("target") == target for c in callee["calls"]):
            missing = "bridge"
        elif target not in new.functions and callee["id"] not in previous:
            missing = "replacement"
        else:
            continue
        return _location(callee, side="after", callFile=owner["file"], callLine=call["line"], missing=missing)


def _findings(before, after, old, new, pairs, changed, scope):
    def group(doc, index):
        groups = {}
        counts = Counter()
        for item in doc.get("findings", []):
            fid = item.get("function")
            owner = index.functions.get(fid, {})
            path = owner.get("file", item.get("file"))
            if scope is not None and path not in scope and not any(
                    r["file"] in scope for r in item.get("related", [])):
                continue
            target = _provider(item, owner)
            source = pairs.get(fid, fid) if index is old else fid
            target = pairs.get(target, target) if index is old else target
            key = source, target, item["kind"], json.dumps(item.get("value"), sort_keys=True)
            counts[key] += 1
            groups[key, counts[key]] = dict(item, side=index.side, file=path, symbol=owner.get("symbol"))
        return groups
    a, b = group(before, old), group(after, new)
    result = dict(introduced=[], resolved=[], persisting=[], uncertain=[])
    for key, item in b.items():
        owner, target, _, _ = key[0]
        if owner in new.ambiguous or target in new.ambiguous:
            result["uncertain"].append(dict(item, reason="Java 重载签名无法唯一配对，不能确认问题是否新增"))
        elif key not in a and (old.unavailable(item["file"]) or any(
                old.unavailable(r["file"]) for r in item.get("related", []))):
            result["uncertain"].append(dict(item, reason="旧版文件解析受限，无法确认问题是否新增"))
        elif key not in a:
            result["introduced"].append(item)
        elif item.get("confidence") != a[key].get("confidence"):
            state = "introduced" if item.get("confidence") == "proven" else "uncertain"
            result[state].append(dict(item, previousConfidence=a[key].get("confidence"), reason="证据等级变化"))
        elif owner in changed or target in changed:
            result["persisting"].append(dict(item, previousLine=a[key]["line"]))
    for key, item in a.items():
        if key in b:
            continue
        fid, target, kind, _ = key[0]
        owner = new.functions.get(pairs.get(item.get("function")))
        files = {item["file"], *(r["file"] for r in item.get("related", []))}
        if not owner or fid in new.duplicates or item.get("function") in old.duplicates:
            reason = "未匹配原定义，不能确认遗漏已修复"
        elif _provider(item, old.functions[item["function"]]) in old.ambiguous:
            reason = "Java 重载签名无法唯一配对，不能确认遗漏已修复"
        elif item.get("confidence") != "proven":
            reason = "原提示是候选，消失不足以证明修复"
        elif kind == "layer-violation" and (
                gap := _layer_gap(old.functions[item["function"]], owner, target, new, pairs)):
            item["coverageGap"] = gap
            reason = f"新版关联文件 {gap['file']} 未归层，无法确认原越层调用已修复。"
        elif (files & old.diagnostics or (files | {owner["file"]}) & new.diagnostics
              or before.get("engine") != after.get("engine")):
            reason = "相关文件解析受限或分析器有变化"
        elif kind == "unhandled-outcome" and item.get("related") and (
                target not in new.functions or not any(c.get("target") == target for c in owner["calls"])):
            reason = "新版无法确认关联调用，需复核"
        else:
            row = dict(item, reason="同一函数的新版静态分析未再报告该问题，仍需验证")
            if kind == "unhandled-outcome" and "value" in item:
                if case := _new_case(item, old.functions[item["function"]], owner):
                    row.update(handling=case, reason=f"新版在 {case['file']} 第 {case['line']} 行列出该分支，仍需验证")
            result["resolved"].append(row)
            continue
        result["uncertain"].append(dict(item, reason=reason))
    return result


def _anchor(index, fn):
    if fn:
        edits = index.hits.get(fn["id"], [])
        anchor = _location(fn, end=fn["end"], params=fn["params"], lines=edits)
        if fn.get("javaSignature"):
            anchor["javaSignature"] = fn["javaSignature"]
        if _test(fn) and (params := _parameters(fn, edits)):
            anchor["parameters"] = params
        return anchor


def build_pr_context(before, after, repo=None, *, diff=None, paths=None, limit=5):
    """Review direct patch hits, one-hop leads and static findings. Never run target tests."""
    base, head = before["pin"], after["pin"]
    graphql_schema = after.get("scope", {}).get("graphqlSchema")
    _pins(base, head)
    if type(limit) is not int or limit < 1:
        raise ValueError("每组关联项的上限必须为正整数")
    if diff is None:
        if repo is None:
            raise ValueError("需提供 Git 仓库或带版本号的结构化补丁")
        diff = git_diff(repo, base, head, paths, graphql_schema=graphql_schema)
    elif repo is not None or paths is not None or (diff.get("base"), diff.get("head")) != (base, head):
        raise ValueError("结构化补丁需单独传入且与两份分析版本一致")
    old, new = _Index(before, "before"), _Index(after, "after")
    missed, totals = _assign(diff["files"], old, new)
    pairs, moved = _pair(old, new, diff)
    inverse = {v: k for k, v in pairs.items()}
    changed = {pairs.get(key, key) for key in old.hits.keys() | moved} | new.hits.keys()
    scope = None if diff.get("paths") is None else {f for r in diff["files"] for f in (r["oldFile"], r["file"])}
    findings = _findings(before, after, old, new, pairs, changed, scope)
    risks = {}
    for issue in findings["introduced"]:
        if issue["kind"] == "unhandled-outcome":
            target = _provider(issue, new.functions.get(issue["function"], {}))
            risks.setdefault((issue["function"], target, issue.get("callLine", issue["line"])), issue)
    direct, candidates = [], {}
    diagnostics = old.diagnostics | new.diagnostics
    for key in sorted(changed):
        left = old.functions.get(inverse.get(key))
        right = new.functions.get(key)
        fn = right or left
        status = "deleted" if not right else "added" if not left else "modified"
        if left and left["id"] in moved:
            status = "moved"
        row = _location(fn, status=status, test=_test(fn), before=_anchor(old, left), after=_anchor(new, right),
                        branches=_delta(left, right, "branches"), returns=_delta(left, right, "returns"),
                        calls=_delta(left, right, "calls", pairs), gaps=[])
        row["id"] = key
        ambiguous = key in new.ambiguous or (left and left["id"] in old.ambiguous)
        if ambiguous or (not right and new.unavailable(fn["file"])) or (not left and old.unavailable(fn["file"])):
            row.update(status="modified", mapping="uncertain")
            for field in ("branches", "returns", "calls"):
                row[field] = dict(removed=[], added=[], reordered=False)
            row["gaps"].append("Java 重载签名缺失或无法唯一配对，请核对两版声明。"
                               if ambiguous else "一侧文件没有可比的解析结果，不能确认定义或分支增删。")
        elif fn["file"] in diagnostics:
            row["gaps"].append("关联文件有解析诊断，定义与分支的对应关系需复核。")
        if key in new.duplicates or (left and left["id"] in old.duplicates):
            row["gaps"].append("文件中有多处同名定义，请核实重载或重复定义的对应关系。")
        related = _evidence(row, ((new, right), (old, left)), changed, pairs, limit, risks)
        _responses(row, left, right)
        if status == "modified" and left and right:
            assignments = _delta(_assignments(left, row["before"]), _assignments(right, row["after"]), "assignments")
            if any(assignments.values()):
                for field in ("removed", "added"):
                    missing = len(assignments[field]) - limit
                    if missing > 0:
                        row["gaps"].append(f"另有 {missing} 处{'旧版' if field == 'removed' else '新版'}赋值，请核对修改行。")
                        assignments[field] = assignments[field][:limit]
                row["assignments"] = assignments
        for identifier, candidate in related:
            if identifier not in candidates or "findingLine" in candidate:
                candidates[identifier] = candidate
        direct.append(row)
    direct.sort(key=lambda r: (r["test"], r["status"] == "moved", r["file"], r["line"], r["id"]))
    gaps = ["仅比较静态证据。未运行目标代码或测试，断言位置不代表路径覆盖或测试通过。"]
    if missed:
        gaps.append(f"另有 {len(missed)} 处变更未映射到唯一函数，请检查文件或行范围。")
    if diagnostics:
        gaps.append("分析结果包含解析诊断，部分判断可能缺失。")
    incomplete = sum("coverageGap" in issue for issue in findings["uncertain"])
    if incomplete:
        gaps.append(f"{incomplete} 处原越层调用涉及新版未归层文件，请复核分层规则和实际调用路径。")
    limited = diff.get("paths") is not None
    whole = diff.get("totals") or {}
    if not limited:
        rows = (([f["oldFile"], f["file"]], None if f.get("binary") else
                 sum(h["count"] for h in f["hunks"]), sum(h["oldCount"] for h in f["hunks"]))
                for f in diff["files"])
        whole = _totals(rows, graphql_schema)
    else:
        count = f"共 {whole['totalFiles']} 个变更文件，本次选中 {len(diff['files'])} 个。" if whole else ""
        gaps.append(count + "补丁已按路径限定，范围外的改动未纳入直接影响。")
    evidence = {(a["side"], a["file"], a["line"]) for r in direct for a in r["assertions"]}
    summary = dict(files=len(diff["files"]), addedLines=totals["after"], deletedLines=totals["before"],
                   scopeLimited=limited, **whole,
                   direct=len(direct), candidates=len(candidates), assertions=len(evidence), unmapped=len(missed),
                   **{k: len(v) for k, v in findings.items()})
    return dict(schema="invaria-pr/1", base=base, head=head, summary=summary, files=diff["files"],
                direct=direct, candidates=sorted(candidates.values(), key=lambda c: "findingLine" not in c),
                findings=findings, unmapped=missed, gaps=gaps)
