"""Judge normalized observations, never take a verdict or a success count on trust."""
import gzip
import json
import re
import sys
from collections import Counter
from pathlib import Path
from corpus import DATA, ROOTS, encoded, sha

SPEC = json.loads((DATA/'gates.json').read_bytes())
KEY = json.loads((DATA/'reference.json').read_bytes())
TYPES = {'class', 'interface', 'type', 'enum', 'function'}
ACTIONS = {'TRUE':(0,'pass'), 'FALSE':(1,'blocked'), 'UNKNOWN':(3,'review')}


def exact(rows, expected):
    assert expected and len(rows) == len(expected) and Counter(rows) == Counter(list(expected)), 'wrong denominator'


def truth_for(rules):
    values = set(rules.values())
    assert values <= set(ACTIONS)
    return 'FALSE' if 'FALSE' in values else 'TRUE' if values == {'TRUE'} else 'UNKNOWN'


def score_gate(case, rows):
    expected, active = SPEC['gates'][case]
    assert len(rows) == SPEC['runs']
    assert len({sha(encoded(r)) for r in rows}) == 1, 'nondeterministic'
    rc, data = rows[0]
    assert data['view'] and len(data['rules']) == len(expected)
    rules = {x['ruleId']:x['truth'] for x in data['rules']}
    assert rules == expected
    truth = truth_for(rules)
    assert data['truth'] == truth and (rc,data['verdict']) == ACTIONS[truth]
    for r in data['rules']:
        if r['truth'] == 'FALSE':
            assert r['witnesses'] and all(w['file'] and w['span'][0] >= 1 for w in r['witnesses'])
            if r['ruleId'] in ['onlyInventoryWrites','adapterOwner']:
                assert active == 1 and r['staticTruth'] == 'UNKNOWN' and r['witnesses'][0]['claim']
            else:
                assert r['staticTruth'] == 'FALSE'
        else:
            assert not r['witnesses']
        if r['truth'] == 'UNKNOWN':
            assert r['gaps']
    return truth


def score_view(case, check, graph, claims, markdown, expected_edges):
    assert check['view'] == graph['view'] == claims['view'] and graph['view'] in markdown
    assert not graph['truncated']
    ids = [edge['id'] for edge in graph['edges']]
    assert len(set(ids)) == len(ids) and all(ids)
    assert Counter(ids) == Counter(re.findall(r'^\| `([A-Za-z0-9_-]{32,})` \|',markdown,re.M))
    assert all('`'+r['ruleId']+'` | '+r['truth']+' |' in markdown for r in check['rules'])
    active = [x for x in claims['items'] if x['active']]
    assert len(active) == SPEC['gates'][case][1]
    assert all(x['author'] and x['reviewer'] and x['author'] != x['reviewer'] and
               x['review'] == 'confirmed' and x['evidenceStatus'] == 'valid' and
               x['applicability'] == 'current' for x in active)
    writes = [e for e in graph['edges'] if e['kind']=='write']
    assert sorted(e['claim'] for e in writes) == sorted(x['id'] for x in active)
    assert all(e['kind'] in ['write','import','reexport'] and e['file'] and
               e['span'] and e['digest'] and e['from'] and e['to'] for e in graph['edges'])
    assert Counter((e['kind'],e['from'],e['to'],e['file'],tuple(e['span']),e['digest'])
                   for e in graph['edges']) == Counter(tuple(e) for e in expected_edges)
    assert {n['id'] for n in graph['nodes']} == {n for e in graph['edges'] for n in (e['from'],e['to'])}
    assert len(graph['nodes']) == len({n['id'] for n in graph['nodes']})
    if active:
        assert {w['claim'] for r in check['rules'] for w in r['witnesses'] if w.get('claim')} == {x['id'] for x in active}
    return len(ids)


def score_bad(items):
    exact([row['case'] for row in items], SPEC['bad'])
    assert all(r['exit']==2 and r['before']==r['after'] and r['error'] for r in items)


def reference(path):
    raw = gzip.decompress(Path(path).read_bytes())
    assert sha(raw) == KEY['uncompressed_sha256']
    return {(r,p):(lang,h,n,rows) for r,p,lang,h,n,rows in map(json.loads,raw.splitlines())}


def declaration_counts(expected, observed):
    counts, failures = {}, []
    exact(list(observed),expected)
    for k, (lang, digest, n, symbols) in expected.items():
        filehash, state, actual = observed[k]
        assert digest == filehash
        c = counts.setdefault(lang, Counter())
        c['files'] += 1
        if symbols is None:
            c['reference_failed'] += 1
            continue
        c['valid'] += 1
        c['parsed'] += int(state == 'parsed')
        assert state == 'parsed' or not actual
        ref = Counter(encoded(s) for s in symbols)
        got = Counter(encoded(s) for s in actual if s[0] in TYPES)
        c['tp'] += (got&ref).total()
        c['fp'] += (got-ref).total()
        c['fn'] += (ref-got).total()
        if ref != got or state != 'parsed':
            failures.append({'key':k,'state':state,'extra':[json.loads(x) for x in (got-ref).elements()],
                             'missing':[json.loads(x) for x in (ref-got).elements()]})
    return counts, failures


