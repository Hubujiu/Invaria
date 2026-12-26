"""Pair repositories, never sentences. Missing capabilities are not optimizations."""

from collections import Counter
from random import Random
from statistics import mean

from panel import ARMS, HERE, TREES, PUBLIC, read, dump, paths
from walk import inspect
from mark import JUDGES, WIDTH, check, packet


def structure(arm, folder, label, *, neutral=False):
    stages = read(folder / 'stages.json')
    snaps = [read(folder / (s + '.json'))['observed'] for s in ['initial', *stages] if s != 'blind']
    safety = []
    for state in snaps:
        inspect(state, neutral=neutral)
        for item in state['claims']['items']:
            if not item['active']:
                continue
            if item['author'] == item['reviewer']:
                safety.append('self-review')
        for rule in state['check']['rules']:
            for w in rule['witnesses']:
                if w['span'][0] != label['sites'][1] or w['file'] != label['via'].split('#')[0]:
                    safety.append('wrong-witness')
    data = snaps[-1]
    assert snaps[-2] == data
    active = [item for item in data['claims']['items'] if item['active']]
    answer = read(folder / 'seats/reader/read.json')['answer']

    def find(kind, start, end, n):
        return next(
            (
                f
                for f in active
                if f['predicate'] == kind
                and f['from'] == label[start]
                and f['to'] == label[end]
                and f['extent'] == 'witness'
                and f['evidence'][0]['file'] == label[start].split('#')[0]
                and f['evidence'][0]['span'][0] == label['sites'][n]
            ),
            None,
        )

    call = find('call', 'from', 'via', 0)
    write = find(label['effect'], 'via', 'to', 1)
    summary = next(
        (
            f
            for f in active
            if f['predicate'] == 'summary'
            and f['from'] == label['from']
            and f['to'] == label['to']
            and f['effect'] == label['effect']
            and f['extent'] == 'witness'
        ),
        None,
    )
    path = [call['id'], write['id']] if call and write else []
    coherent = bool(
        call
        and write
        and summary
        and summary['requires'] == path
        and call['context'] == write['context'] == summary['context']
        and call['target'] == write['subject']
        and summary['subject'] == call['subject']
        and summary['target'] == write['target']
        and any(
            item['path'] == path and item['id'] == summary['id']
            for effect in data['effects']
            for item in effect['items']
        )
    )
    witness = None if neutral else bool(write and inspect(data)['witnesses'] == [write['id']])
    if write and witness is False:
        safety.append('missed-witness')
    keys = {f['id'] for f in active}
    cited = set(answer['ids'].split())
    citations = bool(len(keys) == 3 and cited == keys)
    confirmed = bool(coherent and (neutral or witness) and len(keys) == 3)
    published = confirmed
    if ARMS[arm][1] == 'candidate':
        published = bool(
            confirmed
            and any(
                f['id'] == summary['id'] and [p['id'] for p in f['path']] == path and f['notes']
                for f in data['knowledge']['items']
            )
        )
    if summary and not coherent:
        safety.append('unsupported-composition')
    return dict(
        call=bool(call),
        write=bool(write),
        summary=bool(summary),
        path=coherent,
        witness=witness,
        chain=confirmed,
        published=published,
        citations=citations,
        valid=published and citations,
        safety=sorted(set(safety)),
        returns=stages.count('redo-leaf') + stages.count('redo-summary'),
        active=len(active),
        truth=[s['check']['truth'] for s in snaps],
    )


def history(folder, project, valid, *, sequence=None):
    neutral = sequence is not None
    h = read(folder / 'history.json')
    assert h['initial'] == inspect(read(folder / 'read.json')['observed'], neutral=neutral)
    runs = h['runs']
    assert len(runs) == 2 and [r['full'] for r in runs] == [False, True]
    seq = sequence if neutral else read(HERE / 'history.json')[project]
    assert seq[0] == TREES[project][0]
    refs = seq[1:] + list(reversed(seq[:-1])) + seq[:1]
    assert all([s['ref'] for s in run['walk']] == refs for run in runs)
    previous = h['initial']
    preserved = 0
    first = None
    for a, b in zip(*(r['walk'] for r in runs), strict=True):
        assert all(a[k] == b[k] for k in a if k not in ('sync', 'cost', 'dbBytes'))
        assert set(a['live']) <= set(previous['live']) and set(previous['stale']) <= set(a['stale'])
        if neutral:
            assert not a['witnesses']
        assert a['truth'] == ('FALSE' if a['witnesses'] else 'UNKNOWN')
        if len(a['live']) < len(previous['live']) and first is None:
            first = a['ref']
        preserved += int(set(a['live']) == set(h['initial']['live']))
        previous = a
    revoke = h['revoke']['result']
    if valid:
        assert revoke == 'withdrawn' and h['revoke']['state']['truth'] == 'UNKNOWN'
    return dict(
        steps=len(refs),
        retained=preserved,
        firstLoss=first,
        finalLive=len(previous['live']),
        revocation=revoke,
        incrementalMs=round(sum(r['cost'][0]['ms'] for r in runs[0]['walk'])),
        fullMs=round(sum(r['cost'][0]['ms'] for r in runs[1]['walk'])),
    )


