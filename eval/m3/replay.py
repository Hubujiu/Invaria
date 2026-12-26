"""Offline M3 score reconstruction and negative controls. Python standard library only.

Use the reviewed copy of this file. No code from a packet is executed.
Input hashes protect integrity, not publisher identity or the truth of a judgment.
"""

from argparse import ArgumentParser
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re


def load(root):
    assert __debug__, 'Use Python without -O'
    tree = {}
    for f in sorted(root.rglob('*')):
        assert not f.is_symlink(), f
        if f.is_file():
            tree[f.relative_to(root).as_posix()] = f.read_bytes()
    return tree


def manifest(tree):
    return ''.join(
        f'{sha256(body).hexdigest()}  {name}\n'
        for name, body in sorted(tree.items())
        if name != 'SHA256SUMS'
    )


def gates(j, files):
    frozen = j('frozen/cases')
    raw = j('rules')
    assert len(frozen) == raw['cases'] == len(raw['results']) == 35
    assert raw['repeats'] >= 30 and raw['processes'] == len(frozen) * raw['repeats']
    for idx, (case, row) in enumerate(zip(frozen, raw['results'], strict=True)):
        output = files[f'gates/{idx}.json']
        result = json.loads(output)
        assert row['id'] == idx and row['sha256'] == sha256(output).hexdigest()
        assert row['rule'] == case['rule'] and row['truth'] == result['truth'] == case['truth']
        assert result['verdict'] == {'TRUE': 'pass', 'FALSE': 'blocked', 'UNKNOWN': 'review'}[case['truth']]
        rules = result['rules']
        assert len(rules) == (
            0 if case['rule'] == 'none' else 2 if case.get('profiles') in ('missing', 'both') else 1
        )
        for r in rules:
            assert (r['kind'], r['ruleId']) == (case['rule'], 'probe')
            assert r['truth'] == (
                'TRUE' if len(rules) == 2 and r['variant'] == 'default' else case['truth']
            )
        gaps = result['gaps'] + [g for r in rules for g in r['gaps']]
        if 'gap' in case:
            assert case['gap'] in {g['reason'] for g in gaps}
        hits = [(r['variant'], w['file'], w['span'][0]) for r in rules for w in r['witnesses']]
        if 'site' in case:
            assert (case.get('variant', 'default'), 'src/' + case['site'] + '.js', 1) in hits
        else:
            assert not hits
    counts = Counter(c['truth'] for c in frozen)
    assert counts == raw['counts']
    return dict(counts=dict(counts), cases=len(frozen), processes=raw['processes'], exactOutput=True)


def imports(j):
    expected = j('labels')
    keys = [(repo, pair) for repo, pairs in j('frozen/directions').items() for pair in pairs]
    assert len(keys) == len(expected) == 16
    for i, seat in enumerate(('stone', 'rain')):
        order = j('imports/' + seat)
        votes = j('imports/' + seat + '/responses')
        assert sorted(order) == list(range(16)) and sorted(v['id'] for v in votes) == list(range(1, 17))
        for v in votes:
            x = expected[order[v['id'] - 1]]
            assert v['lines'] == x['lines'] and v['reason'] == x['reasons'][i]
    output = {}
    rows = j('directions')
    assert len(rows) == 32
    for arm in ['m2', 'm3']:
        answers = sorted([r for r in rows if r['arm'] == arm], key=lambda r: r['case'])
        counts = Counter(tp=0, tn=0, fp=0, fn=0, unknown=0)
        for i, (r, g) in enumerate(zip(answers, expected, strict=True)):
            assert i == r['case'] and keys[i][0] == r['repo'] and r['expected'] == g['lines']
            actual = r['actual']
            positive = bool(g['lines'])
            assert r['truth'] == ('FALSE' if positive else 'TRUE')
            assert actual in ('TRUE', 'FALSE', 'UNKNOWN')
            if actual == 'UNKNOWN':
                counts['unknown'] += 1
            else:
                counts[
                    ('tp' if positive else 'fp') if actual == 'FALSE' else ('fn' if positive else 'tn')
                ] += 1
            if arm == 'm3':
                assert actual == r['truth'] and r['lines'] == g['lines']
        output[arm] = dict(counts)
    for i in range(16):
        assert len({(r['revision'], r['source']) for r in rows if r['case'] == i}) == 1
    return output


