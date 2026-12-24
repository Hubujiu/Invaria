"""R1, same reconstructed working copies. Do not grant a gate to a read-only tool."""

import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from common import ROOTS, call, dump, locate, materialize, state_bytes


def trial(exe, args):
    rc, data, stats = call(exe, args)
    record = {'exit': rc, **stats}
    if rc:
        record['error'] = data.get('error', data).get('code', 'error')
    return record, data


def read(root, state, arm, tree):
    folder = Path(os.environ[arm])
    if arm == 'MAIN':
        stats, d = trial(folder / 'compiler/cli.mjs', ['sync', '--root', root])
        if not stats['exit']:
            with closing(
                sqlite3.connect((root / '.invaria/state.sqlite').as_uri() + '?mode=ro', uri=True)
            ) as db:
                files = {r[0] for r in db.execute('SELECT file_path FROM files')}
            assert files <= tree.keys()
            b = d['builds'][0]
            stats.update(
                files=len(files),
                parsed=b['stats']['parsedFiles'],
                truth=b['truth'],
                verdict=d['verdict'],
                diskBytes=state_bytes(root / '.invaria'),
            )
    elif arm in ['CORE', 'WT']:
        stats, d = trial(folder / 'src/cli.mjs', ['files', '--root', root])
        if not stats['exit']:
            stats.update(files=d['total'], snapshot=d['snapshot'])
    else:
        raise ValueError(arm)
    return stats


def run(r):
    with TemporaryDirectory() as tmp:
        p = Path(tmp)
        target = p / 'work'
        tree = materialize(locate(r), r['rev'], target, worktree=True)
        out = {'repo': r['repo'], 'rev': r['rev'], 'tree': len(tree)}
        for arm in ('CORE', 'WT'):
            out[arm] = read(target, p / arm, arm, tree)
        assert out['CORE'].get('snapshot') == out['WT'].get('snapshot')
        state = p / 'p1'
        stats, d = trial(
            Path(os.environ['WT']) / 'src/index/cli.mjs', ['sync', '--root', target, '--cache', state]
        )
        if not stats['exit']:
            stats.update(files=d['files'], parsed=d['parsed'], diskBytes=state_bytes(state))
        out['P1-index'] = stats
        out['MAIN'] = read(target, p / 'MAIN', 'MAIN', tree)
        return out


if __name__ == '__main__':
    dest = Path(sys.argv[1])
    dest.mkdir(parents=True, exist_ok=True)
    for i, r in enumerate(ROOTS):
        path = dest / (r['rev'] + '.json')
        if path.exists():
            continue
        row = run(r)
        dump(path, row)
        print(i, r['repo'], row['MAIN'].get('files', row['MAIN'].get('error')), flush=True)
