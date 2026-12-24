"""Recompute a trial from the exported observations and independent votes."""

from collections import Counter
from pathlib import Path
from statistics import median
import json
import math
import sys
from frozen.score import GATES, PANEL, LINES, QUESTIONS, score


def read(f):
    return json.loads(f.read_bytes())


def assert_view(snapshot):
    claims = snapshot['claimList']
    formal = {r['id']: r for r in claims['items'] if r['active']}
    for field in ('active', 'coverage', 'check', 'abstained', 'writes'):
        assert claims['view'] == snapshot[field]['view']
    assert formal.keys() == {r['id'] for r in snapshot['active']['items']}
    assert all(
        r['applicability'] == 'current'
        and r['review'] == 'confirmed'
        and r['evidenceStatus'] == 'valid'
        and set(r['requires']) <= formal.keys()
        for r in formal.values()
    )
    write = {k for k, f in formal.items() if f['predicate'] == 'write'}
    assert write == {r['claim'] for r in snapshot['writes']['edges']}
    check = snapshot['check']
    assert check['truth'] == ('FALSE' if write else 'UNKNOWN')
    assert write == {r['claim'] for rule in check['rules'] for r in rule['witnesses']}
    summaries = [r for r in claims['items'] if r['predicate'] == 'summary']
    for f, row in zip(summaries, snapshot['summaries'], strict=True):
        graph = row['export']['graph']
        assert row['export']['view'] == claims['view'] == row['effects']['view']
        assert row['export']['check']['truth'] == check['truth']
        if f['active']:
            assert graph['summary'] == f['id'] and graph['pathTruth'] == 'TRUE'
            assert [e['claim'] for e in graph['edges']] == f['requires'] == row['effects']['items'][0]['path']
            assert [a['id'] for a in graph['assumptions']] == [f['id'], *f['requires']]
        else:
            assert graph['pathTruth'] == 'UNKNOWN' and graph['edges'] == [] and row['effects']['total'] == 0
    return formal


def check_histories(obs):
    by_case = {}
    ordinary = Counter()
    reset = Counter()
    for case in ('stock', 'jsonA', 'jsonB'):
        folder = obs / case
        active = {}
        previous = None
        steps = []
        at = {1 if case == 'jsonB' else 0: case}
        if case == 'stock':
            at[1] = 'stockAgain'
        if case == 'jsonB':
            at[6] = 'jsonAgain'
        revoked = set()
        for i, rev in enumerate(PANEL['history']):
            sync = read(folder / f'{i}-sync.json')['result']
            start = read(folder / f'{i}-initial.json')
            now = assert_view(start)
            assert sync['view'] == start['claimList']['view'] and sync['revision'] == rev
            assert now.keys() <= active.keys() and not now.keys() & revoked
            removed = active.keys() - now.keys()
            assert sync['stale'] == len(removed)
            inputs = {r['id']: r for r in start['claimList']['items']}
            if i in (1, 5, 6):
                assert not now
                reset['expected'] += len(active)
                reset['observed'] += len(removed)
                for k in removed:
                    assert 'config' in inputs[k]['reasons']
                    if case == 'stock':
                        assert inputs[k]['reasons'] == ['config']
                        reset['configurationOnly'] += 1
                    else:
                        assert any(s.startswith('file:') for s in inputs[k]['reasons'])
                        reset['alsoDirect'] += 1
            elif i:
                assert active == now
                assert sync['parsed'] == 0
                bucket = 'noop' if i == 3 else 'documents'
                ordinary[bucket] += len(active)
                ordinary['retained'] += len(now)
                if i == 3:
                    assert previous['view'] == sync['view'] and not sync['invalidated']
            revoked.update(removed)
            assert all(inputs[id]['applicability'] == 'stale' for id in revoked)
            item = dict(
                step=i,
                rev=rev,
                parsed=sync['parsed'],
                before=len(active),
                retired=len(removed),
                active=len(now),
                truth=start['check']['truth'],
                view=sync['view'],
            )
            active = now
            if i in at:
                final = read(folder / (at[i] + '-final.json'))
                after = assert_view(final)
                assert active.keys() <= after.keys() and revoked.isdisjoint(after)
                if at[i].endswith('Again'):
                    assert len(after) == 1
                    new = next(iter(after.values()))
                    old = next(f for f in inputs.values() if f['question'] == new['question'])
                    assert old['reviewer'] != new['reviewer'] and old['author'] != new['author']
                    assert old['id'] != new['id'] and old['task'] != new['task']
                    assert new['reviewer'] != new['author']
                item.update(
                    after=len(after), afterTruth=final['check']['truth'], afterView=final['check']['view']
                )
                active = after
            steps.append(item)
            previous = sync
        by_case[case] = steps
    assert reset['expected'] == reset['observed']
    return dict(histories=by_case, globalChange=reset, other=ordinary)