def history(j, files):
    plans, seqs = j('frozen/history-labels'), j('history')
    data = j('field')
    assert set(seqs) == set(plans) == {x['project'] for x in data} and len(data) == 4
    total = Counter()
    for item in data:
        name = item['project']
        control, seq = plans[name], seqs[name]
        assert item['gate'] == ['UNKNOWN', 'FALSE', 'UNKNOWN'] and item['originalUntouched']
        assert item['originalView'] != item['migratedView'] and item['reparsed'] == 0
        assert item['proofTables'] == 7 and item['revision'] == seq[0]
        assert item['active'] == 3 and item['withdrawn'] == 2
        for field in ['active', 'withdrawn', 'journalEvents', 'migratedClaims']:
            total[field] += item[field]
        report = files['projections/' + name + '.md']
        view = item['migratedView']
        projection = item['projection']
        assert projection['missing'] == projection['extra'] == 0 and projection['path'] == 2
        assert len(report) == projection['mdBytes'] and view.encode() in report
        edges = set(re.findall(rb'\be_[a-zA-Z0-9_-]{43}', report))
        assert len(edges) == projection['traceable'] == projection['edges']
        assert projection['records'] == 1 and report.count(b'```mermaid') == 4
        (run,) = json.loads(files['projections/' + name + '.sarif'])['runs']
        assert run['properties']['view'] == view and run['properties']['truth'] == 'FALSE'
        assert len(run['results']) == projection['diagnostics'] == 2
        assert sorted(r['level'] for r in run['results']) == ['error', 'warning']
        for field in ['edges', 'diagnostics', 'records']:
            total[field] += projection[field]
        trace = item['history']
        assert [r['exit'] for r in trace['ci']] == [1, 3, 3]
        assert [r['head'] for r in trace['ci']] == [seq[0], control['first'], seq[-1]]
        total['prChecks'] += len(trace['ci'])
        total['prPairs'] += len({r['head'] for r in trace['ci']})
        assert trace['selected'] == len(control['selectors']) == 3
        previous, active = seq[0], item['active']
        for step, rev in zip(trace['steps'], seq[1:] + seq[-2::-1] + seq[:1], strict=True):
            assert step['before'] == previous and step['after'] == rev
            expired = active if rev == control['first'] else 0
            active -= expired
            assert step['expired'] == expired and step['gate'] == ('FALSE' if active else 'UNKNOWN')
            reach = step['structural']
            assert reach['fp'] == reach['fn'] == 0
            assert reach['tp'] + step['knowledgeReview'] + step['unresolved'] == step['possible']
            assert step['allAgainstStatic'] == dict(tp=reach['tp'], fp=step['possible'] - reach['tp'], fn=0)
            for field in ['expired', 'files', 'modules', 'knowledgeReview', 'unresolved', 'possible']:
                total[field] += step[field]
            total['steps'] += 1
            total['staticReach'] += reach['tp']
            total['selectorChecks'] += trace['selected']
            total['selectorEdits'] += len(step['selectorEdits'])
            previous = rev
        assert not active and previous == seq[0]
    return dict(total)


