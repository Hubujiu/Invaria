"""Replay first-parent sequences. --full recomputes syntax with the same prior ledger."""

from contextlib import closing
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from common import DATA, ROOTS, Client, dump, encoded, listing, locate, sha, state_bytes, tree_digest
from corpus import deltas
from score import score_steps, score_files

man = json.loads((DATA / 'manifest.json').read_bytes())


def step(full, root, state, rev, expected, cli):
    cli.ref = rev
    stats = cli.run('sync', *(['--full'] if full else []))
    cost = cli.trace[-1]
    assert stats['revision'] == rev
    with closing(cli.open()) as db:
        raw = list(db.execute("SELECT file,mode,oid,bytes,issue,source IS NOT NULL FROM files ORDER BY file"))
        inventory = [
            dict(file=p, mode=m, bytes=n, state=issue or 'parsed', storedText=s)
            for p, m, o, n, issue, s in raw
        ]
        assert {r[0]: r[1:4] for r in raw} == expected
        assert score_files(inventory, expected, rev, stats['revision']) == sum(stats['gaps'].values())
        hashes = tree_digest(db)
    # Untrusted repositories have no policies. Compare the same exported projection as well.
    assert cli.run('check', '--view', stats['view'], code=3)['truth'] == 'UNKNOWN'
    for args in [['coverage'], ['queue'], ['claim', 'list'], ['export'], ['export', '--format', 'md']]:
        hashes[' '.join(args)] = sha(encoded(cli.run(*args, '--view', stats['view'])))
    return stats, sha(encoded(hashes)), {**cost, 'disk': state_bytes(state)}


def replay(repo, revisions, folder, expected_steps=None):
    root = locate(next(r for r in ROOTS if r['repo'] == repo), True)
    clients = [Client(root, folder / name) for name in ['inc', 'full']]
    results = []
    before = {}
    scheduled = []
    for i, rev in enumerate(revisions):
        files = listing(root, rev)
        delta = deltas(before, files)
        scheduled.append([rev, len(files), sha(encoded(files)), len(delta), sha(encoded(delta))])
        if expected_steps:
            assert scheduled[-1] == expected_steps[i]
        pair = {}
        for full in [i % 2, 1 - i % 2]:
            c = clients[full]
            pair[full] = step(full, root, c.state, rev, files, c)
        a, inc, ms = pair[0]
        b, rebuild, other = pair[1]
        assert a['view'] == b['view'] and a['parsed'] <= len(delta)
        assert a['invalidated'] == b['invalidated']
        if not delta:
            assert not a['parsed']
        noop = clients[0].run('sync')
        assert not noop['parsed'] and not noop['invalidated'] and noop['view'] == a['view']
        item = dict(
            rev=rev,
            tree=scheduled[-1][2],
            delta=scheduled[-1][4],
            changed=len(delta),
            files=len(files),
            incremental=inc,
            full=rebuild,
            noopParsed=noop['parsed'],
            stats=a,
            cost={'inc': ms, 'full': other, 'noop': clients[0].trace[-1]},
        )
        results.append(item)
        assert inc == rebuild, (repo, i, rev, inc, rebuild)
        before = files
        print(repo, i, rev[:8], len(delta), a['parsed'], ms['ms'], other['ms'], flush=True)
    score_steps(results, scheduled)
    return results


if __name__ == '__main__':
    destination = Path(sys.argv[1])
    sets = {**man['R4'], 'saleor/reversal': [[r] for r in man['R3']['steps']]}
    for repo, schedule in sets.items():
        name = repo.split('/')[-1]
        if len(sys.argv) > 2 and name not in sys.argv[2:]:
            continue
        target = destination / (name + '.json')
        if target.is_file():
            continue
        with TemporaryDirectory() as tmp:
            reversal = name == 'reversal'
            results = replay(
                'saleor/saleor' if reversal else repo,
                [s[0] for s in schedule],
                Path(tmp),
                None if reversal else schedule,
            )
            dump(target, results)
