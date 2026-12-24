"""Supplementary test. Re-open the changed lowdb version and review a fresh witness."""

from pathlib import Path
import json
import shutil
import sys
from common import Client, dump
from participants import home, seat

case = 'renewal'
changed = home / 'lowdb-revisit'
target = home / case


def begin():
    f = json.loads((changed / 'settings.json').read_bytes())
    target.mkdir(mode=0o700)
    shutil.copytree(f['state'], target / 'state')
    for role in ('reviewer', 'author'):
        seat(
            case + '-' + role,
            {
                **f,
                'state': str(target / 'state'),
                'prefix': 'renew-',
                'role': role,
                'reviewOpen': False,
                'key': str(home / 'lowdb' / (role + '.pem')),
                'max': 18,
            },
        )


def verify(phase, out):
    reviewer = home / 'renewal-reviewer' / 'settings.json'
    r = json.loads(reviewer.read_bytes())
    c = Client(Path(r['target']), Path(r['state']), r['ref'])
    check = c.run('check', code=3 if phase == 'proposal' else 1)
    graph = c.run('graph')
    claims = c.run('claim', 'list')
    old, new = sorted(claims['items'], key=lambda x: x['applicability'], reverse=True)
    assert old['applicability'] == 'stale' and not old['active']
    assert new['applicability'] == 'current' and new['active'] == (phase == 'review')
    writes = [e['claim'] for e in graph['edges'] if e['kind'] == 'write']
    if phase == 'proposal':
        assert new['review'] == 'proposed' and writes == []
        dump(reviewer, {**r, 'reviewOpen': True, 'view': check['view']})
    else:
        assert new['review'] == 'confirmed' and writes == [new['id']]
        assert check['rules'][0]['witnesses'][0]['claim'] == new['id']
    assert graph['view'] == claims['view'] == check['view']
    detail = c.run('claim', 'show', new['id'])
    dump(
        out / ('renewal-' + phase + '.json'),
        dict(check=check, graph=graph, claims=claims, detail=detail, trace=c.trace),
    )
    print(phase, check['view'], check['truth'], new['id'])


if __name__ == '__main__':
    phase = sys.argv[1]
    if phase == 'begin':
        begin()
    else:
        assert phase in ('proposal', 'review')
        verify(phase, Path(sys.argv[2]))
