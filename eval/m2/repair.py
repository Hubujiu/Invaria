"""Follow the original analysts through one correction on copies. Does not run a model."""

from contextlib import closing
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

import lab
import audit
from lab import RUN, dump, load, client, GATES, HERE
from discovery import ALLOCATION, QUALIFY, allocation_labels

PARENT = lab.OUT.parent
ROOT = PARENT / 'repair'
LAB = RUN / 'repair'
lab.RUN, lab.OUT = LAB, ROOT / 'observations'
PHASES = {
    'withdraw': 'reviewer',
    'leaf': 'author',
    'review': 'reviewer',
    'summary': 'author',
    'confirm': 'reviewer',
    'read': 'reader',
}


def copy(name, dest):
    session = load(RUN / name / 'session.json')
    dest.mkdir(mode=0o700, parents=True)
    with closing(client(session).open()) as db, closing(sqlite3.connect(dest / 'index.sqlite')) as backup:
        db.backup(backup)
    assert (
        session['view']
        == load(PARENT / name / 'observations' / name / (name + '-final.json'))['active']['view']
    )
    return dict(session, db=str(dest))


def build(name):
    session = copy(name, LAB / name / 'db')
    dump(LAB / name / 'session.json', session)
    dest = lab.OUT / name
    dest.mkdir(parents=True)
    shutil.copyfile(PARENT / name / 'observations' / name / 'policy.json', dest / 'policy.json')
    lab.snapshot(name, 'initial')


def assignment(name, role):
    data = load(PARENT / name / 'seats' / (name + '-reader') / 'read.json')['assignment']
    assert data['overview'] == ALLOCATION
    if role != 'reader':
        data['feedback'] = load(PARENT / name / 'judgment.json')['reason']
    return data


def start(name, stage):
    role = PHASES[stage]
    label = name + '-' + role
    seat = LAB / label
    seat.mkdir(mode=0o700, parents=True, exist_ok=True)
    assert not (seat / (stage + '.json')).exists()
    previous = list(PHASES).index(stage) - 1
    if previous >= 0:
        prior = list(PHASES)[previous]
        assert (LAB / (name + '-' + PHASES[prior]) / (prior + '.json')).is_file()
        lab.snapshot(name, prior)
    path = LAB / name / 'session.json'
    session = load(path)
    facts = client(session).run('claim', 'list', '--view', session['view'])['items']
    votes = [
        r['id']
        for r in facts
        if (
            r['active'] and r['predicate'] != 'summary'
            if stage == 'withdraw'
            else r['review'] == 'proposed'
        )
    ]
    tasks = [
        r['question']
        for r in facts
        if (
            r['review'] == 'revoked'
            if stage == 'leaf'
            else r['predicate'] == 'summary' and r['applicability'] == 'stale'
        )
    ]
    shutil.copyfile(HERE / 'tool.py', seat / 'tool.py')
    used = len(audit.read_log(seat)) if (seat / 'traffic.jsonl').exists() else 0
    settings = dict(
        stage=stage,
        role=role,
        repair=True,
        discovery=True,
        assignment=assignment(name, role),
        session=str(path),
        key=str(RUN / name / (label + '.pem')) if role != 'reader' else None,
        allowedClaims=votes,
        allowedTasks=tasks,
        max=GATES['budgets'][role],
        since=used,
        start=time.time(),
    )
    dump(seat / 'seat.json', settings)
    print(seat / 'tool.py', stage, settings['max'] - used, flush=True)


def archive(name, collect, tmp):
    audit.REPORT, audit.RUN = (ROOT, LAB) if collect else (tmp, ROOT / 'seats')
    answers, roles, history = {}, {}, []
    for role in ('author', 'reviewer', 'reader'):
        seat = name + '-' + role
        folder = audit.RUN / seat
        phases = [k for k, v in PHASES.items() if v == role]
        data, roles[role] = audit.archive(name, role, phases, dict.fromkeys(phases, ['path']))
        answers.update({k: v['path'] for k, v in data.items()})
        denied = folder / 'blocked.jsonl'
        if denied.exists() and collect:
            shutil.copyfile(denied, ROOT / 'seats' / seat / denied.name)
        roles[role]['blocked'] = len(denied.read_text().splitlines()) if denied.exists() else 0
        for p in phases:
            assert load(folder / (p + '.json'))['assignment'] == assignment(name, role)
        for row in audit.read_log(folder):
            if role == 'reader':
                args = row['args']
                assert args[0] in ('effects', 'export', 'graph', 'guide') or (
                    args[:2] == ['claim', 'list'] and '--active' in args
                )
            history.append((row, seat))
    history.sort(key=lambda t: (list(PHASES).index(t[0]['stage']), t[0]['n']))
    times = [load(audit.RUN / (name + '-' + role) / (p + '.json')) for p, role in PHASES.items()]
    assert all(a['end'] <= b['start'] for a, b in zip(times, times[1:]))
    return answers, roles, history


