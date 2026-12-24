"""Reuse the original M0 checks. E denotes the pinned M2 CLI in this run."""

import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from summarize import (
    governance,
    histories,
    historical_scope,
    inventories,
    previous,
    read,
    saleor,
    transactions,
)
from frozen.score import GATES


def quality(root):
    logs = root / 'quality'
    coverage = (logs / 'coverage.log').read_text()
    minimum = (logs / 'min-node.log').read_text()
    matrix = {k: sorted(v) for k, v in GATES['controls'].items()}
    for group, expected in matrix.items():
        assert sorted(re.findall(r'^✔ M2/' + group + r'/([\w-]+) ', coverage, re.M)) == expected

    def tests(body):
        assert '\nℹ fail 0\n' in body and '\nℹ skipped 0\n' in body
        total = int(re.search(r'ℹ tests (\d+)', body)[1])
        assert total == int(re.search(r'ℹ pass (\d+)', body)[1])
        return total

    n = tests(coverage)
    assert n == tests(minimum)
    line, branch, functions = [
        float(x) for x in re.search(r'ℹ all files +\| +([\d.]+) \| +([\d.]+) \| +([\d.]+)', coverage).groups()
    ]
    assert line >= 95 and branch >= 90
    return dict(
        controls={k: len(v) for k, v in matrix.items()},
        tests=n,
        line=line,
        branch=branch,
        functions=functions,
    )


def regress(root, with_perf):
    root = root.resolve()
    jobs = root / 'regression'
    base = root / 'm0/baselines'
    r1 = inventories(base, jobs / 'r1')
    frozen = read(root / 'baselines/summary.json')
    assert r1['all'] == frozen['R1']['all']
    for key in ['coordinates', 'declarations', 'anchors', 'requests', 'byLanguage']:
        assert r1[key] == frozen['R1'][key], key
    for row in r1['defaultScope'].values():
        row['M2'] = row.pop('M1')
    nav = read(jobs / 'navigation.json')
    assert nav['m1Exact'] == 138 and len(nav['projects']) == 9
    assert nav['byLine'] == read(root / 'baselines/navigation.json')['byLine']
    with TemporaryDirectory() as folder:
        tmp = Path(folder)
        (tmp / 'raw').symlink_to(jobs, target_is_directory=True)
        (tmp / 'm0').symlink_to(root / 'm0', target_is_directory=True)
        checks = transactions(tmp)
    result = dict(
        R0=previous(base),
        R1=r1,
        gov=governance(jobs / 'governance'),
        quality=quality(root),
        navigation=dict(exact=nav['m1Exact'], byLine=nav['byLine']),
        transactions=checks,
        R4=histories(jobs / 'r4'),
        historyScope=historical_scope(jobs)['totals'],
    )
    if with_perf:
        perf = saleor(jobs / 'r3')
        perf['M2checks'] = perf.pop('M1checks')
        result['R3'] = perf
    return result


if __name__ == '__main__':
    print(
        json.dumps(
            regress(Path(sys.argv[1]), '--no-perf' not in sys.argv),
            ensure_ascii=False,
            sort_keys=True,
            indent=2,
        )
    )
