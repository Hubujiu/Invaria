"""End-to-end CLI governance. Every successful transition is also run with a full reparse."""

import copy
import json
from contextlib import closing
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory

from common import Client, PROJECT, SPEC, dump, encoded, sha, tree_digest
from pilot import arguments, proposal, setup
from score import exact, score_bad, score_gate, score_view, truth_for, ACTIONS

RUNS = SPEC['runs']
out = Path(sys.argv[1])
bad = []
results = {}
transitions = []


def observe(db):
    return sha(encoded(tree_digest(db)))


def formal_edges(db):
    edges = []
    for f, d in db.execute('SELECT file,data FROM links WHERE gap IS NULL ORDER BY file,pos'):
        x = json.loads(d)
        edges.append((x['kind'], f, x['target'], f, tuple(x['span']), x['digest']))
    for submission, proof in db.execute(
        "SELECT submission,proof FROM claims WHERE applicability='current' AND review='confirmed'"
    ):
        s = json.loads(submission)
        p = json.loads(proof)[0]
        edges.append(
            (
                'write',
                'symbol:' + s['subject'],
                'symbol:' + s['target'],
                p['file'],
                tuple(p['span']),
                p['digest'],
            )
        )
    for _, _, _, file, span, digest in edges:
        text = db.execute('SELECT source FROM files WHERE file=?', (file,)).fetchone()[0]
        lines = text.splitlines(keepends=True)
        a, b, c, d = span
        get = lambda line, col: lines[line - 1].encode('utf-16-le')[: 2 * (col - 1)].decode('utf-16-le')
        frag = ''.join(lines[a - 1 : c - 1]) + get(c, d)
        assert digest == sha(frag[len(get(a, b)) :].encode()), (file, span)
    return edges


class Pair:
    def __init__(self, folder, root, policy=None, ref=None):
        self.folder = folder
        self.root = root
        self.a = Client(root, folder / 'incremental', ref)
        self.b = Client(root, folder / 'rebuild', ref)
        self.p = folder / 'trusted.json'
        if policy is not None:
            dump(self.p, policy)
        self.has_policy = policy is not None
        self.stage('initial')

    def same(self, label):
        with closing(self.a.open()) as inc, closing(self.b.open()) as full:
            i, f = tree_digest(inc), tree_digest(full)
            assert i == f, (label, [k for k in i if i[k] != f[k]])
            transitions.append(
                {
                    'at': label,
                    'g': self.head['g'],
                    'view': self.head['view'],
                    'inc': sha(encoded(i)),
                    'full': sha(encoded(f)),
                }
            )

    def stage(self, label):
        args = ['sync', *(['--policy', self.p] if self.has_policy else [])]
        self.head = self.a.run(*args)
        b = self.b.run(*args, '--full')
        assert self.head['view'] == b['view'], (label, self.head, b)
        self.same(label)

    def query(self, *args, code=0):
        a = self.a.run(*args, code=code)
        b = self.b.run(*args, code=code, ci=True)
        assert a == b, (args, str(a)[:200], str(b)[:200])
        return a

    def event(self, action, request, claim=None, id=None):
        args = arguments(self.folder, self.head['view'], action, request, id)
        data = encoded({'batch': [claim]}) if claim else None
        a = self.a.run(*args, stdin=data)
        b = self.b.run(*args, stdin=data)
        assert a == b
        self.head = a
        self.same(request)
        return a['receipt']['ids'][0]

    def check(self, name):
        assert name not in results
        expected = SPEC['gates'][name][0]
        code = ACTIONS[truth_for(expected)][0]
        rows = []
        for i in range(RUNS):
            client = self.b if i % 2 else self.a
            args = ['check']
            if i % 3 == 1:
                args += ['--view', self.head['view']]
            if i % 3 == 2:
                args = ['--json', 'check']
            data = client.run(*args, code=code, ci=i % 4 in (1, 2))
            rows.append([client.trace[-1]['exit'], data])
            assert data['view'] == self.head['view']
        if RUNS == SPEC['runs']:
            verdict = score_gate(name, rows)
        else:
            assert {r['ruleId']: r['truth'] for r in data['rules']} == expected
            verdict = data['truth']
        graph = self.query('graph')
        claims = self.query('claim', 'list')
        md = self.query('export', '--format', 'md')
        packed = self.query('export')
        assert packed['graph'] == {k: graph[k] for k in packed['graph']}
        assert packed['check'] == {k: data[k] for k in ('rules', 'truth', 'verdict', 'gaps')}
        with closing(self.a.open()) as db:
            formal = formal_edges(db)
        n = score_view(name, data, graph, claims, md, formal)
        work = self.query('queue')
        results[name] = dict(
            truth=verdict,
            exit=code,
            formal=n,
            view=data['view'],
            tasks=work['total'],
            active=sum(x['active'] for x in claims['items']),
            runs=len(rows),
            unique=len({sha(encoded(r)) for r in rows}),
        )
        dump(
            out / 'cases' / (name + '.json'),
            {
                'check': data,
                'runs': [sha(encoded(r)) for r in rows],
                'graph': graph,
                'claims': claims,
                'queue': work,
                'formal': formal,
                'markdown': md,
            },
        )
        print(name, verdict, n, flush=True)
        return data

    def negative(self, label, args, body=None):
        with closing(self.a.open()) as db:
            before = observe(db)
        error = self.a.run(*args, code=2, stdin=body)['error']['code']
        with closing(self.a.open()) as db:
            after = observe(db)
        assert before == after, (label, error)
        bad.append({'case': label, 'error': error, 'before': before, 'after': after, 'exit': 2})

    def active(self):
        return [r for r in self.query('claim', 'list')['items'] if r['active']]