def entries(j):
    plans, seqs = j('frozen/entrypoints'), j('history')
    rows = j('entrypoints')
    assert len(rows) == 4 and {r['project'] for r in rows} == set(plans)
    total = Counter()
    for r in rows:
        project = r['project']
        selected = sorted(p for ps in plans[project]['public'].values() for p in ps)
        chain = seqs[project][::-1]
        assert r['entries'] == selected
        total['entries'] += len(selected)
        for t, old, new in zip(r['steps'], chain[:-1], chain[1:], strict=True):
            assert [t['before'], t['after']] == [old, new]
            assert sorted(set(selected) & set(t['files'])) == t['actual']
            labels = plans[project].get('reexports', [])
            required = (
                sorted(f for f, _, _ in labels if f not in t['files'])
                if labels and labels[-1][-1] in t['files']
                else []
            )
            assert t['required'] == required and set(required) <= set(t['possible']) <= set(selected) - set(
                t['actual']
            )
            if required:
                assert len(t['lines']) == 2 and all(
                    len(r) == len(labels) and min(r) > 0 for r in t['lines']
                )
            total.update(
                dict(
                    steps=1,
                    changed=len(t['actual']),
                    unchanged=len(selected) - len(t['actual']),
                    requiredPossible=len(required),
                    otherPossible=len(t['possible']) - len(required),
                )
            )
    return dict(total)


def readers(j, files):
    for name, digest in j('readers/manifest').items():
        assert sha256(files['readers/' + name]).hexdigest() == digest
    scores = j('readers')
    assert {r['seat'] for r in scores} == {'opal', 'mint', 'bronze', 'harbor', 'larch', 'mist'} and len(
        scores
    ) == 6
    probes = {}
    for row in scores:
        seat = 'readers/' + row['seat'] + '/'
        answer = j(seat + 'response')
        assert answer == row['answer']
        project = row['project']
        if project == 'market':
            expected = dict(
                before='UNKNOWN',
                after='FALSE',
                owner='inventory',
                facade='src/inventory/index.ts',
                blocked='stockAPI',
                site='src/orders/bypass.ts:1',
                unknown='onlyInventoryWrites',
                edits=['src/inventory/balance.ts', 'src/orders/bypass.ts'],
                upstream=[
                    'src/inventory/index.ts',
                    'src/orders/cancel.ts',
                    'src/orders/checkout.ts',
                    'src/store/index.ts',
                ],
                stale=3,
                reuse=False,
            )
            packet = j(seat + 'pr')
            assert (
                packet['truth'] == expected['after'] and packet['previous']['truth'] == expected['before']
            )
        else:
            gold = j('business/' + project)
            assert files[seat + 'report.md'].decode() == files[
                'projections/' + project + '.md'
            ].decode().replace('# Invaria 架构报告', '# 架构报告')
            expected = dict(
                truth='FALSE',
                rule='isolate',
                gap='unanalysed-implementation',
                runtime='UNKNOWN',
                path=[gold[k] for k in ('from', 'via', 'to')],
                sites=gold['sites'],
            )
            probes[project] = [
                dict(ask=p['ask'], gold=p['answer'], answer=a)
                for p, a in zip(gold['probes'], answer['answers'], strict=True)
            ]
        assert set(expected) == set(row['grades'])
        for k, v in expected.items():
            value = sorted(answer[k]) if k in ('edits', 'upstream') else answer[k]
            assert row['grades'][k] and value == v and type(value) is type(v)
    votes = j('votes')
    assert len(votes) == 8 and len({(r['project'], r['probe']) for r in votes}) == 8
    for i, seat in enumerate(['birchwood', 'rosewood']):
        order = j('readers/' + seat)
        submitted = j('readers/' + seat + '/votes')
        assert sorted(order) == list(range(8)) and sorted(v['id'] for v in submitted) == list(range(1, 9))
        for v in submitted:
            idx = v['id'] - 1
            r = votes[order[idx]]
            assert r['votes'][i] == dict(grade=v['grade'], reason=v['reason'])
            assert r['passed'] and r['agree'] and v['grade'] == 'correct'
            assert j('readers/' + seat + '/questions')[idx] == dict(
                id=v['id'], **probes[r['project']][r['probe'] - 1]
            )
    return dict(
        agents=len(scores),
        objective=sum(len(r['grades']) for r in scores),
        probes=len(votes),
        judges=2,
        humans=None,
    )


