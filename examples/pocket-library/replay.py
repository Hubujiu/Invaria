"""Replay the pocket-library sample in isolated SQLite databases. Python 3.12.

Only run the five known files from the bundled example commit. This fixture is
specific to this example. The general-purpose diagram tools never run a project.
"""
from contextlib import closing
from pathlib import Path
import argparse
import json
import sqlite3
import subprocess
import sys
import tempfile

PIN = "09f17b1c797bf67c61ca1bfde7a254a1d40fa4cf"
FILES = ("desk.py", "loans.py", "shelf.py", "waitlist.py", "schema.sql")
HERE = Path(__file__).resolve().parent
# The entry, reader, title and initial successful requests are explicit. Every
# actual reply and both database snapshots are captured from the live connection.
BOOK = "星图"
A, B, C = "小林", "小周", "小陈"
BORROWED = ("BORROWED", 1, False)
WAITING = ("WAITING", 2, False)
TRANSFER = ("TRANSFERRED", 2, False)
RETURN = ("RETURNED", 1, False)
FAIL = ("NOT_SAVED", None, False)
CASES = [
    # feature, scenario, reader, previous borrowers, expected value or exception
    ("borrow", "ok", A, [], BORROWED),
    ("borrow", "full", B, [A], WAITING),
    ("borrow", "missing", A, [], ("UNKNOWN_BOOK", None, False)),
    ("borrow", "repeat", A, [A], ("BORROWED", 1, True)),
    ("borrow", "repeatWait", B, [A, B], ("WAITING", 2, True)),
    ("borrow", "rollback", A, [], FAIL),
    ("borrow", "queueError", B, [A], FAIL),
    ("borrow", "busy", A, [], sqlite3.OperationalError),
    ("giveBack", "shelf", A, [A], RETURN),
    ("giveBack", "next", A, [A, B, C], TRANSFER),
    ("giveBack", "absent", B, [A, B], ("NO_LOAN", None, False)),
    ("giveBack", "rollback", A, [A, B], sqlite3.IntegrityError),
    ("mine", "read", B, [A, B], [(2, BOOK, "WAITING")]),
    ("mine", "empty", B, [A], []),
    ("handoff", "next", A, [A, B, C], TRANSFER),
    ("handoff", "none", A, [A], RETURN),
    ("handoff", "rollback", A, [A, B], sqlite3.IntegrityError),
]


def state(db):
    free = db.execute("SELECT free FROM books WHERE title=?", (BOOK,)).fetchone()[0]
    tickets = db.execute("SELECT number, reader, state FROM tickets ORDER BY number").fetchall()
    return free, tickets


def verify(feature, key, before, after):
    """Check effects independently of which branch the diagram claims was taken."""
    unchanged = {"missing", "repeat", "repeatWait", "absent", "rollback", "queueError", "busy", "read", "empty"}
    if key in unchanged:
        expected = before
    elif key == "ok":
        expected = (0, [(1, A, "BORROWED")])
    elif key == "full":
        expected = (0, [(1, A, "BORROWED"), (2, B, "WAITING")])
    elif key in ("shelf", "none"):
        expected = (1, [(1, A, "RETURNED")])
    elif key == "next":
        expected = (0, [(1, A, "RETURNED"), (2, B, "BORROWED"), (3, C, "WAITING")])
    else:
        raise ValueError((feature, key))
    if after != expected:
        raise AssertionError((feature, key, after, expected))


def locations(feature, key, events):
    """Require an executed line per business step, in order, including shared exits."""
    graph = json.loads((HERE / (feature + ".flow.json")).read_text("utf8"))
    scenario = next(x for x in graph["scenarios"] if x["id"] == key)
    by_id = {n["id"]: n for n in graph["nodes"]}
    modules = {m["id"]: m["files"] for m in PROJECT["modules"]}
    feature_spec = next(f for f in PROJECT["features"] if f["id"] == feature)
    cursor = 0
    path = []
    for step in scenario["walk"]:
        node = by_id[step]
        files = next(modules[r["module"]] for r in feature_spec["roles"] if step in r["nodes"])
        refs = {(ref["file"], ref["line"]) for ref in node["refs"] if ref["file"] in files}
        hits = [(i, e) for i, e in enumerate(events) if i >= cursor and (e[0], e[1]) in refs]
        if not hits:
            raise AssertionError((feature, key, step, events))
        if node.get("terminal"):
            hits = [hit for hit in hits if hit[1][2] in ("exception", "return")] or hits
        index, found = hits[0]
        cursor = index + 1
        path.append(dict(node=step, file=found[0], line=found[1], event=found[2]))
    return path