def symbols_pass(totals):
    for lang in ('js','ts','py'):
        c = totals[lang]
        assert all(c[k] == KEY[lang+'.'+k] for k in ('valid','files'))
        t, a, b = c['tp'],c['fp'],c['fn']
        assert t+b == KEY[lang+'.symbols'] and min(t+a,t+b,c['valid']) > 0
        floors = SPEC['symbolFloors']
        assert t/(t+a) >= floors['precision'] and t/(t+b) >= floors['recall']
        assert c['parsed']/c['valid'] >= floors['validFiles']


def controls():
    rejected = []
    def reject(name, fn, *args):
        try:
            fn(*args)
        except (AssertionError,KeyError):
            rejected.append(name)
            return
        raise ValueError('Accepted negative control: '+name)

    ids = [r['rev'] for r in ROOTS]
    exact(ids[::-1],ids)
    reject('empty',exact,[],[])
    reject('dropped',exact,ids[1:],ids)
    reject('wrong revision',exact,ids[:-1]+['other'],ids)
    reject('duplicate',exact,ids[:-1]+ids[:1],ids)
    pos = {'ruleId':'ordersNoLedger','truth':'TRUE','gaps':[],'witnesses':[]}
    good = [0,{'truth':'TRUE','verdict':'pass','view':'v','rules':[pos]}]
    review = [3,{'truth':'UNKNOWN','verdict':'review','view':'v','rules':[{**pos,'truth':'UNKNOWN','gaps':['open']}]}]
    n = SPEC['runs']
    score_gate('clean-boundary',[good]*n)
    score_gate('empty-scope',[review]*n)
    reject('unknown always',score_gate,'clean-boundary',[review]*n)
    reject('empty passes',score_gate,'empty-scope',[good]*n)
    reject('flaky',score_gate,'clean-boundary',[good]*(n-1)+[review])
    reject('zero exit for unknown',score_gate,'empty-scope',[[0,review[1]]]*n)
    check = {'view':'v','rules':[{'ruleId':'adapterOwner','truth':'FALSE','witnesses':[{'claim':'f'}]}]}
    edge = {'kind':'write','from':'a','to':'b','id':'z'*32,'file':'x','span':[1,1,1,2],'claim':'f','digest':'d'}
    graph = {'view':'v','nodes':[{'id':'a'},{'id':'b'}],'edges':[edge],'truncated':False}
    approved = {'id':'f','active':True,'author':'a','reviewer':'b','review':'confirmed',
                'evidenceStatus':'valid','applicability':'current'}
    md = 'v\n| `adapterOwner` | FALSE |\n| `'+'z'*32+'` | write |'
    formal = [('write','a','b','x',(1,1,1,2),'d')]
    score_view('lowdb-reviewed',check,graph,{'view':'v','items':[approved]},md,formal)
    for name, patch in [('self',dict(reviewer='a')),('unapproved',dict(review='proposed')),
                        ('stale',dict(applicability='stale')),('invalid',dict(evidenceStatus='invalid'))]:
        reject(name,score_view,'lowdb-reviewed',check,graph,{'view':'v','items':[{**approved,**patch}]},md,formal)
    reject('ghost',score_view,'lowdb-reviewed',check,graph,{'view':'v','items':[approved]},md,[])
    reject('mixed',score_view,'lowdb-reviewed',check,{**graph,'view':'w'},{'view':'v','items':[approved]},md,formal)
    reject('empty language',symbols_pass,{})
    print(json.dumps({'positiveControls':4,'rejected':rejected,'cases':len(SPEC['gates'])},indent=2))


def score_files(indexed, tree, revision, observed_revision):
    assert revision == observed_revision
    exact([f['file'] for f in indexed], tree)
    unknown = set()
    for f in indexed:
        p = f['file']
        mode, _, size = tree[p]
        assert f['mode'] == mode and f['bytes'] == size
        assert f['state'] in ('parsed','syntax','binary','restricted','size','depth','unsupported',
                              'lfs','link','submodule','unreadable','deleted','encoding')
        if mode in ('120000', '160000'):
            assert f['state'] == ('link' if mode == '120000' else 'submodule')
        if f['state'] != 'parsed':
            unknown.add(p)
        if f['state'] in ('link','restricted','submodule','binary','size','lfs'):
            assert not f['storedText']
    return len(unknown)


def score_steps(actual, scheduled):
    assert len(actual) == len(scheduled) and scheduled
    for a, step in zip(actual, scheduled):
        assert a['rev'] == step[0]
        assert a['tree'] == step[2] and a['delta'] == step[4]
        assert a['incremental'] and a['incremental'] == a['full']
        assert not a['noopParsed']
    return len(actual)


def score_agent_schedule(sessions):
    task = SPEC['agent']
    assert [r['arm'] for r in sessions] == task['order']
    assert len({r['session'] for r in sessions}) == len(sessions)
    assert all(r['case'] == task['task'] for r in sessions)
    results = Counter()
    for r in sessions:
        results[r['arm']+'.assigned'] += 1
        ok = (r['elapsed'] <= task['budget']['wallSeconds'] and
              0 < r['calls'] <= task['budget']['toolCalls'] and
              r['citationsValid'] and r['minimumChecks'] == [True,True,True])
        results[r['arm']+'.solved'] += int(ok)
    return results


if __name__ == '__main__':
    assert sys.argv[1:] == ['--controls']
    controls()