def static():
    base = {
        'schema': 4,
        'forbidImports': {'ordersNoLedger': {'from': 'src/orders/**', 'to': 'src/ledger/**'}},
    }
    primary = 'src/orders/a.ts'
    files = {
        'src/ledger/index.ts': 'export const stock = new Map()',
        primary: 'export function f() { return 2 }',
        'other.go': 'package x',
    }
    cases = {
        'no-policy': (None, files),
        'no-rules': ({'schema': 4}, files),
        'empty-scope': (base, {'src/ledger/index.ts': 'export const x=1'}),
        'unparsed': (base, {**files, primary: 'function fail('}),
        'unresolved': (base, {**files, primary: "import '../missing'"}),
        'ambiguous': (
            base,
            {**files, primary: "import '../ledger/index'", 'src/ledger/index.js': 'export const stock=3'},
        ),
        'dynamic': (base, {**files, primary: 'export const load = (name:string)=>import(name)'}),
        'missing-variant': ({**base, 'requiredVariants': ['default', 'prod']}, files),
        'clean-boundary': (base, files),
    }
    owner = {
        'schema': 4,
        'domain': 'src/**',
        'modules': {'inventory': 'src/ledger'},
        'entities': {'stock': {'owner': 'inventory', 'binding': 'src/ledger/index.ts#stock'}},
        'rules': [{'id': 'onlyInventoryWrites', 'kind': 'ownerWrite', 'entity': 'stock'}],
    }
    cases['missing-binding'] = (owner, {'src/ledger/index.ts': 'export const quantity=3'})
    cases['unassigned'] = (owner, files)
    cases['closed-owner'] = (
        owner,
        {
            'src/ledger/index.ts': files['src/ledger/index.ts']
            + '\nexport function write() { stock.set(1,2) }'
        },
    )
    for name, (policy, tree) in cases.items():
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            work = folder / 'work'
            for file, text in tree.items():
                target = work / file
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text)
            pair = Pair(folder, work, policy)
            pair.check(name)

    for label, rule, source, target, request in [
        ('database', 'databaseOwner', 'compiler/app.mjs', 'compiler/core/store.mjs', 'node:sqlite'),
        ('operations', 'independentOperations', 'compiler/ops/a.mjs', 'compiler/ops/b.mjs', './b.mjs'),
        (
            'languages',
            'neutralLanguages',
            'compiler/plugins/builtin/languages/a.mjs',
            'compiler/plugins/builtin/frameworks/b.mjs',
            '../frameworks/b.mjs',
        ),
    ]:
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            work = folder / 'work'
            declaration = json.loads((PROJECT / 'eval/m1/frozen/manifest.json').read_bytes())['R0']['rules'][
                rule
            ]
            policy = {'schema': 4, 'forbidImports': {rule: declaration}}
            for file in (source, target):
                (work / file).parent.mkdir(parents=True, exist_ok=True)
                (work / file).write_text('export const x=1')
            if label == 'database':
                (work / target).write_text("import 'node:sqlite'")
            pair = Pair(folder, work, policy)
            pair.check(label + '-legal')
            (work / source).write_text("import '" + request + "'")
            pair.stage('violate-' + label)
            r = pair.check(label + '-illegal')['rules'][0]
            assert (
                r['ruleId'] == rule
                and r['witnesses'][0]['file'] == source
                and r['witnesses'][0]['span'][0] == 1
            )