def capture(desk, root, fixture, case):
    feature, key, reader, prior, expected = case
    path = root / (feature + "-" + key + ".sqlite")
    title = "别的书" if key == "missing" else BOOK
    with closing(sqlite3.connect(path, timeout=0.03)) as db, closing(sqlite3.connect(path)) as other:
        db.execute("PRAGMA foreign_keys=ON")
        db.executescript(fixture)
        with db:
            db.execute("INSERT INTO books VALUES (?,1,1)", (BOOK,))
        for who in prior:
            desk.borrow(db, who, BOOK)
        setup = "馆藏只有一册《星图》。"
        if prior:
            setup += "此前" + "、".join(prior) + ("依次" if len(prior) > 1 else "") + "申请借书。"
        if key == "busy":
            other.execute("BEGIN IMMEDIATE")
            setup += "另一连接保持写事务，本请求最多等 30 毫秒。"
        if key in ("rollback", "queueError"):
            operation = "INSERT" if feature == "borrow" else "UPDATE"
            condition = "" if operation == "INSERT" else "WHEN OLD.state='WAITING'"
            db.executescript(f"""CREATE TRIGGER reject_write BEFORE {operation} ON tickets
                {condition} BEGIN SELECT RAISE(ABORT,'forced failure'); END;""")
            setup += "实验用触发器主动拒绝" + ("新建单据。" if operation == "INSERT" else "激活候补单。")
        before = state(other)
        entry = {"borrow": desk.borrow, "giveBack": desk.give_back,
                 "mine": desk.mine, "handoff": desk.give_back}[feature]
        args = (reader,) if feature == "mine" else (reader, title)
        events = []
        sources = {str(root / name): name for name in FILES}
        def trace(frame, event, arg):
            name = sources.get(frame.f_code.co_filename)
            if name:
                events.append((name, frame.f_lineno, event))
                return trace
        old = sys.gettrace()
        try:
            sys.settrace(trace)
            result = entry(db, *args)
        except sqlite3.Error as exc:
            result = exc
        finally:
            sys.settrace(old)
        matches = type(result) is expected if isinstance(expected, type) else result == expected
        if not matches:
            raise AssertionError((feature, key, result, expected))
        if db.in_transaction:
            raise AssertionError("Leaked transaction")
        after = state(other)
        verify(feature, key, before, after)
        changes = [dict(field="可借册数", before=str(before[0]), after=str(after[0]))]
        def tickets(snapshot):
            return {f"{name} · {number} 号单": status for number, name, status in snapshot[1]}
        first, last = tickets(before), tickets(after)
        for label in dict.fromkeys([*first, *last]):
            changes.append(dict(field=label, before=first.get(label, "无"), after=last.get(label, "无")))
        if not first and not last:
            changes.append(dict(field="借阅和候补单", before="无", after="无"))
        call = "desk." + entry.__name__ + "(db, " + ", ".join(map(repr, args)) + ")"
        return dict(id=feature+"-"+key, feature=feature, scenario=key, setup=setup, request=call,
                    response=repr(result), changes=changes, trace=locations(feature, key, events))


def replay(repo):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        for name in FILES:
            blob = subprocess.check_output(["git", "--no-replace-objects", "cat-file", "blob", PIN+":"+name],
                                           cwd=repo, timeout=15)
            (root/name).write_bytes(blob)
        sys.path.insert(0, str(root))
        try:
            import desk
            fixture = (root / "schema.sql").read_text("utf8")
            runs = [capture(desk, root, fixture, case) for case in CASES]
        finally:
            sys.path.pop(0)
    return dict(schema="invaria-receipts/1", pin=PIN, runs=runs,
                scope="Python 3.12 与本地 SQLite。每种情况从新库开始，通过另一条连接核对提交后的数据。候补转借从还书入口触发。记录的行按执行顺序与图中步骤匹配。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    if sys.version_info[:2] != (3, 12):
        parser.error("Use Python 3.12")
    PROJECT = json.loads((HERE / "project.json").read_text("utf8"))
    result = replay(args.repo)
    with args.out.open("x", encoding="utf8", newline="\n") as file:
        json.dump(result, file, ensure_ascii=False, indent=2)
        file.write("\n")
    print(f'{len(result["runs"])} verified requests at {PIN}')