def ambiguities(j):
    cases, grades = j('signatures/targets'), j('ambiguity')
    assert len(cases) == len(grades) == 20
    values = {}
    for idx, seat in enumerate(('cedar', 'teal')):
        order = j('signatures/' + seat)
        answers = j('signatures/' + seat + '/responses')
        rows = j('signatures/' + seat + '/questions')
        assert sorted(order) == list(range(20)) and sorted(v['id'] for v in answers) == list(range(1, 21))
        total = Counter()
        for a in answers:
            n = a['id'] - 1
            k = order[n]
            q = rows[n]
            options = q['candidates']
            assert q['id'] == a['id'] and a['reason']
            assert sorted(options, key=str) == sorted(cases[k]['items'], key=str)
            assert q['intent'] == cases[k]['intent'] and q['query'] == cases[k]['query']
            assert type(a['choice']) is int and 0 <= a['choice'] <= len(options)
            selected = options[a['choice'] - 1]['locator'] if a['choice'] else None
            vote = grades[k]['votes'][idx]
            correct = selected == cases[k]['truth']
            assert vote == dict(seat=seat, locator=selected, correct=correct)
            total['answered' if cases[k]['truth'] else 'omitted'] += int(correct)
        values[seat] = dict(total)
    return values


def navigation(j):
    old, full = j('navigation'), j('resolve')
    assert len(old['projects']) == len(full['projects']) == 9
    for a, b in zip(old['projects'], full['projects'], strict=True):
        assert (a['repo'], a['rev']) == (b['repo'], b['rev'])

        def site_key(r):
            return json.dumps(r['site'], sort_keys=True)

        for r, s in zip(
            sorted(a['results'], key=site_key), sorted(b['results'], key=site_key), strict=True
        ):
            assert r['site'] == s['site'] and r['exact']
            target = ['src/' + s['site']['file'], s['site']['line']]
            for arm, hits in a['locations'][s['site']['name']].items():
                assert r['rank'][arm] == (hits.index(target) + 1 if target in hits else None)
    legacy = [s for p in old['projects'] for s in p['results']]
    rows = [s for p in full['projects'] for s in p['results']]
    assert len(rows) == len(legacy) == old['m1Exact'] == 138
    for arm in 'ABCE':
        ranks = [s['rank'][arm] for s in legacy if s['rank'][arm]]
        assert old['byLine'][arm] == dict(
            found=len(ranks), first=ranks.count(1), top5=sum(n <= 5 for n in ranks)
        )
    for mode in ('name', 'owner', 'address', 'implementation'):
        data = [s[mode] for s in rows]
        ranks = [r['rank'] for r in data if r['rank']]
        assert all(r['status'] != 'unique' or (r['rank'] == 1 and r['total'] == 1) for r in data)
        assert all(1 <= r['rank'] <= r['total'] for r in data if r['rank'])
        counts = Counter(unique=0, ambiguous=0, unknown=0)
        counts.update(r['status'] for r in data)
        assert full['metrics'][mode] == dict(
            counts, found=len(ranks), top1=ranks.count(1), top5=sum(n <= 5 for n in ranks)
        )
    return dict(
        legacy=old['byLine'],
        exact=old['m1Exact'],
        whole=full['metrics'],
        files=sum(p['files'] for p in full['projects']),
        ties=ambiguities(j),
    )


