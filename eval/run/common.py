"""Offline collection. External source repositories are data only."""

import json
import os
import sqlite3
import subprocess as sp
import sys
import time
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT / 'eval/m1'))
from corpus import DATA, ROOTS, contents, encoded, git, listing, locate, sha
from score import SPEC

__all__ = [
    "DATA",
    "ROOTS",
    "locate",
    "SPEC",
    "Client",
    "call",
    "CLI",
    "PROJECT",
    "dump",
    "encoded",
    "git",
    "listing",
    "sha",
    "tree_digest",
    "state_bytes",
    "materialize",
    "METER",
]
CLI = Path(os.getenv('CANDIDATE', PROJECT / 'src/cli.mjs')).resolve()
METER = 'data:text/javascript,process.on("exit",()=>console.error("RSS",process.resourceUsage().maxRSS))'


def dump(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + '\n')


def call(exe, args, stdin=None, ci=False, timeout=240):
    env = dict(os.environ)
    if ci:
        env['CI'] = 'true'
    else:
        env.pop('CI', None)
    start = time.monotonic_ns()
    cmd = ['node', '--import', METER, exe, *map(str, args)]
    p = sp.run(cmd, input=stdin, capture_output=True, timeout=timeout, env=env)
    ms = round((time.monotonic_ns() - start) / 1e6, 3)
    logs = p.stderr.decode().splitlines()
    peaks = [int(s.split()[1]) for s in logs if s.startswith('RSS ')]
    body = p.stdout.decode() or '\n'.join(s for s in logs if not s.startswith('RSS '))
    if body.startswith('# Invaria'):
        data = body
    else:
        try:
            data = json.loads(body)
        except ValueError:
            raise RuntimeError((p.returncode, str(exe), body[:450]))
    return p.returncode, data, {'ms': ms, 'rssKiB': max(peaks, default=None), 'stdoutBytes': len(p.stdout)}


class Client:
    def __init__(self, root, state, ref=None, exe=CLI):
        self.root, self.state, self.ref, self.exe = root, state, ref, exe
        self.trace = []

    def run(self, *args, code=0, stdin=None, ci=False):
        cmd = [*args, '--root', self.root, '--state', self.state]
        if self.ref:
            cmd.extend(['--ref', self.ref])
        rc, body, stats = call(self.exe, cmd, stdin, ci)
        self.trace.append({'cmd': str(args[0]), 'exit': rc, **stats})
        if code is not None:
            assert code == rc, (args[:2], code, rc, str(body)[:600])
        return body

    def open(self):
        return sqlite3.connect((self.state / 'index.sqlite').resolve().as_uri() + '?mode=ro', uri=True)


def materialize(root, rev, dest, selection=None, worktree=False):
    files = selection or listing(root, rev)
    dest.mkdir(exist_ok=True, parents=True)
    if worktree:
        git(dest, 'init', '--quiet')
        objects = git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
        (dest / '.git/objects/info/alternates').write_bytes(objects)
        git(dest, 'read-tree', rev)
    for p, body in contents(root, {p: f for p, f in files.items() if f[0] != '160000'}):
        f = dest / p
        f.parent.mkdir(exist_ok=True, parents=True)
        assert not f.is_symlink() and f.resolve().is_relative_to(dest.resolve())
        if files[p][0] == '120000':
            f.symlink_to(body.decode())
        else:
            f.write_bytes(body)
            f.chmod(0o700 if files[p][0] == '100755' else 0o600)
    return files


def tree_digest(db):
    # Includes every persisted file and change key, not SQLite page order or local cache paths.
    import hashlib

    totals = {}
    for table, order in [
        ('files', 'file'),
        ('symbols', 'file,pos'),
        ('links', 'file,pos'),
        ('changes', 'key'),
        ('events', 'k'),
        ('claims', 'id'),
        ('dependencies', 'key,id'),
    ]:
        h = hashlib.sha256()
        for row in db.execute(f'SELECT * FROM {table} ORDER BY {order}'):
            h.update(encoded(row) + b'\n')
        totals[table] = h.hexdigest()
    totals['head'] = sha(encoded(db.execute('SELECT g,format,profile,meta FROM head').fetchone()))
    return totals


def state_bytes(state):
    return sum(p.stat().st_size for p in state.rglob('*') if p.is_file())
