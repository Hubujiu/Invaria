"""Prepare and advance a local, fixed-revision public evaluation. Does not start a model."""

from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import CLI, Client, dump, git, listing, sha
from pilot import issue
from frozen.score import GATES, PANEL

HERE = Path(__file__).resolve().parent
RUN = Path(os.environ['RUN']) / 'agent'
OUT = Path(os.environ['REPORT']) / 'observations'
GROUPS = PANEL['tasks']
HIST = PANEL['history']
EXTRA = {'stockAgain': ('stock', 'stock'), 'jsonAgain': ('jsonB', 'setting')}
PHASES = {
    'blind': 'reviewer',
    'leaf': 'author',
    'review': 'reviewer',
    'summary': 'author',
    'confirm': 'reviewer',
    'read': 'reader',
}


def load(path):
    return json.loads(path.read_bytes())


def base(arm):
    return EXTRA[arm][0] if arm in EXTRA else arm


def client(session):
    return Client(session['root'], Path(session['db']), session['rev'], session['cli'])


def enter(arm, idx):
    folder = RUN / arm
    session = load(folder / 'session.json')
    assert idx == session['step'] + 1
    group = GROUPS[arm]
    if group['repo'] == 'saleor/saleor':
        session['rev'] = HIST[idx]
    else:
        assert idx == 0
        session['rev'] = group['rev']
    c = client(session)
    args = ['--policy', folder / 'policy.json'] if not idx else ['--expect-view', session['view']]
    result = c.run('sync', *args)
    assert result['revision'] == session['rev']
    assert result['files'] == len(listing(c.root, c.ref))
    if idx:
        assert git(c.root, 'rev-parse', HIST[idx] + '^{commit}').decode().strip() == HIST[idx]
    session.update(view=result['view'], step=idx)
    dump(folder / 'session.json', session)
    dump(OUT / arm / f'{idx}-sync.json', dict(result=result, cost=c.trace))
    print(
        arm, idx, result['files'], 'files,', result['parsed'], 'parsed,', result['stale'], 'stale', flush=True
    )
    snapshot(arm, str(idx) + '-initial')


def build(arm):
    g = GROUPS[arm]
    saleor = g['repo'] == 'saleor/saleor'
    root = Path(os.environ['SALEOR']) if saleor else Path(os.environ['SAMPLES']) / arm
    for f in g['excerpts']:
        assert sha(git(root, 'show', g['rev'] + ':' + f['file'])) == f['sha256']
    if saleor:
        for i in (1, 2):
            assert git(root, 'rev-parse', HIST[i] + '^1').decode().strip() == HIST[i - 1]
    folder = RUN / arm
    folder.mkdir(parents=True, mode=0o700)
    names = [arm, *(k for k in EXTRA if base(k) == arm)]
    people = {
        k + '-' + name: issue(folder, k + '-' + name, role)
        for k in names
        for name, role in [('author', 'analyst'), ('reviewer', 'maintainer')]
    }
    policy = dict(schema=4, questions=g['questions'], principals=people, review={'protected': 1})
    if arm in ('lowdb', 'stock'):
        # Exercise a deliberately restrictive, hypothetical ownership rule. It is
        # not a governance policy endorsed by the evaluated upstream project.
        q = next(q for q in g['questions'] if q['predicate'] == 'write')
        subject = q['from'].split('#')[0]
        owner = 'src/adapters' if arm == 'lowdb' else q['to'].split('#')[0]
        policy.update(
            domain=subject,
            modules=dict(client=subject, storage=owner),
            entities=dict(resource=dict(binding=q['to'], owner='storage')),
            rules=[dict(id='ownerOnly', kind='ownerWrite', entity='resource')],
        )
    dump(folder / 'policy.json', policy)
    dump(OUT / arm / 'policy.json', policy)
    dump(folder / 'session.json', dict(cli=str(CLI), root=str(root), db=str(folder / 'db'), step=-1))
    enter(arm, 0)
    if arm == 'jsonB':
        enter(arm, 1)