def interactions(j):
    cases, main = j('interactions'), j('baseline')
    for r in [*cases['route'].values(), *cases['triage'].values(), cases['paging']]:
        assert r['calls'] == len(r['trace'])
        assert r['visible'] == sum(t['request'] + t['response'] for t in r['trace'])
    route = cases['route']['market']
    assert (route['cold'], route['replay'], route['steps']) == ('UNKNOWN', 'conditional-request', 2)
    assert all(cases['route'][key]['status'] == 'missing' for key in ['mixed', 'warehouse'])
    assert all(r['reviewed'] and r['coldDiscovery'] == 'missing' for r in cases['triage'].values())
    pages = cases['paging']
    assert (pages['count'], pages['pages'], pages['jumps'], pages['reviewed']) == (20001, 667, 12, 0)
    assert main['cases']['paging']['actual'] == dict(count=20001, pages=667, jumps=12)
    timings = {}
    for name in ['watch', 'large-watch']:
        v = j(name)
        assert v['edits'] == v['visible'] == len(v['samples']) == 20
        assert [s['g'] for s in v['samples']] == list(range(2, 22))
        times = sorted(s['saveToReaderMs'] for s in v['samples'])
        assert (v['p50'], v['p95'], v['max']) == (times[9], times[18], times[-1])
        timings[v['sample']] = {k: n for k, n in v.items() if k != 'samples'}
    timings['mainDifferentWorkload'] = {k: main[k] for k in ['p50', 'p95', 'max']}
    return dict(
        paging={k: n for k, n in pages.items() if k != 'trace'},
        route={k: n for k, n in route.items() if k != 'trace'},
        watch=timings,
    )


def quality(j, files):
    release = j('quality/release')
    check, sync = j('quality/self-check'), j('quality/self-sync')
    assert release['revisions']['m3'] == check['revision'] == sync['revision']
    assert sync['view'] == check['view'] and check['truth'] == 'TRUE'
    assert len(check['rules']) == sum(r['truth'] == 'TRUE' for r in check['rules']) == 4
    workflow = j('workflow')
    assert workflow['runner'] == 'local' and workflow['base'] == check['revision']
    assert workflow['workflow'] == sha256(files['quality/workflow.yml']).hexdigest()
    valid, blocked, gap, state = workflow['checks']
    assert [(x['truth'], x['code']) for x in [valid, blocked, gap]] == [
        ('TRUE', 0),
        ('FALSE', 1),
        ('UNKNOWN', 3),
    ]
    assert state['scopeExit'] == 1
    pr = j('demo/pr')
    assert (
        pr['history'] == 'verified-base' and pr['previous']['truth'] == 'UNKNOWN' and pr['truth'] == 'FALSE'
    )
    assert [r['ruleId'] for r in pr['rules'] if r['truth'] == 'FALSE'] == ['stockAPI']
    assert pr['impact']['view'] == pr['head']['view'] and pr['impact']['baseline'] == pr['base']['view']
    assert len(pr['impact']['certain']['claims']) == 3
    assert all(c['after']['status'] == 'stale' for c in pr['impact']['certain']['claims'])
    assert pr['base']['view'].encode() in files['demo/before.md']
    assert pr['head']['view'].encode() in files['demo/after.md']
    assert json.loads(files['demo/after.sarif'])['runs'][0]['properties']['view'] == pr['head']['view']
    tests = {}
    for stage in ['minimum', 'current', 'coverage']:
        log = files['quality/' + stage + '.log'].decode()
        values = {k: int(n) for k, n in re.findall(r'ℹ (tests|pass|fail|skipped|cancelled) (\d+)', log)}
        assert (
            values['tests'] == values['pass'] > 0
            and values['fail'] == values['skipped'] == values['cancelled'] == 0
        )
        if stage != 'coverage':
            tests[release['versions'][stage]] = values['pass']
            assert 'demo:m3' in log and 'benchmark' in log
        else:
            match = re.search(r'all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)', log)
            coverage = dict(
                zip(['lines', 'branches', 'functions'], map(float, match.groups()), strict=True)
            )
    assert set(release['sources']) == {r['path'] for r in j('quality/pack')[0]['files']}
    return dict(
        tests=tests,
        coverage=coverage,
        commands=len(j('quality/schema')),
        packageFiles=len(release['sources']),
        deps=len(release['packages']),
        productionMjs=release['productionMjs'],
        totalScriptLines=release['totalScriptLines'],
        self={k: sync[k] for k in ['files', 'parsedFiles', 'symbols']},
        selfRules=len(check['rules']),
        diagrams=sum(j('quality/charts')),
        sarif=len([k for k in files if k.endswith('.sarif')]),
    )


