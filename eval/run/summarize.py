"""Re-score published raw observations against M0, with no candidate imports."""

import json
import math
from collections import Counter
from pathlib import Path
import sys

from common import DATA, ROOTS, SPEC, dump, encoded, sha
from score import score_gate, score_bad, score_view, score_steps, symbols_pass, score_agent_schedule, exact

manifest = json.loads((DATA / 'manifest.json').read_bytes())


def read(p):
    return json.loads(p.read_bytes())


def pct(a, b):
    return round(100 * a / b, 4) if b else None


def performance(rows):
    def q(k, x):
        return sorted(row[k] for row in rows)[math.ceil(len(rows) * x) - 1]

    return {
        k: dict(median=q(k, 0.5), p95=q(k, 0.95), max=q(k, 1))
        for k in ['ms', 'rss', 'treeRss', 'peakBytes', 'stableBytes']
    } | {'n': len(rows)}


def inventories(baselines, r1):
    groups = {'43': range(43), 'saleor': [43], 'main': [44], 'core': [45], 'phase1': [46], 'all': range(47)}
    versions = ['MAIN', 'CORE', 'WT', 'P1-index', 'M1']
    stats = {g: {v: Counter() for v in versions} for g in groups}
    syntax = {}
    overall = Counter()
    decl = {lang: Counter() for lang in ('js', 'ts', 'py')}
    requests = Counter()
    spans = Counter()
    for i, r in enumerate(ROOTS):
        name = r['rev'] + '.json'
        old = read(baselines / 'work' / name)
        git, work = read(r1 / name)
        assert old['rev'] == git['rev'] == work['rev'] == r['rev']
        assert git['inventory'] == work['inventory'] and git['structural'] == work['structural']
        assert git['mode'] == 'git' and work['mode'] == 'work'
        assert git['cold']['revision'] == r['rev'] and not work['cold'].get('revision')
        for run in (git, work):
            assert run['cold']['files'] == old['tree'] == r['entries']
            assert run['cold']['view'] == run['warm']['view'] == run['coverage']['view']
            assert not run['warm']['parsed'] and not run['warm']['invalidated']
            assert sum(rr['bytes'] for rr in run['coverage']['syntax']) == r['bytes']
        for group, idx in groups.items():
            if i not in idx:
                continue
            for version in versions:
                arm = old[version] if version != 'M1' else dict(exit=0, **work['cold'])
                files = arm.get('files', 0)
                stats[group][version].update(
                    dict(
                        assigned=1,
                        trees=int(not arm['exit'] and files == old['tree']),
                        operations=int(not arm['exit']),
                        nonempty=int(files > 0),
                        listed=files,
                        entries=r['entries'],
                    )
                )
        spans.update(git['spans'])
        for lang, c in git['counts'].items():
            decl[lang].update(c)
        for row in git['coverage']['syntax']:
            size = Counter(files=row['files'], bytes=row['bytes'])
            key = (row['lang'] or 'other') + '/' + row['state']
            syntax.setdefault(key, Counter()).update(size)
            overall.update(size)
        requests.update({r['state']: r['count'] for r in git['coverage']['dependencies']})
    symbols_pass(decl)
    assert decl == read(r1 / 'summary.json')
    for lang, c in decl.items():
        tp, fp, fn = c['tp'], c['fp'], c['fn']
        c.update(precision=pct(tp, tp + fp), recall=pct(tp, tp + fn), f1=pct(2 * tp, 2 * tp + fp + fn))
    parsed = sum((v for k, v in syntax.items() if k.endswith('/parsed')), Counter())
    return dict(
        defaultScope=stats,
        all=overall,
        parsed=parsed,
        byLanguage=syntax,
        requests=requests,
        declarations=decl,
        coordinates=spans,
        anchors=sum(v for k, v in spans.items() if k not in ('declarations', 'bodies', 'dependencies')),
    )


