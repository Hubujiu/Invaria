"""Keep eligibility separate from the fixed 21-question trial. Verify all versions offline."""

import json
import os
from pathlib import Path
import sys


def read(path):
    return json.loads(path.read_bytes())


def histories(base):
    result = {}
    for path in sorted((base / 'regression/r4').glob('*.json')):
        rows = read(path)
        for row in rows:
            row.pop('cost')
        result[path.name] = rows
    assert len(result) == 13 and sum(map(len, result.values())) == 258
    return result


def compare(root, base, quality):
    path = root / 'foundation'
    initial = read(path / 'summary.json')
    result = read(base / 'regression.json')
    for key in initial.keys() - {'quality'}:
        assert initial[key] == result[key], key
    assert histories(base) == histories(path)
    assert read(base / 'regression/legacy-edits.json') == read(path / 'regression/legacy-edits.json')
    assert result['quality']['tests'] >= initial['quality']['tests']
    assert result['quality']['controls'] == initial['quality']['controls']
    proof = root / 'optimization' if quality == 'optimized' else base
    transcript = read(root / 'optimization/read-1/byte-replay.json')
    if quality != 'optimized':
        assert read(proof / 'proof/byte-replay.json') == transcript
    assert sum(map(len, transcript.values())) == 268
    states = events = 0
    for case in sorted((root / 'observations').iterdir()):
        rows = read(case / 'replay.json')
        assert rows == read(proof / 'replay' / case.name / 'replay.json')
        for row in rows:
            assert row['full'] == row['incremental'] and not row['noopParsed']
            states += 1
            events += len(row['full']['events'])
    assert (states, events) == (24, 42)
    checks = result['R3']['M2checks']
    assert set(checks) == {'cold', 'noop', 'edit', 'rebuild', 'rss', 'disk'}
    return dict(
        commit=(base / 'quality/runtime-commit.txt').read_text().strip(),
        tests=result['quality']['tests'],
        calls=268,
        events=events,
        states=states,
        historicalStates=258,
        resourcePass=all(checks.values()),
    )


def check(root):
    arms = {
        name: read(root / name / 'result.json') for name in ('discovery', 'east', 'west', 'north', 'south')
    }
    for name, row in arms.items():
        votes = read(root / name / 'judgment.json')
        assert row['pass'] == (
            row['structural'] and all(votes[k] is True for k in ['blind', 'facts', 'reader'])
        )
        if name != 'discovery':
            assert row['structural'] == (row['contentMatches'] and row['withinBudget'])
    # Never allow a later trial to erase a miss, a timeout, or a wrong field.
    assert not any(arms[name]['pass'] for name in ('discovery', 'east', 'west'))
    assert arms['east']['contentMatches'] and not arms['west']['contentMatches']
    assert not arms['east']['withinBudget'] and not arms['west']['withinBudget']
    assert arms['west']['states']['west-final'] == ['UNKNOWN', 3]
    versions = {
        key: compare(root, root / path, key)
        for key, path in [('optimized', 'optimization/verified'), ('scope', 'scope'), ('qualified', '')]
    }
    assert len({v['commit'] for v in versions.values()}) == 3
    # Both of these run strict assertions, separately from blind grading.
    os.environ['REPORT'] = str(root)
    os.environ.setdefault('RUN', str(root))
    import guidance
    import private_field

    guards = read(root / 'qualification/guidance.json')
    assert set(guards) == set(guidance.CASES)
    for case in guidance.CASES:
        guidance.check(case, guards[case])
    error = private_field.original()
    for folder in ('discovery', 'qualification'):
        private_field.check(
            read(root / folder / 'private-field.json'), error['args'], json.loads(error['stderr'])
        )
    return dict(
        versions=versions,
        mechanical=True,
        cases={name: r['pass'] for name, r in arms.items()},
        eligible=arms['south']['pass'] and versions['qualified']['resourcePass'],
    )


if __name__ == '__main__':
    from contextlib import redirect_stdout
    with redirect_stdout(sys.stderr):
        result = check(Path(sys.argv[1]).resolve())
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
