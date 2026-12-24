"""Supplemental mechanism check. Simulate review changes only in isolated copies of two real trials."""

import json
import os
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory

CASES = {'lowdb': ('update', 'write', 'read'), 'stock': ('line', 'stock', 'quantity')}
REVIEWS = {'revoke': 'revoked', 'dispute': 'disputed'}


def read(file):
    return json.loads(file.read_bytes())


def check(before, rows, keys):
    start = before['claimList']
    call, write, independent = keys
    facts = {r['question']: r for r in start['items']}
    assert set(facts) == {*keys, 'effect'} and all(r['active'] for r in facts.values())
    assert facts['effect']['requires'] == [facts[call]['id'], facts[write]['id']]
    assert set(rows) == {k + '-' + r for k in facts for r in REVIEWS}
    for case, record in rows.items():
        key, change = case.split('-')
        lost = {key, 'effect'} if key in (call, write) else {key}
        old = facts[key]
        result = record['change']
        assert result['view'] != start['view'] and result['g'] == start['g']
        assert result['revision'] == start['revision'] and result['policyHash'] == start['policyHash']
        assert result['receipt']['ids'] == [old['id']] and result['review'] == REVIEWS[change]
        assert result['receipt']['signed']['action']['kind'] == change
        assert result['invalidated'] == len(lost) - 1 and record['oldView']['error']['code'] == 'VIEW_CHANGED'
        assert record['full']['view'] == result['view'] and record['full']['stale'] == 0
        for field in ['facts', 'report', 'check', 'effects']:
            assert record[field]['view'] == result['view']
        current = {f['question']: f for f in record['facts']['items']}
        assert {k for k, f in current.items() if f['active']} == facts.keys() - lost
        assert all(facts[k] == current[k] for k in facts.keys() - lost)
        assert current[key]['review'] == REVIEWS[change]
        if len(lost) == 2:
            assert current['effect']['reasons'] == ['claim:' + old['id'], change]
            assert current['effect']['applicability'] == 'stale'
        check = record['check']
        assert check['truth'] == ('UNKNOWN' if key == write else 'FALSE')
        assert record['code'] == (3 if key == write else 1)
        assert record['report']['check']['rules'] == check['rules']
        graph = record['report']['graph']
        assert graph['pathTruth'] == ('TRUE' if key == independent else 'UNKNOWN')
        expected = facts['effect']['requires'] if key == independent else []
        assert [e['claim'] for e in graph['edges']] == expected
        assert [f['path'] for f in record['effects']['items']] == ([expected] if expected else [])


def exercise(arm, start, folder):
    from perf import CLI, RUN, client, replay, load

    state = folder / 'base'
    replay(arm, state, CLI)
    session = load(RUN / (arm + '-reviewer') / 'copy.json')
    graph = start['summaries'][0]['export']['graph']
    query = ['--from', graph['from'], '--to', graph['to']]
    entry = next(x for x in start['active']['items'] if x['predicate'] == 'summary')
    effect = ['effects', entry['subject'], '--target', entry['target'], '--context', entry['context']]
    initial = start['active']['view']
    rows = {}
    for fact in start['active']['items']:
        for action in REVIEWS:
            label = fact['question'] + '-' + action
            db = shutil.copytree(state, folder / label)
            c = client(dict(session, db=str(db), cli=str(CLI)))
            result = c.run(
                'claim',
                action,
                fact['id'],
                '--reason',
                'SIMULATION in an isolated copy',
                '--request',
                'sim-' + label,
                '--key',
                RUN / arm / (arm + '-reviewer.pem'),
                '--expect-view',
                initial,
            )
            pinned = ['--view', result['view']]
            row = rows[label] = dict(
                change=result,
                oldView=c.run('claim', 'list', '--view', initial, code=2),
                facts=c.run('claim', 'list', '--limit', 50, *pinned),
                report=c.run('export', *query, *pinned),
                effects=c.run(*effect, *pinned),
                check=c.run('check', *pinned, code=None),
            )
            row['code'] = c.trace[-1]['exit']
            row['full'] = c.run('sync', '--full')
            assert row['report'] == c.run('export', *query, *pinned)
            assert row['facts'] == c.run('claim', 'list', '--limit', 50, *pinned)
            assert row['effects'] == c.run(*effect, *pinned)
            print(arm, label, row['code'], row['report']['graph']['pathTruth'], flush=True)
    return rows


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Enable assertions')
    root = Path(os.environ['REPORT'])
    for case, questions in CASES.items():
        first = read(root / 'observations' / case / (case + '-final.json'))
        target = root / 'supplement' / (case + '.json')
        if sys.argv[1:] == ['--simulate']:
            with TemporaryDirectory() as work:
                observed = exercise(case, first, Path(work))
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(observed, ensure_ascii=False, indent=2) + '\n')
        check(first, read(target), questions)
        print(case, '8 simulated decisions verified')
