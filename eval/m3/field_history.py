"""Continuous real edits. Git and independent parsers label certain changes.
The reverse closure is checked against stored observations, not runtime reachability.
"""

import ast
from contextlib import closing
import json
import os
from pathlib import Path
import subprocess as sp

from common import Client, call, git

here = Path(__file__).resolve().parent
sequences = json.loads((here.parent / 'field' / 'history.json').read_bytes())
controls = json.loads((here / 'history-labels.json').read_bytes())


def definitions(root, revision, file):
    data = git(root, 'show', revision + ':' + file)
    if file.endswith('.py'):
        return {
            cls.name + '.' + fn.name: ast.dump(fn)
            for cls in ast.parse(data).body
            if isinstance(cls, ast.ClassDef)
            for fn in cls.body
            if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef))
        }
    # Only the pinned TypeScript compiler API. No project or tsconfig loading.
    parser = """
    const ts = require(process.argv[1])
    require('node:assert/strict').equal(ts.version, '5.9.3')
    const text = require('node:fs').readFileSync(0,'utf8')
    const src = ts.createSourceFile('sample.ts',text,ts.ScriptTarget.Latest,true)
    if (src.parseDiagnostics.length) throw Error('invalid fixture')
    const result = {}
    for (const s of src.statements) if (ts.isClassDeclaration(s)) {
      for (const m of s.members) if (ts.isMethodDeclaration(m)) {
        result[s.name.text+'.'+m.name.getText(src)] = m.getText(src)
      }
    }
    console.log(JSON.stringify(result))
    """
    compiler = Path(os.environ['MAIN']) / 'node_modules/typescript'
    return json.loads(sp.check_output(['node', '-e', parser, compiler], input=data))


def edited(root, left, right):
    raw = git(
        root, 'diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z', left, right
    )
    return set(raw.decode().split('\0')) - {''}


def relations(client):
    with closing(client.open()) as db:
        links = set(db.execute('select file,target from links where target is not null'))
        for source, raw in db.execute("select file,data from links where gap='target-gap'"):
            row = json.loads(raw)
            if row['request'].endswith('.json') and len(row['candidates']) == 1:
                links.add((source, row['candidates'][0]))
    return links


def upstream(files, links):
    # Independently compute the fixed point of direct structural predecessors.
    current = set(files)
    while True:
        more = {s for s, t in links if t in current} - current
        if not more:
            return current - files
        current.update(more)


def agreement(expected, got):
    return {'tp': len(got & expected), 'fp': len(got - expected), 'fn': len(expected - got)}


def continuous(name, original, trust, bundle, digest, active, temp):
    control = controls[name]
    sequence = sequences[name]
    root = original.root
    assert (
        sequence
        == git(root, 'rev-list', '--first-parent', '-n', str(len(sequence)), sequence[0])
        .decode()
        .splitlines()
    )
    scope = control['scope']
    selected = {x.split('#')[1] for x in control['selectors']}
    old = definitions(root, sequence[-2], scope)
    new = definitions(root, sequence[-1], scope)
    assert selected <= set(old) & set(new)
    changed_names = {s for s in selected if old[s] != new[s]}
    policy = json.loads(trust.read_bytes())
    assert policy['domain'] == scope
    paths = {file: module for module, file in policy['modules'].items()}
    support = {f['id'] for f in active}
    args = ['--policy', trust, '--bundle', bundle, '--digest', digest]
    work = Client(root, temp / 'history', original.ref, original.exe)
    work.run('restore', *args)
    previous = sequence[0]
    observed = relations(work)
    gate = 'FALSE'
    rows = []
    for rev in sequence[1:] + list(reversed(sequence[:-1])) + [sequence[0]]:
        files = edited(root, previous, rev)
        if scope in files:
            assert {previous, rev} == set(sequence[-2:])
        names = changed_names if scope in files else set()
        work.ref = rev
        sync = work.run('sync', '--impact')
        r = sync['impact']
        actual = r['certain']
        assert set(actual['files']) == files
        modules = {paths[f] for f in files if f in paths}
        assert set(actual['modules']) == modules
        hits = {x['name'] for x in actual['symbols'] if x['file'] == scope} & selected
        assert names == hits, (name, rev, names, hits)
        expected = support if gate == 'FALSE' and rev == control['first'] else set()
        expired = {c['id'] for c in actual['claims'] if c['after']['status'] == 'stale'} & support
        assert expired == expected, (name, rev, expired, expected)
        next_gate = 'UNKNOWN' if expected else gate
        check = work.run('check', code=1 if next_gate == 'FALSE' else 3)
        assert check['truth'] == next_gate
        assert (check['truth'] != gate) == any(
            rule['id'] == 'default/isolate' and rule['before'] != rule['after'] for rule in actual['rules']
        )
        later = relations(work)
        reachable = upstream(files, observed) | upstream(files, later)
        possible = set(r['possible']['files'])
        assert reachable <= possible, (name, rev, reachable - possible)
        causes = r['possible']['byCause']
        assert sorted(possible) == sorted(f for fs in causes.values() for f in fs)
        assert set(causes['structural']) == reachable
        if causes['knowledge']:
            assert expired, (name, rev, causes)
        rows.append(
            dict(
                before=previous,
                after=rev,
                files=len(files),
                modules=len(modules),
                selectorEdits=sorted(names),
                expired=len(expired),
                gate=next_gate,
                allAgainstStatic=agreement(reachable, possible),
                structural=agreement(reachable, set(causes['structural'])),
                knowledgeReview=len(causes['knowledge']),
                unresolved=len(causes['unresolved']),
                possible=len(possible),
                ruleChanges=len(actual['rules']),
                candidateSymbols=len(r['possible']['symbols']),
            )
        )
        previous, observed, gate = rev, later, next_gate
    assert gate == 'UNKNOWN' and not work.run('knowledge')['items']
    assert not work.run('claim', 'list', '--active')['items']
    # A new CI process reads only the pinned base journal and two Git objects.
    ci = []
    for head in (sequence[0], control['first'], sequence[-1]):
        rc, result, cost = call(work.exe, ['pr', sequence[0], head, '--root', root, *args], ci=True)
        assert rc == (1 if head == sequence[0] else 3), (name, rc, str(result)[:300])
        assert result['base']['view'] == original.run('status')['view']
        assert result['head']['revision'] == head and result['previous']['truth'] == 'FALSE'
        assert set(result['impact']['certain']['files']) == edited(root, sequence[0], head)
        ci.append(dict(head=head, gate=result['truth'], exit=rc, **cost))
    return {'steps': rows, 'ci': ci, 'selected': len(selected), 'trace': work.trace}
