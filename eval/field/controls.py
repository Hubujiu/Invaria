"""Negative controls for the measurement, excluded from all repository denominators."""

from copy import deepcopy
from pathlib import Path
import json
import shutil
import subprocess
from tempfile import TemporaryDirectory

from evaluate import intersect, structure, summary
from panel import HERE, PUBLIC, ARMS, TREES, dump, paths, read

assert intersect('01101001', '00110101') == '00100001'
assert intersect('00000000', '11111111') == '00000000'


def fake(stable, candidate):
    # Pure counterexamples for selection logic.
    scores = {
        v: dict(zip(TREES, values, strict=True))
        for v, values in [('stable', stable), ('candidate', candidate)]
    }
    return {
        arm: dict(
            version=v,
            project=p,
            points={},
            complete=scores[v][p] == 10,
            usable=scores[v][p],
            text=scores[v][p],
            disagreement=0,
            spans=0,
            cost={},
            safety=[],
            questions=[],
            history=dict(revocation='withdrawn'),
            structure=dict.fromkeys(['valid', 'chain', 'call', 'write', 'summary', 'citations'], True),
        )
        for arm, (p, v) in ARMS.items()
    }


def selection():
    positive = fake([9, 10, 9, 8], [10, 10, 10, 9])
    assert summary(positive)['eligible']
    for stable, candidate in [
        ([10] * 4, [10] * 4),
        ([5, 5, 5, 5], [10, 10, 9, 9]),
        ([10, 1, 1, 1], [9, 10, 10, 10]),
        ([9, 9, 9, 9], [10, 10, 10, 5]),
    ]:
        assert not summary(fake(stable, candidate))['eligible']
    for fail in ('vote', 'structure', 'revocation'):
        rows = deepcopy(positive)
        row = rows['pine']
        if fail == 'vote':
            row['safety'].append('wrong')
        if fail == 'structure':
            row['structure']['chain'] = False
        if fail == 'revocation':
            row['history']['revocation'] = 'missing'
        assert not summary(rows)['eligible']


def corrupt(path):
    name = 'pine'
    project = ARMS[name][0]
    for folder in ('sources', 'final-labels', 'oracle', 'check'):
        shutil.copytree(PUBLIC / folder, path / folder)
    dest = path / 'panels' / name
    shutil.copytree(paths(name)[1], dest)
    label = read(path / 'final-labels' / (project + '.json'))

    def verify():
        return (
            subprocess.run(['node', HERE / 'validate.mjs', path, name], capture_output=True).returncode == 0
        )

    assert verify()
    for p in [
        path / 'sources' / project / (label['from'].split('#')[0] + '.txt'),
        path / 'final-labels' / (project + '.json'),
    ]:
        before = p.read_bytes()
        p.write_bytes(before + b' ')
        assert not verify()
        p.write_bytes(before)
    calls = dest / 'seats/reviewer/calls.jsonl'
    saved = calls.read_bytes()
    rows = [json.loads(s) for s in saved.splitlines()]
    for r in rows:
        if r['args'][:2] == ['claim', 'approve'] and not r['exit']:
            payload = json.loads(r['stdout'])
            payload['receipt']['signed']['action']['reason'] = 'irrelevant'
            r['stdout'] = json.dumps(payload, ensure_ascii=False)
            break
    calls.write_text('\n'.join(json.dumps(r) for r in rows))
    assert not verify()
    calls.write_bytes(saved)
    reader = dest / 'seats/reader/read.json'
    reply = read(reader)
    reply['answer']['ids'] = 'missing'
    dump(reader, reply)
    assert not structure(name, dest, label)['valid']
    assert verify()


if __name__ == '__main__':
    selection()
    with TemporaryDirectory() as tmp:
        corrupt(Path(tmp))
    print('Verified selection, omissions, tampered source, reference, receipt and missing reader IDs.')
