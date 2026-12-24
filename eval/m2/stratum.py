"""One fixed additional measurement for the high P95 seen in the tsyringe active-list stratum."""

from pathlib import Path
from random import Random
import sys
from tempfile import TemporaryDirectory

from perf import CLI, OUT, commands, compare, dump, load, query, replay, sha


def order():
    random = Random(1795)
    return [value for _ in range(20) for value in random.sample([0, 1] * 5, 10)]


def measure(folder, candidate):
    with TemporaryDirectory() as scratch:
        flags, _ = replay('tsyringe', Path(scratch) / 'trial', CLI)
        args = commands('tsyringe')['active']
        versions = [('baseline', CLI), ('candidate', candidate)]
        results = []
        for i, first in enumerate([0, *order()]):
            pair = dict(first=first, index=i)
            for arm, exe in versions[:: 1 if first == 0 else -1]:
                pair[arm] = query(exe, flags, args)
            assert pair['baseline']['sha'] == pair['candidate']['sha']
            if i:
                results.append(pair)
                if i % 10 == 0:
                    dump(folder / 'pairs.json', results)
                    print(i, flush=True)


def score(folder):
    rows = load(folder / 'pairs.json')
    assert [r['first'] for r in rows] == order()
    original = (OUT.parent / 'optimization/payloads/tsyringe-brief.json').read_bytes()
    for index, row in enumerate(rows, 1):
        assert row['index'] == index
        for side in ('baseline', 'candidate'):
            assert row[side]['sha'] == sha(original) and row[side]['bytes'] == len(original)
            assert row[side]['ms'] > 0 and row[side]['rssKiB'] > 0
    result = compare(rows)
    before = result['baseline']['p95']
    result['ceilingMs'] = before + max(before * 0.1, 10)
    result['withinLimit'] = result['candidate']['p95'] <= result['ceilingMs']
    return result


if __name__ == '__main__':
    dest = Path(sys.argv[1])
    if sys.argv[2] != '--score':
        assert not (dest / 'pairs.json').exists()
        measure(dest, Path(sys.argv[2]))
    report = score(dest)
    dump(dest / 'summary.json', report)
    print(report)