def invalid(pair, claim):
    def edit(label, step):
        item = copy.deepcopy(claim)
        step(item)
        args = arguments(pair.folder, pair.head['view'], 'submit', label)
        pair.negative(label, args, encoded({'batch': [item]}))

    for label, field, value in [
        ('unknown-id', 'subject', 's_not_found'),
        ('wrong-target', 'target', claim['subject']),
        ('wrong-subject', 'subject', claim['target']),
        ('wrong-task', 'task', 't_not_found'),
        ('unknown-schema', 'schema', 2),
        ('wrong-variant', 'variant', 'dev'),
        ('unknown-field', 'trust', 'root'),
        ('forged-complete', 'complete', True),
        ('wrong-kind', 'predicate', 'no-effect'),
    ]:
        edit(label, lambda x: x.update({field: value}))
    for label, field, value in [
        ('wrong-file', 'file', 'src/ledger/index.ts'),
        ('wrong-bytes', 'bytes', [0, 1]),
        ('wrong-digest', 'digest', 'abc'),
        ('wrong-role', 'role', 'target'),
    ]:
        edit(label, lambda x: x['evidence'][0].update({field: value}))
    edit('missing-hop', lambda x: x['evidence'].pop(2))
    pair.negative(
        'wrong-view', arguments(pair.folder, 'v_other', 'submit', 'wrong-view'), encoded({'batch': [claim]})
    )
    pair.negative(
        'mixed-batch',
        arguments(pair.folder, pair.head['view'], 'submit', 'mixed-batch'),
        encoded({'batch': [claim, {**claim, 'task': 't_bad'}]}),
    )
    pair.negative(
        'duplicate-key',
        arguments(pair.folder, pair.head['view'], 'submit', 'duplicate-key'),
        b'{"batch":[],"\\u0062atch":' + encoded([claim]) + b'}',
    )


def market_lifecycle():
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        root, policy, _ = setup(folder, 'market', inject=False)
        pair = Pair(folder, root, policy)
        pair.check('market-clean')
        path = pair.query('graph', '--from', 'src/orders/checkout.ts', '--to', 'src/ledger/index.ts')
        assert (
            path['pathTruth'] == 'TRUE'
            and len(path['path']) == 3
            and all(e['kind'] == 'import' for e in path['edges'])
        )
        target = root / SPEC['market']['path']
        original = SPEC['market']['injection']
        target.write_text(original)
        pair.stage('inject')
        r = pair.check('market-injected')
        assert (
            next(x for x in r['rules'] if x['ruleId'] == 'ordersNoLedger')['witnesses'][0]['file']
            == SPEC['market']['path']
        )
        c = proposal(pair.a, 'market')
        invalid(pair, c)
        view = pair.head['view']
        id = pair.event('submit', 'author-1', c)
        replay = pair.a.run(*arguments(folder, view, 'submit', 'author-1'), stdin=encoded({'batch': [c]}))
        assert replay['replayed'] and replay['view'] == pair.head['view']
        pair.check('market-proposed')
        from pilot import issue

        issue(folder, 'stranger', 'reviewer')
        for label, person, claim in [
            ('self-approval', 'author', id),
            ('untrusted-review', 'stranger', id),
            ('wrong-claim', 'reviewer', 'c_bad'),
        ]:
            pair.negative(label, arguments(folder, pair.head['view'], 'approve', label, claim, person))
        pair.negative('key-reused', arguments(folder, pair.head['view'], 'approve', 'author-1', id))
        pair.event('approve', 'review-1', id=id)
        pair.check('market-reviewed')
        write = pair.query('graph', '--from', 'symbol:' + c['subject'], '--to', 'symbol:' + c['target'])
        assert write['pathTruth'] == 'TRUE' and write['edges'][0]['claim'] == id
        target.write_text(
            '// reposition\r\n'
            + original.replace('stock.set(sku, 0)', 'stock.set( sku, 0 )').replace('\n', '\r\n')
        )
        pair.stage('trivia')
        pair.check('market-trivia')
        assert pair.active()[0]['evidence'][0]['span'][0] == 3
        (root / 'docs.md').write_text('Independent change')
        pair.stage('documentation')
        pair.check('market-docs')
        target.write_text(original.replace('0)', '99)'))
        pair.stage('body')
        pair.check('market-body')
        pair.negative('stale-review', arguments(folder, pair.head['view'], 'approve', 'stale-review', id))
        target.write_text(original)
        pair.stage('rollback')
        pair.check('market-rollback')
        for change in ['candidate', 'policy', 'revoked']:
            id = pair.event('submit', 'author-' + change, proposal(pair.a, 'market'))
            pair.event('approve', 'review-' + change, id=id)
            assert pair.active()[0]['id'] == id
            if change == 'candidate':
                other = root / 'src/inventory/second.ts'
                other.write_text('export const stock = new Map()')
                pair.stage(change)
            if change == 'policy':
                changed = copy.deepcopy(policy)
                del changed['principals']['reviewer']
                dump(pair.p, changed)
                pair.a.run('graph', code=2)
                pair.stage(change)
            if change == 'revoked':
                pair.event('revoke', 'revoke-1', id=id)
            pair.check('market-' + change)
            if change == 'candidate':
                other.unlink()
                pair.stage('candidate-rollback')
            if change == 'policy':
                dump(pair.p, policy)
                pair.stage('policy-rollback')
            assert not pair.active()
        target.unlink()
        pair.stage('remove')
        pair.check('market-fixed')
        dump(out / 'market-paths.json', {'imports': path, 'conditionalWrite': write})


