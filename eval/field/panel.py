"""Local operator for paired, independent CLI users. Keeps private signing material in RUN only."""

from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import Client, dump, git
from pilot import issue

HERE = Path(__file__).resolve().parent
LAB = Path(os.environ['RUN'])
PUBLIC = Path(os.environ['REPORT'])
TREES = {}
for line in (HERE / 'trees.txt').read_text().splitlines():
    name, commit, size = line.split()
    TREES[name] = (commit, int(size))

# Order fixed before any seat runs. Each program goes first twice.
ARMS = dict(
    zip(
        ('iris', 'pine', 'jade', 'birch', 'sage', 'ash', 'snow', 'fern'),
        [
            ('python-diskcache', 'stable'),
            ('python-diskcache', 'candidate'),
            ('bullmq', 'candidate'),
            ('bullmq', 'stable'),
            ('huey', 'candidate'),
            ('huey', 'stable'),
            ('django-oscar', 'stable'),
            ('django-oscar', 'candidate'),
        ],
        strict=True,
    )
)
roles = {
    'blind': 'reviewer',
    'leaf': 'author',
    'review': 'reviewer',
    'redo-leaf': 'author',
    'recheck': 'reviewer',
    'summary': 'author',
    'confirm': 'reviewer',
    'redo-summary': 'author',
    'reconfirm': 'reviewer',
    'read': 'reader',
}
RULES = '只追踪题面业务入口到第一次向专门负责该业务效果的本仓接口或字段发出请求。以该接口为效果目标，不把其内部进一步委托作为本题终点。区分实际委托和直接读写请求。只记录这条必要路径，所有跳使用同一 context，不扩展无关调用。'
READ = '仅以当前生效记录为依据。写出可独立理解的完整答案和两道追问的答案。给出用到的原子关系和组合摘要的完整 ID。资料不足应明确列出缺口，不能根据外部常识补全。'


def read(p):
    return json.loads(p.read_bytes())


def cli(state):
    return Client(state['root'], Path(state['db']), state['rev'], state['cli'])


def paths(arm):
    return LAB / 'participants' / arm, PUBLIC / 'panels' / arm


def build(arm):
    project, version = ARMS[arm]
    ref, _ = TREES[project]
    root = LAB / 'repos' / project
    label = read(PUBLIC / 'final-labels' / (project + '.json'))
    scope = label['via'].split('#')[0]
    # Simulated counterexample, not the upstream's policy. Select a different real source as owner.
    modules = git(root, 'ls-tree', '-r', '--name-only', ref).decode().splitlines()
    other = next(
        p
        for p in modules
        if p != scope
        and p.rpartition('/')[0] == scope.rpartition('/')[0]
        and p.endswith(('.py', '.ts'))
        and not p.endswith('__init__.py')
    )
    policy = dict(
        schema=4,
        domain=scope,
        modules=dict(feature=scope, storage=other),
        entities=dict(resource=dict(binding=label['to'], owner='storage')),
        rules=[dict(id='isolate', kind='ownerWrite', entity='resource')],
        questions=[],
    )
    initialize(arm, policy, LAB / version / 'src/cli.mjs')


def initialize(arm, policy, binary):
    project, _ = ARMS[arm]
    ref, count = TREES[project]
    root = LAB / 'repos' / project
    assert git(root, 'rev-parse', 'HEAD').decode().strip() == ref
    folder, out = paths(arm)
    folder.mkdir(parents=True, mode=0o700)
    policy = dict(
        policy,
        principals={k: issue(folder, k, r) for k, r in [('author', 'analyst'), ('reviewer', 'maintainer')]},
    )
    dump(folder / 'trusted.json', policy)
    dump(out / 'policy.json', policy)
    state = dict(root=str(root), rev=ref, cli=str(binary), db=str(folder / 'db'), tasks={})
    client = cli(state)
    sync = client.run('sync', '--policy', folder / 'trusted.json')
    assert sync['revision'] == ref and sync['files'] == count
    state['view'] = sync['view']
    dump(folder / 'state.json', state)
    dump(out / 'sync.json', dict(result=sync, cost=client.trace))
    dest = folder / 'blind'
    dest.mkdir(mode=0o700)
    with closing(client.open()) as db, closing(sqlite3.connect(dest / 'index.sqlite')) as shadow:
        db.backup(shadow)
    dump(folder / 'private-view.json', dict(state, db=str(dest)))
    snapshot(arm, 'initial')
    print(arm, count, sync['parsedFiles'], sync['symbols'], flush=True)