def governance(folder):
    raw = read(folder / 'summary.json')
    exact(list(raw['cases']), SPEC['gates'])
    score_bad(raw['invalid'])
    for t in raw['transitions']:
        assert t['inc'] and t['inc'] == t['full'] and t['view']
    gates = Counter()
    rules = Counter()
    edges = 0
    for key, meta in raw['cases'].items():
        data = read(folder / 'cases' / (key + '.json'))
        row = [meta['exit'], data['check']]
        # One full result, plus a hash of the complete [exit, response] from each process.
        assert data['runs'] == [sha(encoded(row))] * SPEC['runs']
        truth = score_gate(key, [row for _ in data['runs']])
        assert truth == meta['truth'] and meta['unique'] == 1
        formal = [(a, b, c, d, tuple(e), f) for a, b, c, d, e, f in data['formal']]
        count = score_view(key, data['check'], data['graph'], data['claims'], data['markdown'], formal)
        assert count == meta['formal']
        edges += count
        gates[truth] += 1
        rules.update(r['truth'] for r in data['check']['rules'])
    own = read(folder / 'self.json')
    assert [next(x['truth'] for x in s['rules'] if x['ruleId'] == 'databaseOwner') for s in own] == [
        'TRUE',
        'FALSE',
        'TRUE',
    ]
    assert [s['truth'] for s in own] == ['UNKNOWN', 'FALSE', 'UNKNOWN']
    a = read(folder / 'lowdb-facts.json')
    assert [s['active'] for s in a] == [v == 'active' for v in SPEC['lowdb']['expect']]
    return dict(
        cases=gates,
        rules=rules,
        deterministic=gates.total() * SPEC['runs'],
        graphOccurrences=edges,
        rejected=len(raw['invalid']),
        transactions=len(raw['transitions']),
        self=[s['truth'] for s in own],
    )


def histories(folder):
    raw = {}
    schedule = manifest['R4']
    for repo, steps in schedule.items():
        group = read(folder / (repo.split('/')[-1] + '.json'))
        assert score_steps(group, steps) == 21
        assert all((step[1], step[3]) == (x['files'], x['changed']) for x, step in zip(group, steps))
        raw[repo] = group
    groups = list(raw.values())
    sequence = read(folder / 'reversal.json')
    assert [item['rev'] for item in sequence] == manifest['R3']['steps']
    for r in sequence:
        assert r['incremental'] == r['full'] and not r['noopParsed']
        prior = next(x for x in raw['saleor/saleor'] if x['rev'] == r['rev'])
        assert r['tree'] == prior['tree']
    assert sequence[2]['stats']['view'] == sequence[3]['stats']['view']
    assert not sequence[3]['changed'] and not sequence[3]['stats']['parsed']
    inc = [item for g in groups for item in g[1:]]
    return dict(
        projects=len(groups),
        states=sum(map(len, groups)),
        changes=len(inc),
        touched=sum(i['changed'] for i in inc),
        reparsed=sum(i['stats']['parsed'] for i in inc),
        unchangedReparses=sum(i['noopParsed'] for g in groups for i in g),
        saleorReturn=len(sequence),
        zeroEdit=sum(i['changed'] == 0 for i in inc),
    )


def saleor(folder):
    spec = SPEC['performance']
    saved = read(folder / 'summary.json')
    results = {}
    for arm, hit in read(folder / 'anchors.json').items():
        assert hit == dict(calls=223, owners=168)
    for key in ['cold', 'noop', 'edit', 'full']:
        rows = read(folder / (key + '.json'))
        assert set(rows) == {'C', 'E'}
        for arm, data in rows.items():
            assert len(data) == spec['pairs' if key in ('cold', 'full') else 'warmSamples']
            assert all(
                not r['exit'] and r['parsed'] == dict(cold=1145, noop=0, edit=1, full=1145)[key] for r in data
            )
        results[key] = {a: performance(d) for a, d in rows.items()}
    for size, rows in read(folder / 'contexts.json').items():
        assert set(rows) == {'B', 'C', 'E'}
        for arm, data in rows.items():
            assert not any(r['exit'] for r in data) and sum(r['ranges'] for r in data) == 223
        results[size] = {a: performance(d) for a, d in rows.items()}
    assert results == saved
    p95 = {k: results[k]['E']['ms']['p95'] for k in ('cold', 'noop', 'edit', 'full')}
    peak = max(results[k]['E']['treeRss']['max'] for k in results)
    disk = max(results[k]['E']['stableBytes']['max'] for k in results)
    criteria = dict(
        cold=p95['cold'] <= 8000,
        noop=p95['noop'] <= 400,
        edit=p95['edit'] <= 500,
        rebuild=p95['edit'] <= p95['full'] / 4,
        rss=peak <= 512 * 1024**2,
        disk=disk <= 64 * 1024**2,
    )
    return dict(
        arms=results,
        M1checks=criteria,
        editPercentOfFull=pct(p95['edit'], p95['full']),
        peakTreeRSS=peak,
        maxSteadyBytes=disk,
        unmatched=read(folder / 'non-equivalent.json'),
    )


