"""Same signed history, different task guidance. No new model or relabelling."""

import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from lab import RUN, CLI, client, load
from audit import REPORT, read_log
from common import dump, encoded, sha
from replay import mutations

# These are the registration and first inspection in the two original failures.
CASES = {'discovery': (10, 'call', 'exact'), 'west': (12, 'write', 'member')}


def inputs(name):
    number, predicate, relation = CASES[name]
    folder = REPORT / name
    logs = read_log(folder / 'seats' / (name + '-author'))
    opened, inspected = logs[number - 1 : number + 1]
    assert opened['args'][:2] == ['task', 'open'] and not opened['exit']
    receipt = json.loads(opened['stdout'])['receipt']
    q = receipt['signed']['action']['question']
    assert q['predicate'] == predicate and inspected['args'][:3] == ['task', 'show', q['id']]
    detail = json.loads(inspected['stdout'])
    assert detail['to'] == q['to'] and 'governance' not in detail
    return inspected, detail, folder / 'observations' / name


def collect(name, exe, work):
    inspected, original, folder = inputs(name)
    session = load(RUN / name / 'session.json')
    c = client(dict(session, cli=str(exe), db=str(work)))
    sync = c.run('sync', '--policy', RUN / name / 'policy.json')
    assert sync == load(folder / '0-sync.json')['result']
    view = sync['view']
    events, detail = [], None
    for r, expected, seat in mutations(name):
        assert r['view'] == view
        result = c.run(
            *r['args'],
            '--key',
            RUN / name / (seat + '.pem'),
            '--expect-view',
            view,
            '--request',
            seat + '-' + str(r['n']),
        )
        assert result == expected
        events.append(sha(encoded(result)))
        view = result['view']
        if view == inspected['view']:
            detail = c.run(*inspected['args'], '--view', view)
    final = load(folder / (name + '-final.json'))
    active = c.run('claim', 'list', '--active', '--brief', '--limit', 50, '--view', view)
    check = c.run('check', '--view', view, code=3)
    assert active == final['active'] and check == final['check']
    assert detail and {k: v for k, v in detail.items() if k != 'governance'} == original
    return dict(events=events, active=sha(encoded(active)), check=check, detail=detail)


def check(name, rows):
    _, original, folder = inputs(name)
    old, new = rows['original'], rows['candidate']
    assert old['detail'] == original
    policy = load(folder / 'policy.json')
    (rule,) = policy['rules']
    resource = policy['entities'][rule['entity']]
    assert rule['kind'] == 'ownerWrite'
    hint = new['detail']['governance']
    assert {k: v for k, v in new['detail'].items() if k != 'governance'} == original
    assert hint['rules'] == [rule['id']] and hint['total'] == 1 and hint['predicate'] == 'write'
    assert hint['resources'] == [dict(rule=rule['id'], relation=CASES[name][2], **resource)]
    assert hint['note']
    final = load(folder / (name + '-final.json'))
    (pair,) = load(folder / 'replay.json')
    assert old['events'] == new['events'] == pair['full']['events'] == pair['incremental']['events']
    assert old['active'] == new['active'] == sha(encoded(final['active']))
    assert old['check'] == new['check'] == final['check'] and old['check']['truth'] == 'UNKNOWN'
    print(name, original['to'], '→', resource['binding'], len(old['events']), 'unchanged actions, UNKNOWN')


if __name__ == '__main__':
    path = REPORT / 'qualification/guidance.json'
    if '--collect' in sys.argv:
        versions = dict(original=os.environ['READCLI'], candidate=CLI)
        with TemporaryDirectory() as tmp:
            data = {
                n: {k: collect(n, exe, Path(tmp) / n / k) for k, exe in versions.items()} for n in CASES
            }
        for case in CASES:
            check(case, data[case])
        assert not path.exists()
        dump(path, data)
    else:
        data = load(path)
        assert data.keys() == CASES.keys()
        for case in CASES:
            check(case, data[case])