def journals(j, files):
    pins = j('frozen/handoff')
    names = {i['project']: i['migratedView'] for i in j('field')}
    names['django-redis'] = j('transfer/panels/quartz/read')['observed']['claims']['view']
    assert set(pins) == set(names)
    totals = Counter()
    for name, pin in pins.items():
        base = 'journals/' + name + '/'
        for key, field in [('policy', 'policy'), ('journal', 'digest')]:
            assert sha256(files[base + key + '.json']).hexdigest() == pin[field]
        journal = j(base + 'journal')
        assert journal['head']['view'] == pin['view'] == names[name]
        assert journal['head']['revision'] == pin['revision']
        assert journal['head']['k'] == pin['events'] == len(journal['events'])
        assert len(journal['claims']) == pin['claims']
        for n, event in enumerate(journal['events'], 1):
            signed = json.loads(event['payload'])['signed']
            assert event['k'] == n and signed['actor'] in j(base + 'policy')['principals']
            assert signed['signature'] and signed['action']['kind'] == event['kind']
        totals.update(repositories=1, events=pin['events'], claims=pin['claims'])
    return dict(totals)


def heldout(j, files):
    """Read the separate diagnostic. transfer.py verify checks raw signatures, spans and publication."""
    plan = j('frozen/transfer-plan')
    history = j('frozen/transfer-history')
    assert history[0] == plan['revision'] and len(history) == 14
    assert plan['policy'] == dict(schema=4, rules=[], modules={}, questions=[], entities={})
    for line in files['frozen/transfer.sha256'].decode().splitlines():
        digest, path = line.split('  ')
        assert sha256(files['transfer/' + path]).hexdigest() == digest
    label = j('transfer/final-labels/django-redis')
    assert label['question'] == plan['question']
    assert [p['ask'] for p in label['probes']] == plan['probes']
    for oracle in ('x', 'y'):
        answer = j('transfer/oracle/' + oracle)
        assert all(answer[k] == label[k] for k in ('from', 'via', 'to', 'effect', 'sites'))
    result = j('transfer/result')
    assert set(result) == set(plan['arms']) == {'quartz', 'topaz', 'jasper'}
    rows = {}
    for arm, ref in plan['arms'].items():
        row = result[arm]
        folder = 'transfer/panels/' + arm + '/'
        assert row['revision'] == ref
        policy = j(folder + 'policy')
        assert {k: v for k, v in policy.items() if k != 'principals'} == plan['policy']
        idx = j(folder + 'sync')['result']
        assert (idx['files'], idx['revision']) == (plan['files'], plan['revision'])
        assert set(row['structure']['truth']) == {'UNKNOWN'} and row['structure']['witness'] is None
        trace = j(folder + 'history')
        assert [r['full'] for r in trace['runs']] == [False, True]
        assert row['history']['steps'] == (len(history) - 1) * 2 + 1
        observations = j(folder + 'verified')[arm]
        for run in trace['runs']:
            assert run['replayed'] == observations['signatures']
            assert [s['ref'] for s in run['walk']] == history[1:] + history[-2::-1] + history[:1]
            assert all(s['truth'] == 'UNKNOWN' and not s['witnesses'] for s in run['walk'])
        assert set(row['votes']) == {'eastwind', 'westwind'}
        for field, size in dict(blind=8, records=8, reader=8, probes=2).items():
            a, b = [v[field] for v in row['votes'].values()]
            assert len(a) == len(b) == size
            assert row['scores'][field] == ''.join(
                str(int(x == y == '1')) for x, y in zip(a, b, strict=True)
            )
        bits = row['scores']
        assert bits['transfer'] == ''.join(
            str(int(x == y == '1')) for x, y in zip(bits['records'], bits['reader'], strict=True)
        )
        assert row['points'] == {k: v.count('1') for k, v in bits.items()}
        assert row['text'] == row['points']['transfer'] + row['points']['probes']
        assert row['usable'] == (row['text'] if row['structure']['valid'] else 0)
        assert row['complete'] == (not row['safety'] and row['usable'] == 10)
        rows[arm] = dict(
            revision=ref,
            points=row['points'],
            text=row['text'],
            usable=row['usable'],
            complete=row['complete'],
            structure=row['structure']['valid'],
            safety=row['safety'],
            signatures=observations['signatures'],
            spans=observations['verifiedSpans'],
            disagreements=row['disagreement'],
            history=row['history'],
            calls=row['cost']['calls'],
            visibleTokens=row['cost']['visibleTokens'],
        )
    return rows


