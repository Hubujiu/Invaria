"""Unseeded trials. See discovery.md, recovery.md and qualification/README.md."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

QUESTION = '调用异步 Low.update 后，是否一定执行适配器写入，并且一定落盘？给出可以确认的最强结论、成立条件、逐跳位置与未知。'
ARM = 'discovery'
CASE = 'lowdb'
OTHER = '从订单扣减入口 decrease_stock 看，库存数量何时会被成批提交给持久化接口，能否保证最终落库？请解释会阻止执行的分支、空集合和内存扣减。给出逐跳位置、条件和未知。只登记通向这次批量请求的必要关系。'
ALLOCATION = '调用 decrease_allocations 释放订单占用时，何时向库存的已分配数量发出批量写请求？未能完全释放的异常发生在请求前还是后？说明前置条件、异常处理、空集合及最终提交的边界。只登记通向这次库存批量请求的必要关系。'
QUALIFY = ('north', 'south')
STAGES = dict(author=['leaf', 'summary'], reviewer=['blind', 'review', 'confirm'], reader=['read'])


def allocation_labels(flow=False):
    folder = Path(__file__).resolve().parent / 'qualification'
    labels = {}
    for name in ['a', 'b']:
        refs = json.loads((folder / (name + '.json')).read_bytes())
        if flow:
            refs['flow'] = dict(
                refs['write'],
                lines=[403],
                required='在正释放量分支准备库存对象的扣减表达式。',
                forbidden='不能把赋值当作批量写请求。',
            )
        for pred, ref in refs.items():
            question = dict(predicate=pred, **{k: ref[k] for k in ['from', 'to']})
            item = labels.setdefault(pred, dict(question=question))
            assert item['question'] == question
            item[name] = ref
    assert all(v['a']['lines'] == v['b']['lines'] for v in labels.values())
    return labels


def original_policy(parent):
    import lab

    data = lab.load(parent / 'observations' / CASE / 'policy.json')
    if ARM in QUALIFY:
        data['entities']['resource']['binding'] = allocation_labels()['write']['question']['to']
    return data


def build(parent):
    import lab

    folder = lab.RUN / ARM
    folder.mkdir(mode=0o700, parents=True)
    policy = original_policy(parent)
    people = {
        ARM + '-' + name: lab.issue(folder, ARM + '-' + name, role)
        for name, role in [('author', 'analyst'), ('reviewer', 'maintainer')]
    }
    policy.update(questions=[], principals=people)
    lab.dump(folder / 'policy.json', policy)
    lab.dump(lab.OUT / ARM / 'policy.json', policy)
    repo = Path(os.environ['SALEOR']) if CASE == 'stock' else Path(os.environ['SAMPLES']) / CASE
    lab.dump(
        folder / 'session.json', dict(cli=str(lab.CLI), root=str(repo), db=str(folder / 'db'), step=-1)
    )
    lab.enter(ARM, 0)


def seats():
    import audit

    answers, roles = {}, {}
    for role, phases in STAGES.items():
        data, roles[role] = audit.archive(ARM, role, phases, dict.fromkeys(phases, ['path']))
        answers.update({k: v['path'] for k, v in data.items()})
    return answers, roles


def capture(root):
    import lab
    from replay import replay

    seats()
    for role in STAGES:
        name = ARM + '-' + role
        denied = lab.RUN / name / 'blocked.jsonl'
        if denied.exists():
            (root / 'seats' / name / denied.name).write_bytes(denied.read_bytes())
    with TemporaryDirectory() as work:
        replay(ARM, Path(work), single=True)
    result = subprocess.check_output(['node', lab.HERE / 'traffic.mjs', root])
    (root / 'traffic.json').write_bytes(result)


def check(root, temp, *, create_panel=False):
    import audit
    import lab
    from check_evidence import checked_claims, documents, wire
    from frozen.score import A, B, QUESTIONS

    load = lab.load
    subprocess.run(['node', lab.HERE / 'traffic.mjs', root, '--verify-only'], check=True, stdout=sys.stderr)
    # Recheck role budgets and phase times in a scratch directory.
    audit.RUN, audit.REPORT = root / 'seats', temp
    answers, roles = seats()
    phases, views, blocked = {}, {}, 0
    for role, stages in STAGES.items():
        seat = audit.RUN / (ARM + '-' + role)
        for stage in stages:
            obj = phases[stage] = load(seat / (stage + '.json'))
            assert obj['assignment']['overview'] == QUESTION
            assert obj['assignment']['questions'] == [{'id': 'path', 'question': QUESTION}]
        if (seat / 'blocked.jsonl').exists():
            for line in (seat / 'blocked.jsonl').read_text().splitlines():
                event = json.loads(line)
                phase = phases[event['stage']]
                assert event['stage'] in stages and phase['start'] <= event['at'] <= phase['end']
                blocked += 1
        logs = audit.read_log(seat)
        if CASE == 'stock' and role == 'author':
            assert [v.lower() for v in logs[0]['args']] == ['guide', 'evidence']
        for r in logs:
            args = r['args']
            assert args[0] not in ('queue', 'coverage', 'status')
            if not r['exit'] and args[0] != 'guide':
                views[r['stage']] = json.loads(r['stdout'])['view']
            if role == 'reader':
                assert args[0] in ('guide', 'effects', 'graph', 'export') or (
                    args[:2] == ['claim', 'list'] and '--active' in args
                )
            else:
                assert r['args'][0] not in ('effects', 'graph', 'export')
    order = ['review', 'summary', 'confirm', 'read']
    assert max(phases[k]['end'] for k in ['blind', 'leaf']) <= phases['review']['start']
    assert all(phases[a]['end'] <= phases[b]['start'] for a, b in zip(order, order[1:]))
    folder = root / 'observations' / ARM
    policy = load(folder / 'policy.json')
    original = original_policy(root.parent)
    assert not policy['questions'] and policy['principals'] != original['principals']
    assert policy == dict(original, questions=[], principals=policy['principals'])
    src = documents(root.parent, False)
    rev = lab.GROUPS[CASE]['rev']
    assert (
        load(folder / '0-sync.json')['result']['files']
        == load(root.parent / 'observations' / CASE / '0-sync.json')['result']['files']
    )
    opened = {}
    n, signatures = wire(root, ARM, ARM, opened=opened)
    (pair,) = load(folder / 'replay.json')
    assert pair['incremental'] == pair['full'] and pair['rev'] == rev and pair['noopParsed'] == 0
    assert sum(role['calls'] for role in roles.values()) == n
    traffic = load(root / 'traffic.json')
    totals = {
        key: sum(v[key] for v in traffic.values())
        for key in ('calls', 'signatures', 'errors', 'argumentTokens', 'outputTokens')
    }
    assert (totals['calls'], totals['signatures']) == (n, signatures)
    expected = {
        '0-initial': ('UNKNOWN', 0),
        'pending': ('UNKNOWN', 0),
        'leaves': ('FALSE', 2),
        'pending-summary': ('FALSE', 2),
        ARM + '-final': ('FALSE', 3),
    }
    states = {}
    for name, stage in zip(expected, ['blind', 'leaf', 'review', 'summary', 'confirm'], strict=True):
        snapshot = load(folder / (name + '.json'))
        checked_claims(snapshot)
        report = snapshot['check']
        assert report['revision'] == rev and report['view'] == views[stage]
        assert views[stage] == snapshot['active']['view'] == snapshot['coverage']['view']
        assert snapshot['trace'][3]['exit'] == {'FALSE': 1, 'UNKNOWN': 3, 'TRUE': 0}[report['truth']]
        assert snapshot['coverage']['semantics']['completion'] == 'open'
        states[name] = (report['truth'], len(snapshot['active']['items']))
    final = snapshot
    assert views['read'] == views['confirm']
    assigned = final['coverage']['semantics']['obligations']['assigned']
    assert not assigned['policy']['known'] and assigned['agent']['known'] == len(opened)
    facts = final['claimList']['items']
    entries = []
    flow = CASE == 'stock' and any(f['predicate'] == 'flow' for f in facts)
    if flow:
        for name in ['leaves', 'pending-summary', ARM + '-final']:
            truth, active = expected[name]
            expected[name] = (truth, active + 1)
    fields = ('id', 'predicate', 'from', 'to', 'condition', 'reason', 'unknowns', 'requires')
    for f in facts:
        q, task = opened[f['question']]
        assert f['task'] == task and all(f[k] == q[k] for k in ('predicate', 'from', 'to', 'context'))
        assert f['evidenceStatus'] == 'valid' and f['origin'] == 'agent'
        assert 'untrusted-scope' in f['gaps'] and f['coverage'] != 'closed'
        excerpts = [audit.verify_quote(CASE, rev, e, src) for e in f['evidence']]
        entries.append(
            {
                **{k: f[k] for k in fields},
                'line': f['evidence'][0]['span'][0],
                'excerpts': excerpts,
            }
        )
    keys = (
        ['lowdb.update', 'lowdb.write', 'lowdb.effect']
        if CASE == 'lowdb'
        else ['stock.line', 'stock.stock', 'stock.effect']
    )
    if flow:
        keys.append('stock.quantity')
    labels = {key: dict(question=QUESTIONS[key], a=A[key], b=B[key]) for key in keys}
    if ARM in QUALIFY:
        labels = allocation_labels(flow)
        keys = ['call', 'write', 'summary'] + (['flow'] if flow else [])
    panel = dict(question=QUESTION, answers=answers, facts=entries, references=labels)
    from common import dump

    if create_panel:
        assert not (root / 'panel.json').exists()
        dump(root / 'panel.json', panel)
    assert load(root / 'panel.json') == panel
    result = dict(
        roles=roles, totals=totals, states=states, evidence=sum(len(f['evidence']) for f in facts)
    )
    if CASE == 'stock':
        result['blockedByWrapper'] = blocked
    rows = {f['predicate']: f for f in facts}
    direct = [rows.get('call'), rows.get('write')]
    summary = rows.get('summary')
    ready = bool(summary and all(direct) and len(facts) == len(keys) and all(f['active'] for f in facts))
    exact = []
    if ready:
        for key, fact in zip(keys, [*direct, summary] + ([rows['flow']] if flow else []), strict=True):
            line = fact['evidence'][0]['span'][0]
            exact.append(
                all(fact[k] == labels[key]['question'][k] for k in ('from', 'to', 'predicate'))
                and line in labels[key]['a']['lines']
                and line in labels[key]['b']['lines']
            )
        path = [f['id'] for f in direct]
        exact.extend(
            [
                summary['requires'] == path,
                summary['effect'] == 'write',
                len({f['context'] for f in facts}) == 1,
                all(f['id'] in answers['read'] for f in facts),
                [w['claim'] for w in final['check']['rules'][0]['witnesses']] == path[1:],
            ]
        )
        for name, truth in [('pending-summary', 'UNKNOWN'), (ARM + '-final', 'TRUE')]:
            (projection,) = load(folder / (name + '.json'))['summaries']
            exact.append(projection['export']['graph']['pathTruth'] == truth)
            exact.append(
                [v['id'] for v in projection['effects']['items']]
                == ([] if truth == 'UNKNOWN' else [summary['id']])
            )
    matched = ready and all(exact) and states == expected
    timely = all(v['timely'] for v in roles.values())
    if CASE == 'stock':
        # Keep the original all-in gate. Expose target and budget separately even on a miss.
        result.update(
            contentMatches=matched,
            withinBudget=timely,
            ruleStatesMatch=states == expected,
            target=rows.get('write', {}).get('to'),
            requiredTarget=labels[keys[1]]['question']['to'],
        )
    result['structural'] = matched and timely
    if (root / 'judgment.json').exists():
        vote = load(root / 'judgment.json')
        result['pass'] = result['structural'] and all(vote[k] is True for k in ['blind', 'facts', 'reader'])
    print(json.dumps(result, indent=2, ensure_ascii=False, sort_keys=True))


if __name__ == '__main__':
    action, *args = sys.argv[1:]
    if action in ('east', 'west', *QUALIFY):
        CASE, ARM = 'stock', action
        QUESTION = ALLOCATION if ARM in QUALIFY else OTHER
        action, *args = args
    parent = Path(os.environ['REPORT']).resolve()
    root = parent / ARM
    os.environ['REPORT'] = str(root)
    import lab

    lab.GROUPS[ARM] = dict(
        lab.GROUPS[CASE], question=QUESTION, questions=[dict(id='path', question=QUESTION)]
    )
    if action == 'build':
        build(parent)
    elif action == 'start':
        lab.start(ARM, args[0], discovery=True)
    elif action == 'snapshot':
        lab.snapshot(ARM, args[0])
    elif action == 'capture':
        capture(root)
    elif action in ('panel', 'check'):
        # Restore the frozen group list before walking the original source manifest.
        lab.GROUPS.pop(ARM)
        with TemporaryDirectory() as scratch:
            check(root, Path(scratch), create_panel=action == 'panel')
    else:
        raise ValueError(action)
