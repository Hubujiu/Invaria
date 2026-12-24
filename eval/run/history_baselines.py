"""Supplementary R4 baseline scope observations at the 252 frozen commits.

The main analyzer takes a physical workspace. Recreate it on each step while
preserving its own state at the same path. The read-only tools and P1 index
use local Git blobs directly. We never execute code from the data corpus.
"""

from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
from tempfile import TemporaryDirectory
from baselines import read, trial
from common import DATA, ROOTS, dump, encoded, listing, locate, materialize, sha

versions = {'B': Path(os.environ['CORE']) / 'src/cli.mjs', 'C': Path(os.environ['WT']) / 'src/cli.mjs'}
idx = Path(os.environ['WT']) / 'src/index/cli.mjs'
frozen = json.loads((DATA / 'manifest.json').read_bytes())['R4']


def historical(tmp, root, rev, files):
    target = tmp / 'work'
    state = tmp / 'state'
    assert not any(p.split('/')[0] in ('.git', '.invaria') for p in files)
    if target.exists():
        saved = target / '.invaria'
        if saved.exists():
            assert saved.is_dir() and not saved.is_symlink()
            saved.rename(state)
        shutil.rmtree(target)
    materialize(root, rev, target, files, worktree=True)
    if state.exists():
        state.rename(target / '.invaria')
    return read(target, None, 'MAIN', files)


def evidence(exe, root, rev):
    result, data = trial(exe, ['files', '--root', root, '--ref', rev])
    if not result['exit']:
        result.update(files=data['total'], snapshot=data['snapshot'])
    return result


def index(tmp, root, rev, files, expanded):
    state = tmp / ('everything' if expanded else 'default')
    result, data = trial(
        idx, ['sync', '--root', root, '--ref', rev, '--cache', state, *(['--src', '.'] if expanded else [])]
    )
    if not result['exit']:
        with closing(sqlite3.connect((state / 'index.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
            names = {r[0] for r in db.execute('SELECT file FROM files')}
        assert len(names) == data['files'] and names <= files.keys()
        result.update({k: data[k] for k in ['snapshot', 'g', 'files', 'parsed', 'symbols']})
        result['omitted'] = len(files) - len(names)
        result['revisionMatch'] = data['revision'] == rev
        assert result['revisionMatch']
    return result


def collect(path, limit=None):
    for repo, history in frozen.items():
        base = locate(next(r for r in ROOTS if r['repo'] == repo), True)
        out = path / (repo.split('/')[-1] + '.json')
        if out.exists():
            continue
        rows = []
        with TemporaryDirectory() as folder:
            tmp = Path(folder)
            for rev, n, h, *_ in history[:limit]:
                files = listing(base, rev)
                assert len(files) == n and sha(encoded(files)) == h
                arms = {arm: evidence(exe, base, rev) for arm, exe in versions.items()}
                arms['C_index_default'] = index(tmp, base, rev, files, False)
                arms['C_index_all'] = index(tmp, base, rev, files, True)
                arms['A'] = historical(tmp, base, rev, files)
                rows.append(dict(repo=repo, rev=rev, tree=h, files=n, observed=arms))
                print(repo, len(rows), *[r.get('files', r.get('error')) for r in arms.values()], flush=True)
        dump(out, rows)
        if limit:
            break


if __name__ == '__main__':
    collect(Path(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else None)
