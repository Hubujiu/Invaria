"""Replay the exact blocked registration in new isolated copies. Simulated operators only."""

import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from audit import REPORT, GROUPS, read_log, verify_quote
from lab import issue, load
from common import CLI, Client, materialize, sha

SRC = 'src/adapters/Memory.ts'
REV = GROUPS['lowdb']['rev']


def collect(root, request):
    work = root / 'copy'
    materialize(Path(os.environ['SAMPLES']) / 'lowdb', REV, work, worktree=True)
    policy = load(REPORT / 'discovery/observations/discovery/policy.json')
    policy['principals'] = {
        p: issue(root, p, r) for p, r in [('writer', 'analyst'), ('approver', 'maintainer')]
    }
    path = root / 'policy.json'
    path.write_text(json.dumps(policy))
    clients = [
        Client(work, root / k, None, exe)
        for k, exe in [('before', os.environ['READCLI']), ('after', CLI)]
    ]
    sync = [c.run('sync', '--policy', path) for c in clients]
    assert sync[0] == sync[1]
    view = sync[0]['view']

    def act(c, actor, op, *args, code=0):
        return c.run(
            *args, '--key', root / (actor + '.pem'), '--expect-view', view, '--request', op, code=code
        )

    prior, new = clients
    failure = act(prior, 'writer', 'open', *request, code=2)
    assert prior.run('status')['view'] == view
    opened = act(new, 'writer', 'open', *request)
    view = opened['view']
    key = opened['receipt']['key']
    task = new.run('task', 'show', key, '--view', view)
    (site,) = [s for s in task['sites'] if s['preview'] == 'this.#data = obj']
    selected = new.run('inspect', task['task']['target'], '--view', view)['symbol']
    claim = act(
        new,
        'writer',
        'direct',
        'claim',
        'propose',
        key,
        '--site',
        site['site'],
        '--condition',
        'SIMULATION inside the in-memory implementation',
        '--reason',
        'Assignment to the instance field only',
    )
    view = claim['view']
    (identifier,) = claim['receipt']['ids']
    active = []

    def observe():
        active.append(new.run('claim', 'list', '--active', '--view', view)['items'])

    observe()
    approved = act(
        new,
        'approver',
        'verify',
        'claim',
        'approve',
        identifier,
        '--reason',
        'SIMULATION for binding regression',
    )
    view = approved['view']
    observe()
    file = work / SRC
    edit = file.read_text().replace('  #data: T | null = null', '  #data: T | null = (null)', 1)
    file.write_text(edit)
    delta = new.run('sync', '--expect-view', view)
    view = delta['view']
    observe()
    return dict(
        simulated=True,
        policy=policy,
        sync=sync,
        priorError=failure,
        selected=selected,
        task=task,
        operations=[opened, claim, approved],
        active=active,
        delta=delta,
    )


def check(record, request, original_error):
    assert record['simulated'] and record['priorError'] == original_error
    assert original_error['error']['code'] == 'INVALID_POLICY'
    a, b = record['sync']
    assert a == b and a['files'] == 38
    task = record['task']
    assert task['to'] == request[request.index('--to') + 1] and task['to'].endswith('#Memory.#data')
    symbol = record['selected']
    assert (symbol['name'], symbol['owner'], symbol['id']) == (
        '#data',
        ['Memory'],
        task['task']['target'],
    )
    before, approved, after = record['active']
    (fact,) = approved
    assert not before and not after and record['delta']['stale'] == 1 and record['delta']['parsed'] == 1
    assert (
        fact['target'] == symbol['id'] and fact['review'] == 'confirmed' and fact['predicate'] == 'write'
    )
    raw = (REPORT / 'discovery/auxiliary' / (SRC + '.txt')).read_bytes()
    assert sha(raw) == load(REPORT / 'discovery/auxiliary/source.json')['sha256'][SRC]
    text = [verify_quote('lowdb', REV, e, lambda c, r, p: raw) for e in fact['evidence']]
    assert text[0] == 'this.#data = obj' and text[-1].startswith('#data:')
    print('Private field registration: invalid policy → exact binding. Active 0 → 1 → 0.')


def original():
    (r,) = [
        r
        for r in read_log(REPORT / 'discovery/seats/discovery-author')
        if r['exit'] and r['args'][:2] == ['task', 'open']
    ]
    return r


if __name__ == '__main__':
    group = 'qualification' if '--qualified' in sys.argv else 'discovery'
    p = REPORT / group / 'private-field.json'
    r = original()
    if '--collect' in sys.argv:
        with TemporaryDirectory() as tmp:
            record = collect(Path(tmp), r['args'])
            check(record, r['args'], json.loads(r['stderr']))
            with p.open('x') as dest:
                json.dump(record, dest, indent=2, ensure_ascii=False)
                dest.write('\n')
    else:
        check(load(p), r['args'], json.loads(r['stderr']))
