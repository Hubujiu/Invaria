"""Independent P02/P04 reader. Does not import product code or trust graph labels."""

from base64 import urlsafe_b64encode
from collections import Counter
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess as sp


def sha(value):
    return hashlib.sha256(value).hexdigest()


def edge_id(kind, start, end, file, span, digest, claim=None):
    fields = [kind, start, end, file, span, digest, claim]
    raw = json.dumps(fields, ensure_ascii=False, separators=(',', ':')).encode()
    return 'e_' + urlsafe_b64encode(hashlib.sha256(raw).digest()).decode().rstrip('=')


def verify_quote(source, file, span, digest):
    first, col, end, last = span
    breaks = r'\r\n?|\n' if file.endswith('.py') else r'\r\n?|[\n\u2028\u2029]'
    starts = [0] + [m.end() for m in re.finditer(breaks, source)]
    start = len(source[: starts[first - 1]].encode('utf-16-le')) + 2 * (col - 1)
    finish = len(source[: starts[end - 1]].encode('utf-16-le')) + 2 * (last - 1)
    assert sha(source.encode('utf-16-le')[start:finish].decode('utf-16-le').encode()) == digest, (
        file,
        span,
    )


def observe(db, trusted):
    # The four fixed policies have literal file modules and no aliases.
    assert 'variants' not in trusted
    builtins = json.loads(
        sp.check_output(['node', '-p', 'JSON.stringify(require("node:module").builtinModules)'])
    )
    files = dict(db.execute('select file, issue from files'))
    expected, active, ids = {}, {}, Counter()
    for source, raw in db.execute('select file,data from links order by file,pos'):
        row = json.loads(raw)
        target = row.get('target')
        if row.get('gap') == 'package-or-alias' and row.get('request') in builtins:
            target = 'node:' + row['request']
        if row.get('gap') == 'target-gap' and row['request'].endswith('.json'):
            (candidate,) = row['candidates']
            if candidate.endswith('.json') and files[candidate] == 'unsupported':
                target = candidate
        if target:
            key = edge_id(row['kind'], source, target, source, row['span'], row['digest'])
            expected[key] = ('modules', source, target)
            ids[key] += 1
    for claim, raw, proof in db.execute(
        "select id,submission,proof from claims where review='confirmed' and applicability='current'"
    ):
        fact, quotes = json.loads(raw), json.loads(proof)
        if fact.get('extent', 'witness') != 'witness':
            continue
        active[claim] = fact
        for q in quotes:
            source = db.execute('select source from files where file=?', [q['file']]).fetchone()[0]
            assert sha(source.encode()) == q['sha']
            assert sha(source.encode()[slice(*q['bytes'])]) == q['digest']
            verify_quote(source, q['file'], q['span'], q['digest'])
        if fact['predicate'] == 'summary':
            continue
        start, end = 'symbol:' + fact['subject'], 'symbol:' + fact['target']
        site = quotes[0]
        key = edge_id(fact['predicate'], start, end, site['file'], site['span'], site['digest'], claim)
        diagram = {'call': 'calls', 'write': 'data', 'read': 'data', 'flow': 'data'}.get(
            fact['predicate'], 'architecture'
        )
        expected[key] = (diagram, start, end)
        ids[key] += 1
    return expected, ids, active


def verify(client, view, trust, name):
    query = ['--view', view]
    policy = json.loads(trust.read_bytes())
    with closing(client.open()) as db:
        expected, ids, active = observe(db, policy)
        data = client.run('export', '--kind', 'all', *query)
        assert not data['truncated'] and data['view'] == view
        assert ids == Counter(e['id'] for e in data['relations'])
        for e in data['relations']:
            assert expected[e['id']][1:] == (e['from'], e['to'])
            raw = db.execute('select source from files where file=?', [e['file']]).fetchone()[0]
            verify_quote(raw, e['file'], e['span'], e['digest'])
    diagrams = {d['kind']: d for d in data['diagrams']}
    assert set(diagrams) == {'architecture', 'modules', 'calls', 'data'}
    owners = {path: 'module:' + n for n, path in policy['modules'].items()}

    def group(file):
        return 'builtin' if file.startswith('node:') else owners.get(file, 'unassigned')

    expanded, diagram_ids = Counter(), set()
    for kind, d in diagrams.items():
        nodes = {n['id'] for n in d['nodes']}
        endpoints = set()
        for edge in d['edges']:
            diagram_ids.add(edge['id'])
            ends = edge['from'], edge['to']
            endpoints.update(ends)
            if edge['basis'] == 'policy':
                (entity,) = edge['proofs']
                assert edge['kind'] == 'owns' and ends == (
                    'module:' + policy['entities'][entity]['owner'],
                    'entity:' + entity,
                )
            else:
                for key in edge['proofs']:
                    graph, start, end = expected[key]
                    assert graph == kind and ends == (
                        (group(start), group(end)) if graph == 'modules' else (start, end)
                    )
                    expanded[key] += 1
        if kind in ('modules', 'architecture'):
            endpoints.update(owners.values())
        assert endpoints == nodes
    assert expanded == ids
    graph = []
    while True:
        page = client.run('graph', '--limit', 500, '--offset', len(graph), *query)
        graph.extend(page['edges'])
        if 'nextOffset' not in page:
            break
    assert graph == data['relations']
    (summary,) = (f for f in active.values() if f['predicate'] == 'summary')
    path = client.run(
        'graph',
        '--from',
        summary['subject'],
        '--to',
        summary['target'],
        '--context',
        summary['context'],
        *query,
    )
    assert path['pathTruth'] == 'TRUE' and [e['claim'] for e in path['edges']] == summary['requires']
    md = client.run('export', '--kind', 'all', '--format', 'md', *query)
    assert view in md and all(key in md for key in [*expanded, *diagram_ids, *active])
    sarif = client.run('export', '--format', 'sarif', *query)
    (run,) = sarif['runs']
    assert run['properties']['view'] == view
    rows = run['results']
    check = client.run('check', *query, code=1)
    expected_diagnostics = [
        (r['ruleId'], r['variant'], level, e)
        for r in check['rules']
        for level, field in [('error', 'witnesses'), ('warning', 'gaps')]
        for e in r[field]
    ]
    assert [
        (r['ruleId'], r['properties']['variant'], r['level'], r['properties']['evidence']) for r in rows
    ] == expected_diagnostics
    for r in rows:
        e = r['properties']['evidence']
        if 'span' in e:
            site = r['locations'][0]['physicalLocation']
            assert site['artifactLocation']['uri'] == e['file']
            assert site['region']['startLine'] == e['span'][0] and e['file'] + ':' + str(e['span'][0]) in md
    if 'M3_DOCS' in os.environ:
        folder = Path(os.environ['M3_DOCS'])
        folder.mkdir(exist_ok=True)
        (folder / (name + '.md')).write_text(md)
        (folder / (name + '.sarif')).write_text(json.dumps(sarif))
    return dict(
        edges=len(graph),
        traceable=sum(expanded.values()),
        graphEdges=len(diagram_ids),
        path=len(path['edges']),
        diagnostics=len(rows),
        mdBytes=len(md.encode()),
        records=len(data['knowledge']),
        missing=0,
        extra=0,
    )