def snapshot(arm, step):
    folder, out = paths(arm)
    state = read(folder / 'state.json')
    c = cli(state)

    def run(*args):
        return c.run(*args, '--view', state['view'], code=None)

    data = dict(
        claims=run('claim', 'list', '--limit', 50),
        active=run('claim', 'list', '--active', '--brief', '--limit', 50),
        check=run('check'),
        graph=run('graph', '--kind', 'write'),
        calls=run('graph', '--kind', 'call'),
        effects=[],
    )
    if ARMS[arm][1] == 'candidate':
        data['knowledge'] = run('knowledge')
    for item in data['claims']['items']:
        if item['predicate'] == 'summary':
            data['effects'].append(
                run(
                    'effects',
                    item['subject'],
                    '--target',
                    item['target'],
                    '--context',
                    item['context'],
                    '--effect',
                    item['effect'],
                )
            )
    assert all(data[k]['view'] == state['view'] for k in ('claims', 'active', 'check', 'graph', 'calls'))
    assert not any('nextOffset' in data[k] for k in ('claims', 'active', 'graph', 'calls'))
    target = out / (step + '.json')
    if target.exists():
        assert read(target)['observed'] == data
    else:
        dump(target, dict(observed=data, cost=c.trace))
    return data


def launch(arm, step):
    folder, out = paths(arm)
    project, version = ARMS[arm]
    label = read(PUBLIC / 'final-labels' / (project + '.json'))
    role = roles[step]
    seat = folder / role
    seat.mkdir(mode=0o700, exist_ok=True)
    file = seat / 'seat.json'
    if file.exists():
        assert (seat / (read(file)['stage'] + '.json')).exists()
    assert not (seat / (step + '.json')).exists()
    lines = seat / 'calls.jsonl'
    session = folder / ('private-view.json' if step == 'blind' else 'state.json')
    claims = cli(read(session)).run('claim', 'list', '--limit', 50)['items']
    assigned = [r['id'] for r in claims if r['review'] == 'proposed']
    task = dict(
        question=label['question'], scope=READ if role == 'reader' else RULES, stage=step, fields=['answer']
    )
    if role == 'reader':
        task.update(probes=[p['ask'] for p in label['probes']], fields=['answer', 'first', 'second', 'ids'])
    if step == 'blind':
        assert not claims
    if role == 'reviewer' and step != 'blind':
        task['pending'] = assigned
    task['available'] = (
        ('knowledge' if role == 'reader' else 'review ID provides a pre-publication preview')
        if version == 'candidate'
        else 'claim list and effects'
        if role == 'reader'
        else 'claim show ID'
    )
    setup = dict(
        role=role,
        stage=step,
        assigned=assigned,
        task=task,
        session=str(session),
        key=None if role == 'reader' else str(folder / (role + '.pem')),
        first=len(lines.read_bytes().splitlines()) + 1 if lines.exists() else 1,
        start=time.time(),
    )
    shutil.copyfile(HERE / 'seat.py', seat / 'tool.py')
    dump(file, setup)
    print(arm, role, step, seat / 'tool.py', flush=True)


def advance(arm):
    folder, out = paths(arm)
    progress = folder / 'stages.json'
    stages = read(progress) if progress.exists() else []
    if not stages:
        for phase in ('blind', 'leaf'):
            launch(arm, phase)
        dump(progress, ['blind', 'leaf'])
        return
    for step in stages:
        role = roles[step]
        dest = out / 'seats' / role
        dest.mkdir(parents=True, exist_ok=True)
        seat = folder / role
        for name in [step + '.json', 'calls.jsonl', 'blocked.jsonl']:
            if name == 'blocked.jsonl' and not (seat / name).exists():
                continue
            shutil.copyfile(seat / name, dest / name)
    stage = stages[-1]
    data = snapshot(arm, stage)
    print(
        arm,
        stage,
        'claims',
        len(data['claims']['items']),
        'live',
        len(data['active']['items']),
        data['check']['truth'],
    )
    if stage == 'read':
        dump(out / 'stages.json', stages)
        return
    returned = any(
        r['review'] == 'returned' and r['id'] in read(folder / 'reviewer/seat.json')['assigned']
        for r in data['claims']['items']
    )
    if stage in ('review', 'confirm') and returned:
        phase = 'redo-leaf' if stage == 'review' else 'redo-summary'
    else:
        phase = {
            'leaf': 'review',
            'review': 'summary',
            'redo-leaf': 'recheck',
            'recheck': 'summary',
            'summary': 'confirm',
            'confirm': 'read',
            'redo-summary': 'reconfirm',
            'reconfirm': 'read',
        }[stage]
    launch(arm, phase)
    dump(progress, stages + [phase])


if __name__ == '__main__':
    for k in sys.argv[2:] or ARMS:
        {'build': build, 'advance': advance}[sys.argv[1]](k)