def lowdb_history():
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        root, policy, ref = setup(folder, 'lowdb')
        pair = Pair(folder, root, policy, ref)
        c = proposal(pair.a, 'lowdb')
        id = pair.event('submit', 'lowdb-author', c)
        pair.event('approve', 'lowdb-review', id=id)
        pair.check('lowdb-reviewed')
        steps = []
        for phase, expected in zip(['start', 'unchanged', 'changed', 'start'], SPEC['lowdb']['expect']):
            rev = SPEC['lowdb'][phase]
            pair.a.ref = pair.b.ref = rev
            pair.stage('lowdb-' + phase)
            fact = pair.query('claim', 'show', id)['items'][0]
            assert fact['active'] == (expected == 'active')
            if phase == 'changed':
                pair.check('lowdb-changed')
            steps.append(
                {'rev': rev, 'expected': expected, 'active': fact['active'], 'reasons': fact['reasons']}
            )
        pair.check('lowdb-rollback')
        dump(out / 'lowdb-facts.json', steps)


def self_check():
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        root = folder / 'work'
        shutil.copytree(PROJECT / 'src', root / 'src', ignore=shutil.ignore_patterns('node_modules'))
        policy = json.loads((PROJECT / 'invaria.json').read_bytes())
        pair = Pair(folder, root, policy)
        states = []
        file = root / 'src/cli.mjs'
        original = file.read_text()
        for code, expected, text in [
            (3, 'TRUE', original),
            (1, 'FALSE', original + "\nimport 'node:sqlite'\n"),
            (3, 'TRUE', original),
        ]:
            file.write_text(text)
            pair.stage('self-' + expected)
            result = pair.query('check', code=code)
            db = next(x for x in result['rules'] if x['ruleId'] == 'databaseOwner')
            assert db['truth'] == expected, db
            if code == 1:
                assert db['witnesses'][0]['file'] == 'src/cli.mjs'
            assert pair.head['parsedFiles'] == len(list((root / 'src').rglob('*.mjs')))
            states.append(result)
        dump(out / 'self.json', states)


if __name__ == '__main__':
    if '--smoke' in sys.argv:
        RUNS = 1
    market_lifecycle()
    lowdb_history()
    self_check()
    static()
    exact(list(results), SPEC['gates'])
    score_bad(bad)
    dump(out / 'summary.json', dict(cases=results, invalid=bad, transitions=transitions))
    print('cases', len(results), 'invalid', len(bad), 'transactions', len(transitions))