def snapshot(arm, name):
    folder = RUN / base(arm)
    session = load(folder / 'session.json')
    c = client(session)
    view = session['view']
    result = {}
    for field, args in {
        'claimList': ['claim', 'list', '--limit', 50],
        'active': ['claim', 'list', '--active', '--brief', '--limit', 50],
        'coverage': ['coverage'],
        'check': ['check'],
        'abstained': ['queue', '--status', 'abstained', '--limit', 50],
        'writes': ['graph', '--kind', 'write', '--limit', 50],
    }.items():
        data = c.run(*args, '--view', view, code=None)
        code = {'UNKNOWN': 3, 'TRUE': 0, 'FALSE': 1}.get(data.get('truth'), 0)
        assert code == c.trace[-1]['exit'] and data['view'] == view and data['revision'] == session['rev']
        result[field] = data
    result['summaries'] = []
    for item in result['claimList']['items']:
        if item['predicate'] != 'summary':
            continue
        effects = c.run(
            'effects',
            item['subject'],
            '--target',
            item['target'],
            '--context',
            item['context'],
            '--effect',
            item['effect'],
            '--view',
            view,
        )
        graph = c.run(
            'export',
            '--from',
            item['subject'],
            '--to',
            item['target'],
            '--context',
            item['context'],
            '--view',
            view,
        )
        assert (
            effects['view'] == graph['view'] == view and graph['check']['truth'] == result['check']['truth']
        )
        result['summaries'].append(dict(effects=effects, export=graph))
    out = OUT / base(arm) / (name + '.json')
    assert not out.exists()
    dump(out, dict(**result, trace=c.trace))
    print(arm, name, result['check']['truth'], 'active', len(result['active']['items']), flush=True)


def start(arm, phase, *, discovery=False):
    case = base(arm)
    folder = RUN / case
    role = PHASES[phase]
    name = arm + '-' + role
    seat = RUN / name
    seat.mkdir(mode=0o700, exist_ok=True, parents=True)
    settings = seat / 'seat.json'
    old = load(settings) if settings.exists() else None
    if old:
        assert (seat / (old['stage'] + '.json')).exists()
    assert not (seat / (phase + '.json')).exists()
    previous = {'leaf': None, 'review': 'leaf', 'summary': 'review', 'confirm': 'summary'}
    group = GROUPS[case]
    questions = group['questions']
    if arm in EXTRA:
        questions = [q for q in questions if q['id'] == EXTRA[arm][1]]
    if phase == 'read':
        previous['read'] = 'confirm' if discovery or any(q['predicate'] == 'summary' for q in questions) else 'review'
    for dependency in (['blind'] if phase == 'review' else []) + [previous.get(phase)]:
        if dependency:
            assert (RUN / (arm + '-' + PHASES[dependency]) / (dependency + '.json')).is_file()
    if phase == 'leaf':
        assert (RUN / (arm + '-reviewer') / 'blind.json').is_file() or (
            RUN / (arm + '-reviewer') / 'seat.json'
        ).is_file()
    if not discovery and phase in ('leaf', 'review', 'summary', 'confirm'):
        questions = [
            q for q in questions if (phase in ('summary', 'confirm')) == (q['predicate'] == 'summary')
        ]
    assert questions
    session_path = folder / 'session.json'
    session = load(session_path)
    expected = HIST[1] if arm in EXTRA else group['rev']
    assert session['rev'] == expected
    if phase == 'blind':
        # Seal a source-only copy before an analyst can submit to the live view.
        isolated = seat / 'blind-db'
        isolated.mkdir(mode=0o700)
        with (
            closing(client(session).open()) as db,
            closing(sqlite3.connect(isolated / 'index.sqlite')) as new,
        ):
            db.backup(new)
        session_path = seat / 'copy.json'
        dump(session_path, dict(session, db=str(isolated)))
    allowed = []
    if phase in ('review', 'confirm'):
        rows = client(session).run('claim', 'list', '--limit', 50, '--view', session['view'])['items']
        allowed = [
            f['id']
            for f in rows
            if f['review'] == 'proposed'
            and f['applicability'] == 'current'
            and (f['origin'] == 'agent' if discovery else f['question'] in {q['id'] for q in questions})
        ]
    shutil.copyfile(HERE / 'tool.py', seat / 'tool.py')
    prompt = dict(
        repository=group['repo'], revision=session['rev'], overview=group['question'], questions=questions
    )
    log = seat / 'traffic.jsonl'
    n = len(log.read_text().splitlines()) if log.exists() else 0
    budget = GATES['budgets']['renewal' if arm in EXTRA else role]
    dump(
        settings,
        dict(
            stage=phase,
            discovery=discovery,
            assignment=prompt,
            role=role,
            since=n,
            session=str(session_path),
            key=str(folder / (name + '.pem')) if role != 'reader' else None,
            allowedClaims=allowed,
            max=budget,
            start=time.time(),
        ),
    )
    print('python3', seat / 'tool.py', '--assignment', phase, 'budget remaining', budget - n, flush=True)


if __name__ == '__main__':
    action, *names = sys.argv[1:]
    if action == 'build':
        for name in names or list(GROUPS):
            build(name)
    elif action == 'step':
        enter(names[0], int(names[1]))
    elif action == 'snapshot':
        snapshot(*names)
    elif action == 'start':
        start(*names)
    else:
        raise ValueError(action)
