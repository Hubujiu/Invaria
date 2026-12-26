"""Operator for a pre-registered empty-policy transfer. Use new, private RUN and public REPORT roots."""

from pathlib import Path
import hashlib
import os
import json
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'field'))
import panel

HERE = Path(__file__).resolve().parent
PLAN = panel.read(HERE / 'transfer-plan.json')
REPO = 'django-redis'
BINARIES = {'quartz': 'CANDIDATE', 'jasper': 'M2_CLI', 'topaz': 'BASECLI'}


def configure():
    panel.TREES.clear()
    panel.TREES[REPO] = PLAN['revision'], PLAN['files']
    panel.ARMS.clear()
    for arm in PLAN['arms']:
        panel.ARMS[arm] = REPO, 'stable' if arm == 'topaz' else 'candidate'
    for line in (HERE / 'transfer.sha256').read_text().splitlines():
        digest, path = line.split('  ')
        assert hashlib.sha256((panel.PUBLIC / path).read_bytes()).hexdigest() == digest


def build(arm):
    binary = Path(os.environ[BINARIES[arm]]).resolve(strict=True)
    label = panel.read(panel.PUBLIC / 'final-labels' / (REPO + '.json'))
    assert label['question'] == PLAN['question'] and PLAN['probes'] == [x['ask'] for x in label['probes']]
    assert set(BINARIES) == set(PLAN['arms'])
    ref = PLAN['arms'][arm]
    # Match the installed package's CLI and all production modules, including a packed release.
    files = panel.git(HERE.parents[1], 'ls-tree', '-r', '--name-only', ref, 'src').decode().splitlines()
    assert files and 'src/cli.mjs' in files
    for name in files:
        assert (
            panel.git(HERE.parents[1], 'show', ref + ':' + name)
            == (binary.parent.parent / name).read_bytes()
        )
    panel.initialize(arm, PLAN['policy'], binary)


def measure(tokens=False):
    from evaluate import ballots, grade
    from recheck import same_activity

    cmd = ['node', panel.HERE / 'validate.mjs', panel.PUBLIC, '--transfer']
    if tokens:
        cmd.append('--tokens')
    totals = json.loads(subprocess.check_output(cmd))
    assert set(totals) == set(PLAN['arms'])
    src = panel.read(panel.PUBLIC / 'sources/manifest.json')[REPO]
    assert src['ref'] == PLAN['revision'] and src['url'] == PLAN['repository']
    sequence = panel.read(HERE / 'transfer-history.json')
    results = {}
    for arm, votes in ballots().items():
        folder = panel.paths(arm)[1]
        same_activity(totals[arm], panel.read(folder / 'verified.json')[arm])
        stages = panel.read(folder / 'stages.json')
        basic = ['blind', 'leaf', 'review', 'summary', 'confirm', 'read']
        options = [(['redo-leaf', 'recheck'], 'review'), (['redo-summary', 'reconfirm'], 'confirm')]
        for pair, after in options:
            if pair[0] in stages:
                idx = basic.index(after) + 1
                basic[idx:idx] = pair
        assert stages == basic
        row = grade(arm, votes, sequence=sequence)
        hist = panel.read(folder / 'history.json')
        events = totals[arm]['signatures']
        assert all(run['replayed'] == events for run in hist['runs'])
        revoke = hist['revoke']
        if 'wire' in revoke:
            removed = {json.loads(revoke['wire'])['receipt']['signed']['action']['id']}
            rows = panel.read(folder / 'read.json')['observed']['claims']['items']
            for _ in rows:
                removed.update(f['id'] for f in rows if removed.intersection(f['requires']))
            assert set(revoke['state']['live']) == set(hist['initial']['live']) - removed
        row.update(revision=PLAN['arms'][arm], votes=votes)
        results[arm] = row
    return results


def main():
    configure()
    import mark
    import walk

    op, *names = sys.argv[1:]
    if op in ('score', 'verify'):
        assert names in ([], ['--tokens'])
        result = measure('--tokens' in names)
        out = panel.PUBLIC / 'result.json'
        if op == 'score':
            panel.dump(out, result)
        else:
            assert panel.read(out) == result
        for arm, row in result.items():
            print(arm, 'text', row['text'], 'usable', row['usable'], 'complete', row['complete'])
    elif op in ('prepare', 'collect'):
        for judge in names or mark.JUDGES:
            getattr(mark, op)(judge)
    elif op == 'sources':
        import sources

        sources.export(HERE / 'transfer.sha256')
    else:
        for arm in names or panel.ARMS:
            if op == 'walk':
                with tempfile.TemporaryDirectory(dir=panel.LAB / 'tmp') as temp:
                    walk.round_trip(
                        arm, Path(temp), sequence=panel.read(HERE / 'transfer-history.json'), neutral=True
                    )
            else:
                {'build': build, 'advance': panel.advance}[op](arm)


if __name__ == '__main__':
    main()