def check_replay(obs):
    rows = {}
    for case, g in PANEL['tasks'].items():
        data = read(obs / case / 'replay.json')
        schedule = PANEL['history'] if g['repo'] == 'saleor/saleor' else [g['rev']]
        assert [r['rev'] for r in data] == schedule
        assert all(r['incremental'] == r['full'] and not r['noopParsed'] for r in data)
        rows[case] = dict(states=len(data), signed=sum(len(r['full']['events']) for r in data))
        final = read(obs / case / (case + '-final.json'))
        formal = assert_view(final)
        obligations = final['coverage']['semantics']['obligations']
        assigned = obligations['assigned']['policy']
        assert assigned['known'] == len(g['questions']) and assigned['decided'] == len(formal)
        rows[case].update(assigned=assigned, syntax=obligations['assigned']['syntax'])
    return rows


def panel_votes(root, labels, fields):
    first, second = [read(root / (n + '.json')) for n in ('one', 'two')]
    assert set(first) == set(second) == set(labels)
    third_path = root / 'three.json'
    third = read(third_path) if third_path.is_file() else {}
    out, disputed = {}, []
    for k in sorted(labels):
        out[k] = {}
        for f in fields:
            votes = [first[k][f], second[k][f]]
            if votes[0] != votes[1]:
                disputed.append([k, f])
                votes.append(third[k][f])
            assert all(type(v) is bool for v in votes)
            out[k][f] = sum(votes) > len(votes) / 2
    return out, disputed


def interaction(report, roles):
    traffic = read(report / 'traffic.json')
    cost = {}
    for seat, timing in roles.items():
        meter = traffic[seat]
        for key in ('calls', 'errors'):
            assert timing[key] == meter[key]
        role = seat.split('-')[-1]
        if 'Again-' in seat:
            role = 'renewal-' + role
        cost.setdefault(role, []).append(
            dict(**timing, **{k: meter[k] for k in ('outputTokens', 'argumentTokens', 'signatures', 'ms')})
        )

    def aggregate(rows):
        seconds = sorted(row['seconds'] for row in rows)
        return dict(
            seats=len(rows),
            **{
                k: sum(row[k] for row in rows)
                for k in ('calls', 'errors', 'signatures', 'outputTokens', 'argumentTokens', 'ms')
            },
            medianSeconds=round(median(seconds), 3),
            p95Seconds=seconds[math.ceil(0.95 * len(rows)) - 1],
            totalSeconds=round(sum(seconds), 3),
        )

    return {k: aggregate(v) for k, v in cost.items()}


def summary(report):
    obs = report / 'observations'
    votes, ties = panel_votes(report / 'judging', QUESTIONS, ['answer', 'reader'])
    extra_votes, extra_ties = panel_votes(
        report / 'judging/renewal', ['stock.stock', 'jsonB.setting'], ['answer']
    )
    records, extra, roles = [], {}, {}
    quote_count = 0
    for case in [*GATES['assignments'], 'stockAgain', 'jsonAgain']:
        previous = {'stockAgain': 'stock', 'jsonAgain': 'jsonB'}.get(case, case)
        data = read(obs / previous / (case + '-audit.json'))
        for role, stats in data['roles'].items():
            roles[case + '-' + role] = stats
        for row in data['details']:
            k = row['id']
            if case != previous:
                extra[k] = dict(
                    valid=bool(
                        row['active']
                        and row['evidence']
                        and row['line'] in LINES[k]
                        and extra_votes[k]['answer']
                        and row['timely']
                    ),
                    **row,
                )
                continue
            verdict = votes[k]
            records.append(
                dict(**row, answer=verdict['answer'], reader=verdict['reader'] and row['referencesOK'])
            )
        if case == previous:
            quote_count += sum(len(p['quotes']) for p in data['proofs'])
    assessment = score(records)
    replay = check_replay(obs)
    cost = interaction(report, roles)
    assert sum(r['signed'] for r in replay.values()) == sum(r['signatures'] for r in cost.values())
    history = check_histories(obs)
    checks = dict(assessment['sampleFloors'])
    checks.update(
        reapproved=all(r['valid'] for r in extra.values()),
        allRetired=history['globalChange']['expected'] == history['globalChange']['observed'],
        allRetained=history['other']['retained'] == history['other']['noop'] + history['other']['documents'],
    )
    return dict(
        sampleOnly=True,
        checks=checks,
        metric=assessment,
        records=records,
        disagreements=ties,
        renewal=extra,
        renewalDisagreements=extra_ties,
        evidenceQuotes=quote_count,
        replay=replay,
        readersCorrect=sum(bool(r['reader']) for r in records),
        cost=cost,
        **history,
        billableTokens=None,
        modelCharges=None,
        humanMinutes=None,
    )


if __name__ == '__main__':
    print(json.dumps(summary(Path(sys.argv[1])), ensure_ascii=False, indent=2, sort_keys=True))