def replay_history(name, history, tmp):
    import replay

    session = copy(name, tmp / 'db')
    c = client(session)
    view = session['view']
    snapshots = {}
    for step in PHASES:
        for r, seat in history:
            if r['stage'] != step:
                continue
            assert r['view'] == view
            args = r['args']
            action = ' '.join(args[:2])
            if action not in (
                'claim propose',
                'claim approve',
                'claim revoke',
                'claim reject',
                'claim return',
            ):
                continue
            value = c.run(
                *args,
                '--key',
                RUN / name / (seat + '.pem'),
                '--expect-view',
                view,
                '--request',
                'repair-' + seat + '-' + str(r['n']),
                code=r['exit'],
            )
            assert value == json.loads(r['stderr'] if r['exit'] else r['stdout'])
            if not r['exit']:
                view = value['view']
        snapshots[step] = replay.compare(c, name, view, step)
    result = c.run('sync', '--full', '--expect-view', view)
    assert result['view'] == view and not result['stale']
    snapshots['full'] = replay.compare(c, name, view, 'read')
    assert snapshots['read'] == snapshots['full']
    dump(lab.OUT / name / 'replay.json', snapshots)


def check(name, tmp):
    from check_evidence import checked_claims, documents

    answers, roles, history = archive(name, False, tmp)
    ref = documents(PARENT, False)
    path = lab.OUT / name
    source = PARENT / name / 'observations' / name
    assert load(source / 'policy.json') == load(path / 'policy.json')

    before = load(source / (name + '-final.json'))
    first = load(path / 'initial.json')
    assert all(first[k] == before[k] for k in before if k != 'trace')
    original = checked_claims(first)
    initial = {f['predicate']: f for f in original.values()}
    assert len(initial) == len(original)
    previous = original
    view = first['active']['view']
    signed, states, submitted = 0, {}, {}
    withdrawn = set()
    for step in PHASES:
        snapshot = load(path / (step + '.json'))
        claims = checked_claims(snapshot)
        for row, seat in history:
            if row['stage'] != step:
                continue
            assert row['view'] == view
            if row['exit'] or row['args'][0] == 'guide':
                continue
            body = json.loads(row['stdout'])
            if 'receipt' not in body:
                assert body['view'] == view
                continue
            receipt = body['receipt']
            act = receipt['signed']['action']
            signed += 1
            assert not body['replayed'] and act['view'] == view
            view = body['view']
            if act['kind'] == 'submit':
                (key,) = receipt['ids']
                (item,) = act['batch']
                assert key not in original and key not in submitted
                claim = claims[key]
                assert step in ('leaf', 'summary') and claim['author'] == seat == receipt['signed']['actor']
                assert all(claim[k] == v for k, v in item.items())
                assert claim['question'] == act['proposal']['id']
                submitted[key] = claim['predicate']
            else:
                key = act['id']
                assert claims[key]['reviewer'] == seat == receipt['signed']['actor']
                if act['kind'] == 'revoke':
                    assert step == 'withdraw' and key in original and claims[key]['review'] == 'revoked'
                    withdrawn.add(original[key]['predicate'])
                else:
                    assert key in submitted and step in ('review', 'confirm')
                    assert (
                        claims[key]['review']
                        == {'approve': 'confirmed', 'return': 'returned', 'reject': 'rejected'}[act['kind']]
                    )
        assert snapshot['active']['view'] == view
        assert claims.keys() == original.keys() | submitted.keys()
        mutable = {'active', 'applicability', 'evidenceStatus', 'reasons', 'review', 'reviewer'}
        for key, old in previous.items():
            assert all(claims[key][k] == v for k, v in old.items() if k not in mutable)
            if old['applicability'] == 'stale' or old['review'] == 'revoked':
                assert claims[key] == old
        if step == 'read':
            assert claims == previous
        previous = claims
        active = {r['predicate']: r for r in claims.values() if r['active']}
        assert len(active) == len(snapshot['active']['items']), (
            'duplicate active relation in the correction trial'
        )
        assert (
            snapshot['trace'][3]['exit']
            == {'FALSE': 1, 'UNKNOWN': 3, 'TRUE': 0}[snapshot['check']['truth']]
        )
        states[step] = [snapshot['check']['truth'], len(active)]
        for entry in snapshot['summaries']:
            assert entry['export']['graph']['pathTruth'] == ('TRUE' if 'summary' in active else 'UNKNOWN')
            assert [v['id'] for v in entry['effects']['items']] == (
                [active['summary']['id']] if 'summary' in active else []
            )
        witnesses = [r['claim'] for r in snapshot['check']['rules'][0]['witnesses']]
        assert witnesses == ([active['write']['id']] if 'write' in active else [])
    leaves = {'call'} if name == 'north' else {'call', 'write'}
    reset = ['FALSE', 1] if name == 'north' else ['UNKNOWN', 0]
    expected = [reset, reset, ['FALSE', 2], ['FALSE', 2], ['FALSE', 3], ['FALSE', 3]]
    ready = list(states.values()) == expected and withdrawn == leaves
    labels = allocation_labels()
    entries = []
    for pred, r in active.items():
        prev = initial[pred]
        assert all(
            r[k] == prev[k]
            for k in ('predicate', 'evidence', 'from', 'to', 'question', 'context', 'site', 'task')
        )
        assert r['review'] == 'confirmed' and r['author'] != r['reviewer']
        assert r['evidenceStatus'] == 'valid'
        ready &= r['id'] in answers['read']
        excerpts = [audit.verify_quote('stock', lab.HIST[0], e, ref) for e in r['evidence']]
        entries.append(
            dict(
                predicate=pred,
                excerpts=excerpts,
                line=r['evidence'][0]['span'][0],
                **{k: r[k] for k in ('id', 'condition', 'reason', 'unknowns', 'requires', 'from', 'to')},
            )
        )
    if ready:
        for pred, old in initial.items():
            saved = claims[old['id']]
            assert saved['reason'] == old['reason'] and saved['condition'] == old['condition']
            if pred == 'summary':
                assert saved['applicability'] == 'stale'
            elif pred in withdrawn:
                assert saved['review'] == 'revoked'
            else:
                assert saved == old
            if pred in withdrawn | {'summary'}:
                assert old['id'] not in answers['read'] and old['id'] != active[pred]['id']
        assert active['summary']['requires'] == [active[p]['id'] for p in ('call', 'write')]
    result = dict(
        states=states,
        signatures=signed,
        roles=roles,
        structure=bool(ready),
        withinBudget=all(r['timely'] for r in roles.values()),
    )
    panel = dict(question=ALLOCATION, references=labels, facts=entries, reader=answers['read'])
    return result, panel


