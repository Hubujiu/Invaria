"""Summarize observable usage, grade the fixed schedule, preserve a public evidence allowlist."""

import datetime as dt
import json
from pathlib import Path
import re
import subprocess as sp
import sys
from statistics import median
from common import dump
from participants import home
from score import score_agent_schedule


def load(path):
    return json.loads(path.read_bytes())


def copy_public(out, people):
    def keep(rel):
        raw = (home / rel).read_bytes()
        assert not any(x in raw for x in [b'PRIVATE KEY', b'Authorization:', b'.pem', b'/workspace/'])
        (out / rel).parent.mkdir(parents=True, exist_ok=True)
        (out / rel).write_bytes(raw)

    for name in people:
        for f in ['setup.json', 'traffic.jsonl', 'answer.json', 'decision.json', 'blind.json']:
            if (home / name / f).is_file():
                keep(Path(name) / f)
    for name in ('market', 'lowdb'):
        for f in ('trusted.json', 'pre.json'):
            keep(Path(name) / f)
    for f in [
        'grades.json',
        'masked.txt',
        'mask.json',
        'supplement.txt',
        'declarations.json',
        'declarations.txt',
        'spot_first.txt',
        'spot_second.txt',
    ]:
        keep(f)


def elapsed(r):
    if 'seconds' in r:
        return r['seconds']
    t = lambda x: dt.datetime.strptime(x, '%H:%M:%S')
    return (t(r['end']) - t(r['start'])).seconds


