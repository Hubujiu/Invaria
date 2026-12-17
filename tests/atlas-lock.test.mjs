import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));

test('a grammar used on either PR side binds the syntax layer and its lock, including facts-only output', {
  skip:!python&&'需要 Python 3.12'
},()=>{
  execFileSync(python,['-I','-B','-X','utf8','-c',String.raw`
import json, shutil, sys, tempfile
from pathlib import Path
with tempfile.TemporaryDirectory() as d:
    staging=Path(d)
    skill=staging/'invaria-flow'
    shutil.copytree(Path(sys.argv[1])/'skills/invaria-flow',skill,ignore=shutil.ignore_patterns('__pycache__'))
    sys.path.insert(0,str(skill/'scripts'))
    import analyze
    snapshot={'snapshot':'test','sources':{}}
    engine={'name':'java-declarations','versions':{'tree-sitter':'0.25.2','tree-sitter-java':'0.23.5'}}
    def build(doc):
        return analyze.bundle(doc, {}, {}, True)
    lock=skill/'requirements-universal.txt'
    module=skill/'scripts/syntax_tree.py'
    assert lock.name not in json.loads(build(snapshot)['manifest.json'])['tools']
    for side in ('engines','beforeEngines'):
        doc={**snapshot, side:[engine]}
        folder=staging/side
        data=build(doc)
        analyze.publish(folder, data)
        analyze.check_output(folder, build(doc))
        for path in (lock,module):
            old=path.read_bytes()
            path.write_bytes(old+b'\n# changed\n')
            try:
                analyze.check_output(folder, build(doc))
            except ValueError as error:
                assert path.name in str(error), error
            else:
                raise AssertionError('unchanged manifest for '+path.name)
            path.write_bytes(old)
`,root],{cwd:tmpdir(),encoding:'utf8',timeout:15000});
});

test('offline gallery lock detects byte changes, new sources and linked inputs without invoking the build', {
  skip:!python&&'需要 Python 3.12'
},()=>{
  const result=execFileSync(python,['-I','-B','-X','utf8','-c',String.raw`
import json, os, runpy, shutil, subprocess, sys, tempfile
from pathlib import Path

root=Path(sys.argv[1]).resolve()
script="scripts/atlas-lock.py"
checker=runpy.run_path(str(root/script))
release=runpy.run_path(str(root/"scripts/package-atlas.py"))
skill=release["SKILL"]
allowed=set(release["PROJECT_FILES"]) | {skill+"/"+name for name in release["SKILL_FILES"]}
names=set(checker["inventory"](root))
assert names <= allowed, sorted(names-allowed)
assert not names.intersection({"atlas.html",checker["LOCK"],"examples/saleor-20058.labels.json",
    "examples/rough-model/tests/observe.py","examples/pocket-library/index.html", "model/atlas-benchmark.json"})
assert {"scripts/build-atlas.py",skill+"/scripts/analyze.py",skill+"/scripts/pr_reading.py",
    skill+"/scripts/pr_focus.py",skill+"/scripts/project_receipts.py",skill+"/scripts/atlas_segments.py",
    skill+"/templates/atlas-segments.js",
    skill+"/templates/atlas.html", "vendor/rough-service.bundle", "examples/rough-model/broken.json",
    "examples/pocket-library/borrow.flow.json","examples/pocket-library/receipts.json"} <= names

with tempfile.TemporaryDirectory() as folder:
    target=Path(folder)/"独立目录 with spaces"
    lock=target/checker["LOCK"]
    lock.parent.mkdir(parents=True)
    for name in names | {script,"atlas.html"}:
        dest=target/name
        dest.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(root/name,dest)

    html=target/"atlas.html"
    full=html.read_bytes()

    # No Git, Node, Go, site packages or executable from the fixture on PATH.
    def run(*args,ok=True):
        proc=subprocess.run([sys.executable,"-I","-B","-S","-X","utf8",str(target/script),*args],
            env={**os.environ,"PATH":""},cwd=folder,encoding="utf8",capture_output=True,timeout=20)
        assert (proc.returncode==0)==ok, (args,proc.stdout,proc.stderr)
        return proc.stdout if ok else proc.stderr

    run(ok=False)
    assert not lock.exists()
    run("--write")
    saved=lock.read_bytes()
    assert set(json.loads(saved)["inputs"])==names
    assert "No rebuild" in run()
    run("--write")
    assert lock.read_bytes()==saved
    run("--verify",ok=False)
    for name in ("atlas.html","scripts/build-atlas.py",skill+"/scripts/facts_web.mjs",
                 skill+"/scripts/source_snapshot.py",skill+"/templates/atlas.html","vendor/rough-service.bundle",
                 skill+"/scripts/atlas_segments.py",skill+"/templates/atlas-segments.js",
                 "examples/ticket-office/policy.json","examples/rough-service/atlas.labels.json",
                 "examples/rough-python/counter.py","examples/rough-model/broken.json",
                 "examples/pocket-library/receipts.json","examples/pocket-library/borrow.flow.json"):
        item=target/name
        original=item.read_bytes()
        # A one-byte same-length edit also catches checks based solely on file size.
        item.write_bytes(bytes([original[0]^1])+original[1:])
        assert name in run(ok=False), name
        assert lock.read_bytes()==saved
        item.write_bytes(original)
    for extra in ("examples/rough-service/intake/new.py","examples/rough-go/desk/new.go",
                  "examples/rough-web/src/new.ts","examples/rough-router/new.policy.json",
                  "examples/rough-python/other.labels.json",skill+"/scripts/facts_new.py",
                  skill+"/templates/new.html",skill+"/templates/new.js"):
        item=target/extra
        item.write_text("new",encoding="utf8")
        assert extra in run(ok=False)
        item.unlink()
    for extra in ("examples/rough-python/node_modules/x/index.js","examples/rough-model/tests/ignore.py",
                  "examples/rough-go/README.md","examples/saleor-20058.labels.json","output/sensitive.py"):
        item=target/extra
        item.parent.mkdir(parents=True,exist_ok=True)
        item.write_text("outside",encoding="utf8")
    run()
    html.write_bytes(b'<script id="payload" type="application/json">{"schema":"invaria-gallery/1","projects":[]}</script>')
    assert "full atlas" in run("--write",ok=False)
    html.write_bytes(full)
    service=target/"examples/rough-service/intake/api.py"
    raw=service.read_bytes()
    service.write_bytes(raw+b"\n")
    assert "rough-service" in run("--write",ok=False)
    assert lock.read_bytes()==saved
    service.unlink()
    assert "api.py" in run(ok=False)
    try:
        shadow=target/"shadow"
        shadow.write_bytes(raw)
        service.symlink_to(shadow)
    except OSError:
        pass
    else:
        assert "linked" in run(ok=False).lower()
        service.unlink()
    service.write_bytes(raw)
    lock.write_bytes(saved+b" ")
    assert checker["LOCK"] in run(ok=False)
    lock.write_bytes(saved)
    run()
    print("VERIFIED")
`,root],{cwd:tmpdir(),encoding:'utf8',timeout:90000});
  assert.match(result,/VERIFIED/);
});