def process(name, op):
    with TemporaryDirectory() as td:
        tmp = Path(td)
        if op == 'capture':
            lab.snapshot(name, 'read')
            _, _, history = archive(name, True, tmp)
            replay_history(name, history, tmp)
        result, panel = check(name, tmp)
    artifact = ROOT / (name + '-panel.json')
    if op == 'capture':
        assert not artifact.exists()
        dump(artifact, panel)
    assert load(artifact) == panel
    hashes = load(lab.OUT / name / 'replay.json')
    assert hashes['read'] == hashes['full'] == hashes['confirm']
    signed = load(ROOT / 'traffic.json') if op == 'check' else None
    if signed:
        seats = [signed[name + '-' + k] for k in result['roles']]
        result['totals'] = {
            k: sum(r[k] for r in seats)
            for k in ('calls', 'errors', 'argumentTokens', 'outputTokens', 'signatures')
        }
        assert result['totals']['signatures'] == result['signatures']
        result['vote'] = load(ROOT / (name + '-judgment.json'))
        result['pass'] = (
            result['structure']
            and result['withinBudget']
            and all(result['vote'][k] is True for k in ('facts', 'reader'))
        )
    return result


if __name__ == '__main__':
    if sys.argv[1:] == ['check']:
        subprocess.run(
            ['node', HERE / 'traffic.mjs', ROOT, '--verify-only', '--repair'], check=True, stdout=sys.stderr
        )
        print(
            json.dumps(
                {k: process(k, 'check') for k in QUALIFY}, ensure_ascii=False, indent=2, sort_keys=True
            )
        )
    else:
        _, name, operation = sys.argv
        assert name in QUALIFY
        if operation == 'build':
            build(name)
        elif operation in PHASES:
            start(name, operation)
        elif operation == 'capture':
            print(process(name, operation))
        else:
            raise ValueError(operation)