def score(out):
    mask = load(out / 'mask.json')
    judgments = load(out / 'grades.json')
    assert 2 <= len(judgments) == len({r['reviewer'] for r in judgments}) <= 3
    ballots = []
    for judge in judgments:
        votes = re.findall(r'([A-L]) ([01]{4})', judge['results'])
        assert len(votes) == len(mask) == len(dict(votes)) == 12
        ballots.append(dict(votes))
    contested = [k for k in mask if ballots[0][k] != ballots[1][k]]
    assert len(ballots) == (3 if contested else 2), 'Disagreements require a third independent blind ballot'
    grades = {}
    for key, name in mask.items():
        # The first two votes are conclusive when they agree. Otherwise use
        # an independent third reading, only to resolve the disputed bit.
        grades[name] = ''.join(
            '1' if bits.count('1') >= 2 else '0' for bits in zip(*(b[key] for b in ballots))
        )
    people = sorted(p.parent.name for p in out.glob('*/traffic.jsonl'))
    tok = json.loads(sp.check_output(['node', Path(__file__).with_name('traffic.mjs'), out, *people]))
    expected = set(mask.values()) | {
        case + '-' + role for case in ('market', 'lowdb') for role in ['author', 'reviewer', 'reader']
    }
    expected.update(('lowdb-revisit', 'renewal-author', 'renewal-reviewer'))
    assert set(people) == expected
    observations = {}
    for name in people:
        f = out / name
        traffic = [json.loads(line) for line in (f / 'traffic.jsonl').read_bytes().splitlines()]
        assert [r['n'] for r in traffic] == list(range(1, len(traffic) + 1))
        steps = [
            load(f / filename)
            for filename in ['blind.json', 'decision.json', 'answer.json']
            if (f / filename).is_file()
        ]
        assert steps and all(s['answer'].strip() and s['name'] == name for s in steps)
        assert all(x['start'] <= x['end'] for x in traffic)
        if name in grades:
            assert all(
                r['args'][0] in {'read', 'files', 'find', 'search', 'context', 'slice', 'inspect', 'anchors'}
                for r in traffic
            )
        if name.endswith('-reader'):
            assert len(traffic) <= 8
        elif name.startswith('renewal-'):
            assert len(traffic) <= 18
        elif name == 'lowdb-revisit':
            assert len(traffic) <= 14
        elif name not in grades:
            assert len(traffic) <= 32
        info = dict(
            session=name,
            elapsed=round(sum(elapsed(x) for x in steps), 3),
            calls=len(traffic),
            toolWindowSeconds=round(traffic[-1]['end'] - traffic[0]['start'], 3),
            cliMs=round(sum(x['end'] - x['start'] for x in traffic) * 1000, 2),
            cliFailures=sum(x['exit'] != 0 for x in traffic),
            outputBytes=sum(len((x['stdout'] + x['stderr']).encode()) for x in traffic),
            billedTokens=None,
            **tok[name],
        )
        if name in grades:
            setup = load(f / 'setup.json')
            info.update(
                case=setup['case'],
                arm=setup['mode'],
                setup=setup['cost'],
                minimumChecks=[x == '1' for x in grades[name][:3]],
                citationsValid=grades[name][3] == '1',
            )
        if name.endswith('-reader'):
            assert all(r['args'][0] in ['status', 'claim', 'graph', 'export', 'coverage'] for r in traffic)
            messages = [json.loads(r['stdout']) for r in traffic if r['stdout'].startswith('{')]
            views = {m['view'] for m in messages}
            assert len(views) == 1
            report = next(m for m in messages if 'check' in m)
            active = next(it for m in messages for it in m.get('items', []) if it.get('active'))
            assert active['id'] in steps[0]['answer'] and report['view'] in steps[0]['answer']
            assert [e['claim'] for e in report['graph']['edges'] if e['kind'] == 'write'] == [active['id']]
            assert report['check']['truth'] == 'FALSE'
            info.update(reused=active['id'], view=report['view'])
        if name.endswith('-reviewer'):
            assert [s['tag'] for s in steps] == ['blind', 'decision']
            reveals = [r['start'] for r in traffic if r['args'][0] == 'claim']
            first = dt.datetime.fromtimestamp(min(reveals), dt.timezone.utc).strftime('%H:%M:%S')
            assert first >= steps[0]['end']
            if 'endedAt' in steps[0]:
                assert min(reveals) >= steps[0]['endedAt']
                assert not any(
                    r['args'][0] in ('claim', 'graph', 'export') and r['start'] < steps[0]['endedAt']
                    for r in traffic
                )
        if name.endswith(('-reviewer', '-author')):
            assert info['signatures'] == 1
        else:
            assert not info['signatures']
        observations[name] = info
    assert sum(o['signatures'] for o in observations.values()) == 6
    if 'assignedAt' in load(out / 'p01/answer.json'):
        markers = [load(out / q / 'answer.json')['assignedAt'] for q in sorted(grades)]
        assert markers == sorted(markers) and len(set(markers)) == len(markers)
        for case in ('lowdb', 'market', 'renewal'):
            folder = out / (case + '-reviewer')
            blind = load(folder / 'blind.json')
            author = load(out / (case + '-author') / 'answer.json')
            decision = load(folder / 'decision.json')
            assert blind['endedAt'] <= author['assignedAt'] < author['endedAt'] <= decision['assignedAt']
            if case != 'renewal':
                participant = load(out / (case + '-reader') / 'answer.json')
                assert participant['assignedAt'] >= decision['endedAt']
        revisit = load(out / 'lowdb-revisit/answer.json')
        assert observations['lowdb-reader']['reused'] in revisit['answer']
    sessions = [observations[n] for n in sorted(grades)]
    scores = score_agent_schedule(sessions)
    summary = {}
    for arm in 'ABCE':
        rows = [s for s in sessions if s['arm'] == arm]
        assert len(rows) == 3
        metrics = [
            'calls',
            'cliMs',
            'elapsed',
            'outputTokens',
            'argumentTokens',
            'outputBytes',
            'cliFailures',
            'toolWindowSeconds',
        ]
        summary[arm] = {
            'total': {k: round(sum(r[k] for r in rows), 3) for k in metrics},
            'median': {k: median(r[k] for r in rows) for k in metrics},
        }
    expected = {}
    for f, item in load(out / 'declarations.json').items():
        parts = [f"{t} {'.'.join(scope + [n])}@{l}:{c}" for t, scope, n, l, c, *_ in item['rows']]
        expected[f] = f + ' ' + (' '.join(parts) or '-')
    spots = {}
    for reviewer in ['spot_first', 'spot_second']:
        actual = (out / (reviewer + '.txt')).read_text().splitlines()
        spots[reviewer] = dict(files=len(expected), identical=sum(s in actual for s in expected.values()))
    result = {
        'score': scores,
        'disputedAnswers': contested,
        'ballots': len(ballots),
        'qa': summary,
        'seats': observations,
        'spot': spots,
        'tokenizer': 'gpt-tokenizer 3.4.0 o200k_base, CLI raw stdout + stderr, separately JSON argv + stdin',
        'wall': 'dispatch marker to recorded answer, reviewer stages summed, excludes interstage idle',
        'billableUsage': 'missing',
        'humanReview': 'missing',
    }
    dump(out / 'summary.json', result)
    print(scores)
    for arm in summary:
        print(arm, summary[arm]['median'])
    for seat, data in observations.items():
        if seat not in grades:
            print(seat, data['calls'], data['outputTokens'], data['elapsed'])


if __name__ == '__main__':
    out = Path(sys.argv[1])
    if '--collect' in sys.argv:
        copy_public(out, [p.parent.name for p in home.glob('*/traffic.jsonl')])
    score(out)
