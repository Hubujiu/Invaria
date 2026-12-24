"""No product imports. Read pinned Git objects as data, never run an evaluated project."""
import hashlib
import io
import json
import os
import subprocess
from pathlib import Path

if not __debug__:
    raise RuntimeError("Run the evaluator with Python assertions enabled")

HERE = Path(__file__).resolve().parent
DATA = HERE / 'frozen'
ROOTS = json.loads((DATA / 'roots.json').read_bytes())
HISTORY = 'lowdb mitt express flask tinydb cachetools ramda tsyringe chi commons-csv Invaria saleor'.split()
EVERSIONS = ['measured', 'missing', 'unrun', 'failed', 'inconclusive', 'not_applicable']


def sha(b):
    return hashlib.sha256(b).hexdigest()


def encoded(x):
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'), sort_keys=True).encode()


def git(root, *args, payload=None):
    return subprocess.check_output(['git', '--no-replace-objects', '-C', root, *args], input=payload)


def locate(row, long=False):
    name = row['repo'].split('/')[-1]
    if name == 'Invaria':
        return HERE.parents[1]
    if name == 'saleor':
        return Path(os.environ['SALEOR'])
    return Path(os.environ['HISTORIES' if long else 'SAMPLES']) / name


def listing(root, rev):
    raw = git(root, 'ls-tree', '-rlz', rev)
    files = {}
    for row in raw.split(b'\0')[:-1]:
        h, name = row.split(b'\t', 1)
        mode, typ, oid, size = h.decode().split()
        path = name.decode('utf-8', 'strict')
        assert path not in files and not path.startswith('/') and '..' not in path.split('/')
        files[path] = (mode, oid, int(size) if typ == 'blob' else 0)
    assert files and raw.endswith(b'\0')
    return files


def contents(root, files):
    if not files:
        return
    ids = [oid for mode, oid, _ in files.values()]
    stream = io.BytesIO(git(root, 'cat-file', '--batch', payload=('\n'.join(ids) + '\n').encode()))
    for path, (mode, oid, n) in files.items():
        assert stream.readline().split() == [oid.encode(), b'blob', str(n).encode()]
        data = stream.read(n)
        assert len(data) == n and stream.read(1) == b'\n'
        yield path, data
    assert not stream.read()


def deltas(before, after):
    return {p: [before.get(p), after.get(p)] for p in sorted(before.keys() | after.keys())
            if before.get(p) != after.get(p)}


def language(path):
    return {**dict.fromkeys(['.ts', '.tsx', '.mts', '.cts'], 'ts'),
            **dict.fromkeys(['.js', '.jsx', '.mjs', '.cjs'], 'js'), '.py': 'py'}.get(Path(path).suffix)


def subset(root, rev):
    items = {p: x for p, x in listing(root, rev).items()
             if p.startswith('saleor/') and p.endswith('.py')
             and not set(p.split('/')) & {'test', 'tests', 'migrations'}}
    assert len(items) == 1145 and sum(t[2] for t in items.values()) == 7281277
    return items