def agents(raw):
    people = read(raw / 'agents/summary.json')
    stats = people['seats']
    qa = [stats[k] for k in sorted(stats) if k.startswith('p')]
    assert score_agent_schedule(qa) == people['score']
    assert sum(r['signatures'] for r in stats.values()) == 6
    results = {}
    for case in ['market', 'lowdb']:
        expected = (
            [True, True, True, False, False]
            if case == 'market'
            else [x == 'active' for x in SPEC['lowdb']['expect']]
        )
        rows = read(raw / 'live' / (case + '.json'))
        assert [r['active'] for r in rows] == expected
        record = stats[case + '-reader']
        assert rows[0]['id'] == record['reused'] and rows[0]['view'] == record['view']
        for row in rows:
            evidence = read(raw / 'live' / case / (row['at'] + '.json'))
            assert row['increment'] == row['rebuild'] == evidence['hash']
            formal = [(a, b, c, d, tuple(e), f) for a, b, c, d, e, f in evidence['formal']]
            assert (
                score_view(
                    row['gate'],
                    evidence['check'],
                    evidence['graph'],
                    evidence['claims'],
                    evidence['markdown'],
                    formal,
                )
                == row['edges']
            )
            assert row['active'] == evidence['detail']['active'] and row['id'] == evidence['detail']['id']
        results[case] = dict(
            steps=len(rows), active=expected, checks=[r['truth'] for r in rows], id=record['reused']
        )
    for stage in ['proposal', 'review']:
        r = read(raw / 'live' / ('renewal-' + stage + '.json'))
        old = results['lowdb']['id']
        assert r['check']['truth'] == ('UNKNOWN' if stage == 'proposal' else 'FALSE')
        assert len(r['claims']['items']) == 2
        current = [x['id'] for x in r['claims']['items'] if x['active']]
        if stage == 'proposal':
            assert not current
        else:
            assert len(current) == 1 and current[0] != old
            assert [e['claim'] for e in r['graph']['edges'] if e['kind'] == 'write'] == current
    return dict(scores=people['score'], usage=people['qa'], realReplays=results, renewed=current[0])


def previous(folder):
    check = read(folder / 'main-check.json')
    assert check['cases'] == 215 and not check['errors']
    strict = read(folder / 'main-strict.json')['errors']
    m = read(folder / 'market.json')['main']
    market = []
    for c in [m['check'], m['control']['check']]:
        result = c['response']['builds'][0]
        market.append(
            dict(
                exit=c['exit'],
                truth=result['truth'],
                verdict=result['verdict'],
                unknown=result['uncertainties'],
            )
        )
    profile = read(folder / 'scope.json')
    full = profile['rows'][:43]
    assert [r['rev'] for r in full] == [r['rev'] for r in ROOTS[:43]]
    explicit = [r['wholeTree'] for r in full]
    return dict(
        mainCases=check['cases'],
        budgetMisses=[i['id'] for i in strict],
        originalMarket=market,
        p1Explicit=dict(
            roots=len(full),
            success=sum(not a['exit'] for a in explicit),
            complete=sum(a.get('unlisted') == 0 for a in explicit),
            files=sum(a.get('files', 0) for a in explicit),
        ),
    )