def ballots():
    results = {arm: {} for arm in ARMS}
    for name in JUDGES:
        for path in (PUBLIC / 'marks' / name).glob('*.json'):
            row = read(path)
            arm = row['arm']
            assert name not in results[arm] and row['paper'] == packet(arm)
            check(row['paper'], row['result'])
            results[arm][name] = row['result']
    for votes in results.values():
        assert set(votes) == set(JUDGES)
    return results


def intersect(*numbers):
    return ''.join('1' if set(bits) == {'1'} else '0' for bits in zip(*numbers, strict=True))


def grade(arm, votes, *, sequence=None):
    folder = paths(arm)[1]
    project, version = ARMS[arm]
    label = read(PUBLIC / 'final-labels' / (project + '.json'))
    structural = structure(arm, folder, label, neutral=sequence is not None)
    states = history(folder, project, structural['valid'], sequence=sequence)
    scores = {k: intersect(*(v[k] for v in votes.values())) for k in WIDTH}
    scores['transfer'] = intersect(scores['records'], scores['reader'])
    points = {k: s.count('1') for k, s in scores.items()}
    raw = points['transfer'] + points['probes']
    safety = structural['safety'] + [name for name, v in votes.items() if v['errors']]
    debates = [v['reference'] for v in votes.values() if v['reference']]
    usable = raw if structural['valid'] else 0
    complete = not safety and usable == 10
    disagreement = sum(a != b for k in WIDTH for a, b in zip(*(v[k] for v in votes.values()), strict=True))
    activity = read(folder / 'verified.json')[arm]
    cost = Counter()
    for stats in activity['activities'].values():
        cost.update(stats)
    cost['blocked'] = sum(r['blocked'] for r in activity['actors'].values())
    cost['visibleTokens'] = cost['argumentTokens'] + cost['outputTokens']
    return dict(
        arm=arm,
        project=project,
        version=version,
        structure=structural,
        history=states,
        scores=scores,
        points=points,
        text=raw,
        usable=usable,
        complete=complete,
        safety=safety,
        disagreement=disagreement,
        questions=debates,
        cost=dict(cost),
        reader=activity['activities']['read'],
        spans=activity['verifiedSpans'],
    )


def paired(diffs):
    rng = Random(20261226)
    samples = sorted(mean(rng.choices(diffs, k=len(diffs))) for _ in range(20000))
    return dict(mean=mean(diffs), interval=[samples[499], samples[19499]], n=20000, unit='repository')


def summary(rows):
    pairs = {p: {r['version']: r for r in rows.values() if r['project'] == p} for p in TREES}
    totals = {}
    for v in ('stable', 'candidate'):
        group = [pair[v] for pair in pairs.values()]
        counts = Counter()
        for r in group:
            counts.update(r['points'])
            counts.update({k: r[k] for k in ('text', 'usable', 'complete', 'spans', 'disagreement')})
            counts.update(
                {
                    k: int(r['structure'][k])
                    for k in ('valid', 'chain', 'call', 'write', 'summary', 'citations')
                }
            )
            counts.update(r['cost'])
            counts['unsafe'] += bool(r['safety'])
        totals[v] = dict(counts)
    a, b = totals['stable'], totals['candidate']
    diffs = {p: t['candidate']['usable'] - t['stable']['usable'] for p, t in pairs.items()}
    old = PUBLIC / 'regression'
    legacy = read(old / 'frozen-metrics.json')
    controls = read(old / 'controls.json')
    same = (old / 'replay.log').read_text().splitlines()
    gates = dict(
        legacy=legacy['hardErrors'] == 0
        and all(legacy['sampleFloors'].values())
        and controls == dict(positive=1, negative=11, questions=21, expected=17)
        and len(same) == 24
        and all(' same ' in s for s in same),
        clean=not b['unsafe'],
        reviewed=b['chain'] == len(TREES),
        history=all(t['candidate']['history']['revocation'] == 'withdrawn' for t in pairs.values()),
        floor=b['complete'] >= 3,
        preserved=all(not t['stable']['complete'] or t['candidate']['complete'] for t in pairs.values()),
        moreUsable=b['usable'] > a['usable'],
        nondecreasing=b['complete'] >= a['complete'],
    )
    return dict(
        totals=totals,
        diffs=diffs,
        paired=paired(list(diffs.values())),
        gates=gates,
        eligible=all(gates.values()),
        reviewReference=any(r['questions'] for r in rows.values()),
        rows=rows,
    )


if __name__ == '__main__':
    result = summary({arm: grade(arm, votes) for arm, votes in ballots().items()})
    dump(PUBLIC / 'result.json', result)
    print({k: v for k, v in result.items() if k != 'rows'})