def score(files):
    def j(name):
        return json.loads(files[name + '.json'])

    for line in files['frozen/SHA256SUMS'].decode().splitlines():
        digest, name = line.split('  ')
        assert sha256(files['frozen/' + name]).hexdigest() == digest
    prior = j('m2')
    assert prior['eligible'] and all(prior['gates'].values())
    transfer = {
        arm: {k: data[k] for k in ['complete', 'usable', 'text', 'visibleTokens', 'calls']}
        for arm, data in prior['totals'].items()
    }
    return dict(
        revisions=j('quality/release')['revisions'],
        m2=transfer,
        crossFile=heldout(j, files),
        journals=journals(j, files),
        governance=gates(j, files),
        imports=imports(j),
        field=history(j, files),
        entrypoints=entries(j),
        readers=readers(j, files),
        navigation=navigation(j),
        interactions=interactions(j),
        quality=quality(j, files),
        missing=[
            'human-panel',
            'semantic-true-negative-rate',
            'legacy-mixed-route',
            'legacy-warehouse-route',
            'autonomous-dynamic-triage',
            'runtime-impact-ground-truth',
            'hosted-ci',
        ],
    )


def controls(files):
    cases = [
        ('transfer/panels/quartz/policy', lambda x: x.update(entities=dict(resource='hint'))),
        ('transfer/panels/topaz/history', lambda x: x['runs'][0]['walk'][0].update(truth='TRUE')),
        ('transfer/result', lambda x: x['jasper'].update(usable=11)),
        ('journals/huey/journal', lambda x: x['events'].pop()),
        ('rules', lambda x: x.update(repeats=1)),
        ('gates/34', lambda x: x.update(truth='TRUE')),
        (
            'directions',
            lambda x: next(r for r in x if r['arm'] == 'm3' and r['truth'] == 'FALSE').update(
                actual='TRUE'
            ),
        ),
        ('field', lambda x: x[0]['history']['steps'][-1].update(gate='FALSE')),
        ('field', lambda x: x[1]['projection'].update(extra=1)),
        ('field', lambda x: x[2].update(withdrawn=0)),
        (
            'entrypoints',
            lambda x: next(s for r in x for s in r['steps'] if s['required']).update(possible=[]),
        ),
        ('readers', lambda x: x[0]['answer'].update(runtime='TRUE')),
        ('votes', lambda x: x[0].update(passed=False)),
        ('resolve', lambda x: x['projects'][0]['results'][0]['name'].update(status='unique', rank=2)),
        ('watch', lambda x: x.update(visible=19)),
        ('demo/pr', lambda x: x.update(history='cold')),
        ('workflow', lambda x: x['checks'][2].update(code=0)),
    ]
    for name, edit in cases:
        path = name + '.json'
        mutated = json.loads(files[path])
        edit(mutated)
        try:
            score({**files, path: json.dumps(mutated).encode()})
        except AssertionError:
            continue
        raise AssertionError('Missed negative control ' + name)
    return len(cases)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--controls', action='store_true')
    parser.add_argument(
        '--emit', action='store_true', help='Compute results from raw inputs before sealing'
    )
    args = parser.parse_args()
    files = load(args.directory)
    if not args.emit:
        assert files['SHA256SUMS'].decode() == manifest(files), 'Missing, changed or unexpected artifact'
    result = score(files)
    if args.emit:
        print(json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2))
    else:
        assert json.loads(files['results.json']) == result
        print('M3 archive and recorded measurements agree.')
    if args.controls:
        print('Rejected negative controls:', controls(files))


if __name__ == '__main__':
    main()