def historical_scope(root):
    groups = {}
    totals = {}
    for repo, steps in manifest['R4'].items():
        name = repo.split('/')[-1] + '.json'
        prior = read(root / 'history-baselines' / name)
        m1 = read(root / 'r4' / name)
        assert len(prior) == len(m1) == len(steps) == 21
        scope = {}
        for prev, now, step in zip(prior, m1, steps):
            assert (prev['repo'], prev['rev'], prev['files'], prev['tree']) == (repo, *step[:3])
            assert (now['rev'], now['files'], now['tree']) == tuple(step[:3])
            arms = dict(prev['observed'], E=dict(exit=0, files=now['stats']['files']))
            assert set(arms) == {'A', 'B', 'C', 'C_index_default', 'C_index_all', 'E'}
            for arm, info in arms.items():
                n = info.get('files', 0)
                assert 0 <= n <= prev['files']
                if info['exit']:
                    assert not n and info['error']
                obs = dict(
                    assigned=1,
                    entries=prev['files'],
                    delivered=n,
                    completed=int(not info['exit']),
                    nonempty=int(n > 0),
                    fullCount=int(n == prev['files']),
                )
                if 'error' in info:
                    obs['error/' + info['error']] = 1
                for summary in (scope, totals):
                    summary.setdefault(arm, Counter()).update(obs)
        groups[repo] = scope
    return dict(byProject=groups, totals=totals)


def transactions(root):
    seeds = read(root / 'm0/archive/properties-final.json')
    compatibility = read(root / 'raw/legacy-edits.json')
    scenarios = read(root / 'raw/transactions.json')
    assert compatibility == seeds
    assert [r['seed'] for r in seeds] == [r['seed'] for r in scenarios] == list(range(1795, 1806))
    records = Counter()
    events = Counter()
    aborts = Counter()
    for a, b in zip(seeds, scenarios):
        for key in ['sequences', 'steps', 'rollbacks']:
            assert a['general'][key] == b[key]
            records[key] += b[key]
        assert b['processExitRollback'] == 1
        assert all(
            b['abort'][t] > 0
            for t in ['files', 'symbols', 'links', 'changes', 'claims', 'dependencies', 'events', 'head']
        )
        assert b['comparisons'] == b['steps'] + b['sequences'] + sum(b['events'].values()) + 1
        records.update({k: b[k] for k in ['comparisons', 'processExitRollback']})
        events.update(b['events'])
        aborts.update(b['abort'])
    assert all(events[op] > 0 for op in ('submit', 'approve', 'reject', 'revoke'))
    return dict(
        historicalSeeds=len(seeds),
        legacyMatches=True,
        legacyMixedSteps=sum(r['mixed']['steps'] for r in seeds),
        **records,
        events=events,
        abortByTable=aborts,
        transactionAborts=aborts.total(),
    )


def main(root):
    baseline = root / 'm0/baselines'
    raw = root / 'raw'
    assert read(root / 'm0/attestation.json')['transitions'] == 240
    results = {
        'M0': previous(baseline),
        'R1': inventories(baseline, raw / 'r1'),
        'rules': governance(raw / 'governance'),
        'R4': histories(raw / 'r4'),
        'R4scope': historical_scope(raw),
        'R3': saleor(raw / 'r3'),
        'agents': agents(raw),
        'transactions': transactions(root),
    }
    nav = read(raw / 'navigation.json')
    groups = nav['projects']
    sites = [s for p in groups for s in p['results']]
    assert (
        len(groups),
        sum(p['files'] for p in groups),
        sum(len(p['locations']) for p in groups),
        len(sites),
    ) == (9, 58, 113, 138)
    assert nav['m1Exact'] == sum(r['exact'] for r in sites)
    for arm in 'ABCE':
        observed = []
        for group in groups:
            for site in group['results']:
                label = site['site']
                rows = group['locations'][label['name']][arm]
                rank = next(
                    (
                        k
                        for k, (file, line) in enumerate(rows, 1)
                        if file == 'src/' + label['file'] and line == label['line']
                    ),
                    None,
                )
                assert rank == site['rank'][arm]
                if rank:
                    observed.append(rank)
        assert nav['byLine'][arm] == dict(
            found=len(observed), first=observed.count(1), top5=sum(r <= 5 for r in observed)
        )
    results['navigation'] = {k: v for k, v in nav.items() if k != 'projects'}
    dump(root / 'summary.json', results)
    for name in ['M0', 'rules', 'R4', 'navigation', 'transactions']:
        print(name, results[name])
    print('R3', results['R3']['M1checks'])


if __name__ == '__main__':
    main(Path(sys.argv[1]))
