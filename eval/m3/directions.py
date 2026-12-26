"""Supplemental G05 study. Blind readers use raw Git objects, never the candidate index."""

import json
import os
import random
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import ROOTS, git, locate, Client, CLI, dump, sha

data = json.loads(Path(__file__).with_name('directions.json').read_bytes())
arms = ['stone', 'rain']


def rows():
    for name, queries in data.items():
        info = next(r for r in ROOTS if r['repo'] == name)
        path = locate(info)
        paths = git(path, 'ls-tree', '-rz', '--name-only', info['rev']).decode().strip('\0').split('\0')
        yield name, info['rev'], path, queries, paths


def prepare(base):
    checks = []
    for name, ref, root, queries, paths in rows():
        for source, target in queries:
            assert source in paths and (target in paths or target.startswith('node:'))
            src = git(root, 'show', ref + ':' + source).decode()
            checks.append(
                dict(
                    source=source,
                    target=target,
                    code=src,
                    neighbors=[f for f in paths if f.startswith(('lib/', 'src/', 'source/'))],
                )
            )
    for i, seat in enumerate(arms):
        order = list(range(len(checks)))
        random.Random(1041 + i).shuffle(order)
        dump(base / seat / 'questions.json', [dict(id=k, **checks[n]) for k, n in enumerate(order, 1)])
        dump(base / (seat + '.json'), order)


def labels(base, output):
    answers = []
    for seat in arms:
        order = json.loads((base / (seat + '.json')).read_bytes())
        votes = json.loads((base / seat / 'responses.json').read_bytes())
        assert sorted(v['id'] for v in votes) == list(range(1, 17))
        answers.append({order[v['id'] - 1]: v for v in votes})
    labels = []
    for i in range(16):
        a, b = [r[i] for r in answers]
        assert a['lines'] == b['lines'], (i, a, b)
        labels.append(dict(lines=a['lines'], reasons=[a['reason'], b['reason']]))
    dump(output, labels)


def measure(truth, output):
    expected = json.loads(truth.read_bytes())
    i, records = 0, []
    for name, ref, root, queries, paths in rows():
        facts = {f'case{n + i}': dict(zip(['from', 'to'], pair)) for n, pair in enumerate(queries)}
        with TemporaryDirectory() as folder:
            policy = Path(folder) / 'policy'
            dump(policy, dict(schema=4, forbidImports=facts))
            for arm, exe in [('m2', Path(os.environ['M2_CLI'])), ('m3', CLI)]:
                c = Client(root, Path(folder) / arm, ref, exe)
                check = c.run('check', '--policy', policy, code=None)
                for r in check['rules']:
                    idx = int(r['ruleId'][4:])
                    lines = expected[idx]['lines']
                    truth = 'FALSE' if lines else 'TRUE'
                    positions = [w['span'][0] for w in r['witnesses']]
                    records.append(
                        dict(
                            repo=name,
                            revision=ref,
                            source=sha(git(root, 'show', ref + ':' + r['scope']['from'])),
                            case=idx,
                            arm=arm,
                            truth=truth,
                            actual=r['truth'],
                            lines=positions,
                            expected=lines,
                        )
                    )
        i += len(queries)
    assert len(records) == 32
    dump(output, records)
    for arm in ('m2', 'm3'):
        items = [r for r in records if r['arm'] == arm]
        bad = [r['case'] for r in items if r['truth'] != r['actual'] or r['lines'] != r['expected']]
        print(arm, len(items), bad)
        if arm == 'm3':
            assert not bad


if __name__ == '__main__':
    {'prepare': prepare, 'labels': labels, 'measure': measure}[sys.argv[1]](*map(Path, sys.argv[2:]))
