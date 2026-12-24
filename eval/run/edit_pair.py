"""Diagnostic comparison of M1 inventory implementations on the same real Python edit."""

from common import Client, ROOTS, locate, materialize, dump, sha, tree_digest
from corpus import subset, encoded
from contextlib import closing
from pathlib import Path
import sys
from tempfile import TemporaryDirectory


def check(clients):
    keys = []
    for client in clients.values():
        with closing(client.open()) as db:
            keys.append(sha(encoded(tree_digest(db))))
    assert len(set(keys)) == 1
    return keys[0]


def replay(output, after, n=40):
    saleor = ROOTS[43]
    src = locate(saleor)
    rev = saleor['rev']
    with TemporaryDirectory() as folder:
        tmp = Path(folder)
        target = tmp / 'work'
        materialize(src, rev, target, subset(src, rev))
        path = target / 'saleor/app/tasks.py'
        original = path.read_bytes()
        changed = original.replace(
            b'payloads.using(settings.DATABASE_CONNECTION_REPLICA_NAME)',
            b'payloads.using(settings.TEST_REPLICA)',
        )
        assert changed != original
        agents = {'before': Client(target, tmp / 'before'), 'after': Client(target, tmp / 'after', exe=after)}
        for client in agents.values():
            assert client.run('sync')['parsed'] == 1145
        first = check(agents)
        rows = []
        for i in range(n):
            path.write_bytes(original if i % 2 else changed)
            steps = {}
            for name in list(agents) if i % 2 else list(agents)[::-1]:
                client = agents[name]
                steps[name] = client.run('sync')
                assert steps[name]['parsed'] == 1
            assert steps['before'] == steps['after']
            rows.append({k: client.trace[-1]['ms'] for k, client in agents.items()})
            if not i % 10:
                print(i, rows[-1], flush=True)
        last = check(agents)
        times = {name: sorted(x[name] for x in rows) for name in agents}
        print({k: [v[n // 2 - 1], v[(95 * n + 99) // 100 - 1]] for k, v in times.items()})
        dump(output, dict(before=first, after=last, samplesMs=rows))


if __name__ == '__main__':
    replay(*map(Path, sys.argv[1:]))
