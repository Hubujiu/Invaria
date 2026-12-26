"""Open snapshots from both pilots with the independently installed candidate, on copies only."""

from contextlib import closing
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory

from panel import ARMS, PUBLIC, cli, dump, paths, read
from walk import at, digest, inspect


def cross(arm, exe, tmp):
    folder, out = paths(arm)
    base = read(folder / 'state.json')
    src = cli(base)
    original = digest(src)
    target = cli(dict(base, db=str(tmp), cli=str(exe)))
    with closing(src.open()) as db, closing(sqlite3.connect(tmp / 'index.sqlite')) as shadow:
        db.backup(shadow)
    current = read(out / 'read.json')['observed']
    result = at(target, base['view'], 'candidate')
    entries = result['knowledge']['items']
    assert len(entries) == len(current.get('knowledge', {}).get('items', []))
    # Preserve the original foreign-key and query outputs. Never add unreviewed notes to old signatures.
    if 'knowledge' not in current:
        assert not entries
        del result['knowledge']
    assert result == current
    after = target.run('sync')
    assert after['view'] == base['view'] and after['parsed'] == 0 and after['stale'] == 0
    assert digest(target) == original == digest(src)
    state = inspect(current)
    return dict(
        project=ARMS[arm][0],
        program=ARMS[arm][1],
        active=state['live'],
        truth=state['truth'],
        knowledge=len(entries),
        view=after['view'],
        reparsed=after['parsed'],
        tables=original,
        queries=state['projection'],
        cost=target.trace,
    )


if __name__ == '__main__':
    output = {}
    for name in ARMS:
        with TemporaryDirectory() as tmp:
            r = output[name] = cross(name, Path(sys.argv[1]).resolve(), Path(tmp))
            print(name, len(r['active']), r['knowledge'], r['truth'], r['reparsed'], flush=True)
    dump(PUBLIC / 'compatibility.json', output)
