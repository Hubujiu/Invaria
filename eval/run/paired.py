"""Descriptive repo-paired intervals for the historical development sets.

No endpoint here is a confirmatory R5 test. Score every assigned repository,
including empty and failed inputs, for delivery of inventory or a target line.
"""

import json
import math
import random
import sys
from collections import Counter
from pathlib import Path

from common import ROOTS, SPEC, dump


def read(path):
    return json.loads(path.read_bytes())


def intervals(rows):
    n = len(rows)
    assert n == len({r['repo'] for r in rows}) and all(r['n'] > 0 for r in rows)
    measures = sorted(rows[0]['scores'])
    assert all(sorted(r['scores']) == measures for r in rows)
    denom = [r['n'] for r in rows]
    draws = 20000
    rng = random.Random(SPEC['agent']['randomSeed'])
    weights = [list(Counter(rng.choices(range(n), k=n)).items()) for _ in range(draws)]
    sizes = [sum(denom[i] * w for i, w in row) for row in weights]
    out = {}
    for arm in measures:
        values = [r['scores'][arm] for r in rows]
        assert all(0 <= v <= k for v, k in zip(values, denom))
        rates = [v / k for v, k in zip(values, denom)]
        estimate = dict(
            n=sum(denom),
            retrieved=sum(values),
            micro=round(100 * sum(values) / sum(denom), 4),
            macro=round(100 * sum(rates) / n, 4),
        )
        out[arm] = estimate
        if arm == 'E':
            continue
        diff = [r['scores']['E'] - v for r, v in zip(rows, values)]
        dRate = [d / k for d, k in zip(diff, denom)]
        for key, nums, scale, point in [
            ('macro', dRate, [n] * draws, sum(dRate) / n),
            ('micro', diff, sizes, sum(diff) / sum(denom)),
        ]:
            delta = sorted(100 * sum(nums[i] * w for i, w in pairs) / s for pairs, s in zip(weights, scale))
            estimate[key + 'GapVsBaselinePP'] = {
                'm1MinusBaseline': round(point * 100, 4),
                'percentile95': [round(delta[math.ceil(draws * q) - 1], 4) for q in (0.025, 0.975)],
            }
    return dict(scores=out, projects=rows)


def main(root):
    b = root / 'm0/baselines'
    scope = read(b / 'scope.json')['rows']
    inventories = []
    for r, earlier in zip(ROOTS[:43], scope):
        file = r['rev'] + '.json'
        old = read(b / 'work' / file)
        current = read(root / 'raw/r1' / file)[1]
        assert current['rev'] == old['rev'] == earlier['rev'] == r['rev']
        assert current['mode'] == 'work' and old['tree'] == current['cold']['files'] == r['entries']
        versions = dict(
            A=old['MAIN'],
            B=old['CORE'],
            C=old['WT'],
            C_index_default=old['P1-index'],
            C_index_all=earlier['wholeTree'],
        )
        delivered = {arm: row['files'] if row['exit'] == 0 else 0 for arm, row in versions.items()}
        delivered['E'] = current['cold']['files']
        inventories.append(
            dict(
                repo=r['repo'],
                group=r['group'],
                n=r['entries'],
                scores=delivered,
                failures=[v for v, x in versions.items() if x['exit']],
            )
        )
    assert len(inventories) == 43
    projects = read(root / 'raw/navigation.json')['projects']
    assert len(projects) == 9
    nav = {}
    for top in [1, 5, math.inf]:
        obs = []
        for p in projects:
            sites = p['results']
            votes = {
                a: sum(r['rank'][a] is not None and 1 <= r['rank'][a] <= top for r in sites) for a in 'ABCE'
            }
            obs.append(dict(repo=p['repo'], n=len(sites), scores=votes))
        nav['any' if top == math.inf else 'top' + str(top)] = intervals(obs)
    result = dict(
        scope='historical only, descriptive; unadjusted. No R5 inference or family ranking.',
        units='project; whole project drawn jointly with replacement; E minus each baseline, percentage points',
        seed=SPEC['agent']['randomSeed'],
        draws=20000,
        missing='An error delivered no usable entry. No missing time is imputed.',
        inventory=intervals(inventories),
        navigation=nav,
    )
    dump(root / 'paired.json', result)
    print(result['inventory']['scores'])
    print(nav['top1']['scores'])


if __name__ == '__main__':
    main(Path(sys.argv[1]))
