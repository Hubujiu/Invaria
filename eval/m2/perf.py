"""Reproduce the original observable session and compare processes on one shared committed state."""

from contextlib import closing
import math
from pathlib import Path
import random
import sqlite3
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

from audit import read_log
from lab import CLI, RUN, OUT, GROUPS, EXTRA, base, client, load
from common import METER, sha, dump


def replay(arm, folder, exe):
    # The original task runner captured a source-only blind view before the first analyst edit.
    session = load(RUN / (arm + '-reviewer') / 'copy.json')
    folder.mkdir(mode=0o700, parents=True)
    with closing(client(session).open()) as db, closing(sqlite3.connect(folder / 'index.sqlite')) as copy:
        db.backup(copy)
    base_args = ['--root', session['root'], '--ref', session['rev'], '--state', folder]
    history = []
    for role in ['reviewer', 'author'] + ([] if arm in EXTRA else ['reader']):
        seat = arm + '-' + role
        for r in read_log(OUT.parent / 'seats' / seat):
            history.append((r, seat))
    order = ['blind', 'leaf', 'review', 'summary', 'confirm', 'read']
    history.sort(key=lambda t: (order.index(t[0]['stage']), t[0]['n']))
    hashes = []
    for r, seat in history:
        args = r['args']
        action = ' '.join(args[:2])
        if args[0] != 'guide':
            args = args + base_args
            if action in ('claim propose', 'task abstain', 'claim approve', 'claim reject', 'claim return'):
                args += [
                    '--expect-view',
                    r['view'],
                    '--request',
                    seat + '-' + str(r['n']),
                    '--key',
                    RUN / base(arm) / (seat + '.pem'),
                ]
            else:
                args += ['--view', r['view']]
        p = subprocess.run(['node', exe, *args], input=b'', capture_output=True, timeout=120)
        assert (p.returncode, p.stdout, p.stderr) == (
            r['exit'],
            r['stdout'].encode(),
            r['stderr'].encode(),
        ), (arm, seat, r['n'])
        hashes.append(sha(p.stdout + b'\0' + p.stderr))
    result = load(OUT / base(arm) / (arm + '-final.json'))
    fixed = [*base_args, '--view', result['active']['view']]
    return fixed, hashes


def query(exe, flags, cmd):
    start = time.perf_counter_ns()
    p = subprocess.run(
        ['node', '--import', METER, exe, *cmd, *flags], capture_output=True, input=b'', timeout=120
    )
    ms = round((time.perf_counter_ns() - start) / 1e6, 3)
    words = p.stderr.split()
    assert not p.returncode and len(words) == 2 and words[0] == b'RSS', p.stderr[:400]
    return dict(ms=ms, rssKiB=int(words[1]), bytes=len(p.stdout), sha=sha(p.stdout))


def commands(case):
    questions = GROUPS[case]['questions']
    q = next((q for q in questions if q['predicate'] == 'write'), questions[0])
    return dict(
        detail=['task', 'show', q['id'], '--limit', '50'],
        active=['claim', 'list', '--active', '--brief', '--limit', '50'],
        queue=['queue', '--status', 'abstained', '--limit', '50'],
    )


def measure(dest, original, candidate):
    samples = []
    versions = [original, candidate]
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        transcript = {}
        locations = {}
        for arm in [*GROUPS, *EXTRA]:
            locations[arm], baseline = replay(arm, folder / 'old' / arm, original)
            _, changed = replay(arm, folder / 'new' / arm, candidate)
            assert baseline == changed
            transcript[arm] = baseline
            print('exact', arm, len(baseline), flush=True)
        assert sum(map(len, transcript.values())) == 268
        dump(dest / 'byte-replay.json', transcript)
        for i in range(-1, 30):
            names = list(GROUPS)
            for case in names[i % len(names) :] + names[: i % len(names)]:
                for k, (kind, args) in enumerate(commands(case).items()):
                    # Use a stable arm-specific order reversal even across rotations.
                    first = (i + names.index(case) + k) % 2
                    pair = {}
                    for version in [first, 1 - first]:
                        pair['candidate' if version else 'baseline'] = query(
                            versions[version], locations[case], args
                        )
                    assert pair['candidate']['sha'] == pair['baseline']['sha']
                    if i >= 0:
                        samples.append(dict(round=i, case=case, command=kind, first=first, **pair))
            print('round', i, flush=True)
            dump(dest / 'pairs.json', samples)
    return report(samples)


def percentile(values, p):
    return sorted(values)[math.ceil(len(values) * p) - 1]


def compare(rows):
    result = {}
    for side in ('baseline', 'candidate'):
        ms = [r[side]['ms'] for r in rows]
        result[side] = dict(
            p50=percentile(ms, 0.50),
            p95=percentile(ms, 0.95),
            max=max(ms),
            peakKiB=max(r[side]['rssKiB'] for r in rows),
        )
    changes = [100 * (1 - r['candidate']['ms'] / r['baseline']['ms']) for r in rows]
    result.update(n=len(rows), gain=median(changes))
    if len(rows) == 30:
        rng = random.Random(1795)
        samples = [median(rng.choices(changes, k=len(rows))) for _ in range(10000)]
        result.update(interval=[percentile(samples, q) for q in (0.025, 0.975)])
    return result


def report(samples):
    assert len(samples) == len(GROUPS) * 3 * 30
    assert all(r['baseline']['sha'] == r['candidate']['sha'] for r in samples)
    cases = {}
    for case in GROUPS:
        cases[case] = {}
        for kind in commands(case):
            group = [r for r in samples if r['case'] == case and r['command'] == kind]
            assert [r['round'] for r in group] == list(range(30)) and sum(r['first'] for r in group) == 15
            cases[case][kind] = compare(group)
    targets = {k: v for k, v in cases['stock'].items() if k != 'queue'}
    checks = {name: v['gain'] >= 10 and v['interval'][0] > 0 for name, v in targets.items()}
    other = {}
    for kind in commands('stock'):
        group = [r for r in samples if r['command'] == kind and (r['case'] != 'stock' or kind == 'queue')]
        v = other[kind] = compare(group)
        before = v['baseline']['p95']
        checks['control-' + kind] = v['candidate']['p95'] <= before + max(before * 0.1, 10)
    return dict(checks=checks, cases=cases, controls=other, pairs=len(samples))


if __name__ == '__main__':
    output = Path(sys.argv[1])
    if sys.argv[2] == '--score':
        summary = report(load(output / 'pairs.json'))
    else:
        summary = measure(output, CLI, Path(sys.argv[2]))
    dump(output / 'pair-summary.json', summary)
    print(summary['checks'])
