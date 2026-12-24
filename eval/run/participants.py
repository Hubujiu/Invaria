"""Provision isolated external participants. This harness neither invokes a model nor supplies an answer."""

import datetime as dt
from pathlib import Path
import json
import os
import shutil
import sys
from common import Client, SPEC, ROOTS, CLI, call, dump, materialize, locate
from pilot import setup

home = Path(os.environ['RUN']) / 'agent'


def seat(name, config):
    p = home / name
    p.mkdir(mode=0o700)
    dump(p / 'settings.json', config)
    shutil.copyfile(Path(__file__).with_name('tool.py'), p / 'tool.py')
    return p


def questions():
    row = next(r for r in ROOTS if r['repo'] == 'typicode/lowdb')
    for i, arm in enumerate(SPEC['agent']['order'], 1):
        name = f'p{i:02}'
        folder = home / ('source-' + name)
        if (home / name).exists():
            continue
        folder.mkdir()
        target = folder / 'repo'
        materialize(locate(row), row['rev'], target)
        conf = {
            'arm': arm,
            'target': str(target),
            'role': 'qa',
            'max': SPEC['agent']['budget']['toolCalls'],
            'rev': row['rev'],
            'case': SPEC['agent']['task'],
        }
        status = None
        if arm == 'A':
            exe = Path(os.environ['MAIN']) / 'compiler/cli.mjs'
            rc, output, status = call(exe, ['sync', '--root', target])
            assert not rc
            conf.update(cli=str(exe), generation=output['generationId'])
        if arm in ['B', 'C']:
            base = Path(os.environ['CORE' if arm == 'B' else 'WT'])
            conf['cli'] = str(base / 'src/cli.mjs')
        if arm == 'C':
            exe = base / 'src/index/cli.mjs'
            cache = folder / 'cache'
            rc, output, status = call(exe, ['sync', '--root', target, '--cache', cache])
            assert not rc
            conf.update(index=str(exe), cache=str(cache), snapshot=output['snapshot'])
        if arm == 'E':
            c = Client(target, folder / 'state')
            info = c.run('sync')
            status = c.trace[-1]
            conf.update(cli=str(CLI), state=str(c.state), view=info['view'])
        p = seat(name, conf)
        dump(
            p / 'setup.json',
            {'mode': arm, 'cost': status, 'case': SPEC['agent']['task'], 'source': row['rev']},
        )
        print(name, arm, flush=True)


def trial(case):
    folder = home / case
    root, policy, ref = setup(folder, case, dual=False)
    client = Client(root, folder / 'state', ref)
    sync = client.run('sync', '--policy', folder / 'trusted.json')
    first = client.run('check', code=1 if case == 'market' else 3)
    dump(folder / 'pre.json', {'sync': sync, 'check': first, 'trace': client.trace})
    for role in ['author', 'reviewer', 'reader']:
        conf = {
            'case': case,
            'arm': 'E',
            'cli': str(CLI),
            'target': str(root),
            'state': str(client.state),
            'ref': ref,
            'view': sync['view'],
            'role': role,
            'max': 32,
        }
        if role in ('author', 'reviewer'):
            conf['key'] = str(folder / (role + '.pem'))
        seat(case + '-' + role, conf)
    print(case, sync['view'])


def next_role(case, role):
    p = home / (case + '-' + role)
    conf = json.loads((p / 'settings.json').read_bytes())
    cli = Client(Path(conf['target']), Path(conf['state']), conf.get('ref'))
    info = cli.run(
        'status',
        '--view',
        json.loads(
            (
                home / (case + '-' + ('author' if role == 'reviewer' else 'reviewer')) / 'settings.json'
            ).read_bytes()
        )['view'],
    )
    claims = cli.run('claim', 'list', '--view', info['view'])
    assert len(claims['items']) == 1 and claims['items'][0]['active'] == (role == 'reader')
    conf.update(view=info['view'], reviewOpen=True)
    dump(p / 'settings.json', conf)
    print(case, role, info['view'])


def start(name):
    p = home / name
    f = json.loads((p / 'settings.json').read_bytes())
    stage = ('decision' if f.get('reviewOpen') else 'blind') if f['role'] == 'reviewer' else 'answer'
    t = dt.datetime.now(dt.timezone.utc)
    with (p / (stage + '.start')).open('x') as fp:
        json.dump(dict(start=t.strftime('%H:%M:%S'), epoch=t.timestamp()), fp)
    print(name, stage, f['arm'], t.strftime('%H:%M:%S'))


if __name__ == '__main__':
    cmd, *args = sys.argv[1:]
    if cmd == 'start':
        start(*args)
    elif cmd == 'qa':
        questions()
    elif cmd == 'case':
        trial(*args)
    elif cmd == 'next':
        next_role(*args)
    else:
        raise SystemExit('Expected qa, case, next or start')
