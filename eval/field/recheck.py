"""Recompute the independent score in a read-only archive. No private keys or model access."""

import json
import subprocess
import sys
from pathlib import Path

from panel import ARMS, HERE, PUBLIC, read
from evaluate import ballots, grade, summary
from common import sha


def verify_archive():
    for name in ('SHA256SUMS',):
        path = PUBLIC / name
        if path.exists():
            included = set()
            for line in path.read_text().splitlines():
                digest, p = line.split('  ', 1)
                assert not Path(p).is_absolute() and '..' not in Path(p).parts
                assert p not in included and sha((PUBLIC / p).read_bytes()) == digest, p
                included.add(p)
            artifacts = list(PUBLIC.rglob('*'))
            assert not any(p.is_symlink() for p in artifacts)
            assert {
                p.relative_to(PUBLIC).as_posix() for p in artifacts if p.is_file() and p != path
            } == included


def same_activity(observed, saved):
    # Token counts require an independently installed tokenizer.
    for phase, stats in saved['activities'].items():
        for k in list(stats):
            if k.endswith('Tokens') and k not in observed['activities'][phase]:
                del stats[k]
    assert observed == saved


def verify_edits(arm):
    folder = PUBLIC / 'panels' / arm
    data = read(folder / 'edit.json')
    history = read(folder / 'history.json')
    original = history['initial']
    if (PUBLIC / 'compatibility.json').exists():
        migrated = read(PUBLIC / 'compatibility.json')[arm]
        assert migrated['active'] == original['live'] and migrated['reparsed'] == 0
        assert migrated['queries'] == original['projection'] and migrated['view'] == original['view']
        assert migrated['truth'] == original['truth'] and migrated['tables'] == history['start']
        assert migrated['knowledge'] == len(
            read(folder / 'read.json')['observed'].get('knowledge', {}).get('items', [])
        )
    if history['revoke'].get('wire'):
        proof = read(folder / 'read.json')['observed']['claims']['items']
        removed = {json.loads(history['revoke']['wire'])['receipt']['signed']['action']['id']}
        for _ in proof:
            removed.update(f['id'] for f in proof if removed.intersection(f['requires']))
        assert set(history['revoke']['state']['live']) == set(original['live']) - removed
    if data['status'] == 'missing':
        assert not original['witnesses']
        return
    assert set(data['watch']) <= set(original['live']) and data['watch']
    incremental, full = data['runs']
    assert len(incremental) == 3
    for a, b in zip(incremental, full, strict=True):
        assert all(a[k] == b[k] for k in a if k != 'cost')
    moved, changed, reverted = incremental
    assert moved['live'] == original['live'] and moved['changedPositions'] > 0
    assert not set(data['watch']).intersection(changed['live'])
    assert changed['truth'] == reverted['truth'] == 'UNKNOWN'
    assert set(reverted['live']) <= set(changed['live'])


if __name__ == '__main__':
    verify_archive()
    command = ['node', HERE / 'validate.mjs', PUBLIC]
    if '--tokens' in sys.argv:
        command.append('--tokens')
    result = json.loads(subprocess.check_output(command))
    assert set(result) == set(ARMS)
    for arm, total in result.items():
        recorded = read(PUBLIC / 'panels' / arm / 'verified.json')[arm]
        same_activity(total, recorded)
        verify_edits(arm)
    votes = ballots()
    score = summary({arm: grade(arm, v) for arm, v in votes.items()})
    assert score == read(PUBLIC / 'result.json')
    print(
        'Verified',
        len(result),
        'runs,',
        sum(s['signatures'] for s in result.values()),
        'participant signatures,',
        sum(s['verifiedSpans'] for s in result.values()),
        'spans. Eligible:',
        score['eligible'],
    )
