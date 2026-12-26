"""Name the exact real revisions where the cited file or a project manifest first changed.
This is about files, independent of which business facts should be stale.
"""

import re
from panel import ARMS, LAB, HERE, PUBLIC, dump, git, paths, read

targets = re.compile(
    r'(^|/)(?:[jt]sconfig[^/]*\.json|package\.json|package-lock\.json|pyproject\.toml|.*\.lock)$'
)
results = {}
for name, revs in read(HERE / 'history.json').items():
    scope = read(PUBLIC / 'final-labels' / (name + '.json'))['via'].split('#')[0]
    root = LAB / 'repos' / name
    rows = []
    for a, b in zip(revs, revs[1:]):
        items = (
            git(root, 'diff', '--no-renames', '--name-only', '-z', a, b, '--')
            .decode()
            .strip('\0')
            .split('\0')
        )
        intersect = [p for p in items if p == scope or targets.search(p)]
        if intersect:
            rows.append(dict(revision=b, paths=intersect))
    assert rows[-1]['revision'] == revs[-1] and scope in rows[-1]['paths']
    results[name] = dict(scope=scope, steps=len(revs) - 1, matches=rows, observed={})
    for arm, (project, program) in ARMS.items():
        if name != project:
            continue
        path = paths(arm)[1] / 'history.json'
        history = read(path)
        walk = history['runs'][0]['walk']
        original = history['initial']
        loss = next((r for r in walk if set(r['live']) != set(original['live'])), None)
        if not loss:
            results[name]['observed'][program] = dict(loss=None)
            continue
        reasons = sorted({v for recorded in loss['stale'].values() for v in recorded})
        results[name]['observed'][program] = dict(
            first=loss['ref'],
            reasons=reasons,
            beforeCitedFile=revs.index(loss['ref']) < len(revs) - 1,
            coincidesWith=next((r['paths'] for r in rows if r['revision'] == loss['ref']), []),
        )
    print(name, len(rows), rows[0])
dump(PUBLIC / 'changes.json', results)
