import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const python = [
  process.env.INVARIA_TEST_PYTHON, 'python3.12', 'python3', 'python',
  join(root, 'output/saleor-runtime/Scripts/python.exe'),
  join(root, 'output/saleor-runtime/bin/python'),
].filter(Boolean).find(p => spawnSync(p, ['-I', '-S', '-B', '-c',
  'import sys;sys.exit(sys.version_info < (3,12))'
], { timeout: 5000, windowsHide: true }).status === 0);

function verify(name, body) {
  test(name, { skip: python ? false : 'Python 3.12+ unavailable' }, () => {
    const code = `
import sys, unittest, tempfile, json
from pathlib import Path
class NoSQLite:
    def find_spec(self, name, *args):
        if name.split('.')[0] in ('sqlite3', '_sqlite3'):
            raise RuntimeError('Unexpected database import: ' + name)
sys.meta_path.insert(0, NoSQLite())
sys.path.insert(0, 'skills/invaria-flow/scripts')
from context import read_atlas, context
from check_graph import read_json, validate, verify_excerpt, check
fails = unittest.TestCase().assertRaisesRegex
`;
    const proc = spawnSync(python, ['-I', '-S', '-B', '-X', 'utf8', '-c', code + body], {
      cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    if (proc.error) throw proc.error;
    assert.equal(proc.status, 0, proc.stderr);
  });
}

verify('offline snapshots round-trip every reference and reject changed exports', `
graphs = list(Path("examples/atlas").glob("*.flow.json"))
assert graphs
for f in graphs:
    graph = read_json(f)
    export = Path("vendor/atlas") / (graph["id"]+".json")
    samples = read_atlas(graph, export)
    for rid, snippet in samples.items():
        res = context(graph, samples, ref=rid, reverse=True)
        assert res["nodes"] and res["entries"][0]["lines"] == snippet
        assert all(n["path"][-1] == rid for n in res["nodes"])
with tempfile.TemporaryDirectory() as folder:
    bad = Path(folder) / "snapshot.json"
    data = read_json(export)
    data["samples"][rid][0] += " changed"
    bad.write_text(json.dumps(data))
    with fails(ValueError, "checksum mismatch"):
        read_atlas(graph, bad)
    graph["title"] += " changed"
    with fails(ValueError, "Snapshot and graph differ"):
        read_atlas(graph, export)
`);

verify('legacy anchors, cycles, ambiguity, line budgets and weighted routes', `
def ref(i, line, targets="", width=1):
    return dict(id=i, symbol="example", file="file.ts", line=line, end=line+width-1,
                match="abc", deps=[dict(to=t, why="compare") for t in targets])
a, b, c = ref("a",1,"bc"), ref("b",2,"e",7), ref("c",9,"d")
d, e = ref("d",10,"e"), ref("e",11,"c",2)
legacy = dict(file="file.ts", line=1, match="abc")
g = dict(schema="invaria-flow/1", pin="0"*40, id="test", title="Test", start="root",
         nodes=[dict(id="root", label="Root", kind="result", terminal=True, refs=[a, legacy])],
         edges=[], context=[b,c,d,e])
refs, report = validate(g)
assert refs[1]["id"] == "ref0_1"
samples = {r["id"]: ["abc"]*(r.get("end",r["line"])-r["line"]+1) for r in refs}
def query(**kw):
    return context(g, samples, **kw)
assert len(query(symbol="example")["candidates"]) == 5
assert len(query(at="file.ts:1")["candidates"]) == 2
assert query(at="file.ts:12")["entries"][0]["id"] == "e"
assert query(node="root")["pending"][-1]["reason"] == "sibling"
assert query(ref="ref0_1")["entries"][0]["lines"] == ["abc"]
assert len(query(depth=8)["entries"]) == 5
assert query(to="e")["route"] == dict(path=list("acde"), lines=5)
assert query(ref="e", reverse=True, to="a")["route"]["path"] == list("edca")
limited = query(to="e", lines=4)
assert limited["limits"]["used"] == 3 and limited["pending"][0]["reason"] == "budget"
assert query(to="e", depth=1)["pending"][0]["reason"] == "depth"
with fails(ValueError, "No declared path"):
    query(ref="e", to="a")
with fails(ValueError, "Unreachable context"):
    validate(dict(g, context=g["context"]+[ref("x",14,"x")]))
with fails(ValueError, "duplicate reference"):
    validate(dict(g, context=g["context"]+[a]))
for invalid, error in [
    (dict(c,file="../file.ts"), "Unsafe source path"),
    (dict(c,file=".git/config"), "Unsafe source path"),
    (dict(c,line=True), "Invalid excerpt"),
    (dict(c,end=27), "Invalid excerpt"),
    (dict(c,deps=[dict(to="missing", why="x")]), "Unresolved dependency"),
    (dict(c,deps=[dict(external="x", type="unknown", why="x")]), "Invalid external"),
    (dict(c,deps=[dict(to="d", line=12, why="x")]), "outside excerpt"),
]:
    with fails(ValueError, error):
        validate(dict(g, context=[b,invalid,d,e]))
with fails(ValueError, "Unmatched dependency"):
    verify_excerpt(dict(e,deps=[dict(line=12, symbol="abc")]), ["abc","other"])
with fails(ValueError, "truncated"):
    verify_excerpt(e, ["abc"])
with fails(ValueError, "Source mismatch"):
    verify_excerpt(e, ["other","abc"])
`);

verify('unindexed Git checks pinned referenced blobs only and rejects unrelated anchor drift', `
import subprocess, shutil
if not shutil.which("git"):
    sys.exit(0)
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    def git(*args):
        return subprocess.check_output(["git","-c","user.name=Test","-c","user.email=test@example.invalid",
            "-c","core.hooksPath=disabled", *args], cwd=root).decode().strip()
    git("init","--quiet")
    file = root / "file.ts"
    file.write_text("header\\nabc\\n")
    unused = root / "unused.ts"
    unused.write_text("unused")
    git("add","file.ts","unused.ts")
    git("commit","--no-gpg-sign","-m","fixture")
    pin = git("rev-parse","HEAD")
    unused.unlink()
    g = dict(schema="invaria-flow/1", pin=pin, id="test", title="Test", start="root", edges=[],
             nodes=[dict(id="root", label="Root", kind="result", terminal=True,
                         refs=[dict(file="file.ts", line=2, match="abc")])])
    assert check(g,root)["source"] == "git"
    with fails(ValueError, "HEAD does not match pin"):
        check(dict(g,pin="0"*40),root)
    file.write_text("edited\\nabc\\n")
    with fails(ValueError, "Git source mismatch"):
        check(g,root)
    bad = root / "invalid.json"
    bad.write_text('{"id":"x","id":"y"}')
    with fails(ValueError, "Duplicate JSON key"):
        read_json(bad)
`);

verify('reading validates annotated rows and keeps ordered complete excerpts within the budget', `
repo = Path("skills/invaria-flow/references/example")
g = read_json(repo / "display.flow.json")
refs, report = validate(g)
samples = {
    r["id"]: (repo/r["file"]).read_text(encoding="utf8").splitlines()[r.get("start",r["line"])-1:r.get("end",r["line"])]
    for r in refs
}
read = context(g, samples, reading=True)
assert read["reading"]["complete"] and read["reading"]["totalLines"] == read["limits"]["used"] == 15
assert [x["id"] for x in read["entries"]] == ["choose", "clean", "binding"]
assert [x["highlights"] for x in read["entries"]] == [[6,7,8,9,11],[4,5,6],[1]]
assert read["entries"][1]["reverseHint"] == "--ref clean --reverse"
assert not read["pending"] and not read["warnings"]
small = context(g,samples,reading=True,lines=10)
assert not small["reading"]["complete"] and small["limits"]["used"] == 8
assert [p["id"] for p in small["pending"]] == ["clean", "binding"] and small["warnings"]
assert all(p["reason"] == "budget" and "lines" not in p for p in small["pending"])
for opts in [dict(reverse=True),dict(depth=0),dict(to="clean"),dict(ref="choose")]:
    with fails(ValueError, "selector|--reading"):
        context(g,samples,reading=True,**opts)
r = g.pop("reading")
assert validate(g)
with fails(ValueError,"no reading list"):
    context(g,samples,reading=True)
bad = [None, [], {}, dict(r,extra=True), dict(r,question="  "), dict(r,answer=None), dict(r,note="")]
for items in [[], None, r["required"]*2, [dict(ref="ghost")], [dict(ref="choose",other=True)],
              [dict(ref="choose")]*33, [{}], [None]]:
    bad.append(dict(r, required=items))
for invalid in ["", "3", "12", "05", "5-4", "6,5", "5-6,6-7", "6, 7", "６", "4-", "4-12", None, 6]:
    bad.append(dict(r, required=[dict(ref="choose", lines=invalid)]))
for reading in bad:
    with fails(ValueError, "reading"):
        validate(dict(g,reading=reading))
`);
