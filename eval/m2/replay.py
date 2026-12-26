"""Rebuild real answers in fresh states, once incrementally and once with --full."""

from argparse import ArgumentParser
import json
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from lab import RUN, OUT, HIST, GROUPS, EXTRA, base, client, load
from common import CLI, dump, encoded, sha, tree_digest


def mutations(arm):
    events = []
    for role in ('author', 'reviewer'):
        seat = RUN / (arm + '-' + role)
        for raw in (seat / 'traffic.jsonl').read_text().splitlines():
            r = json.loads(raw)
            if r['exit'] or r['args'][0] not in ('claim', 'task'):
                continue
            result = json.loads(r['stdout'])
            if 'receipt' in result:
                events.append((r, result, seat.name))
    return sorted(events, key=lambda tup: tup[1]['k'])


def apply(cli, arm, view):
    steps = []
    for r, want, seat in mutations(arm):
        assert r['view'] == view
        outcome = cli.run(
            *r['args'],
            '--key',
            RUN / base(arm) / (seat + '.pem'),
            '--expect-view',
            view,
            '--request',
            seat + '-' + str(r['n']),
        )
        assert outcome == want
        view = outcome['view']
        steps.append(sha(encoded(outcome)))
    return view, steps


def compare(cli, case, view, label):
    expected = load(OUT / case / (label + '.json'))
    try:
        with closing(cli.open()) as db:
            assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
            assert not db.execute('PRAGMA foreign_key_check').fetchall()
            hashes = tree_digest(db)
        for field, args in {
            'claimList': ['claim', 'list', '--limit', 50],
            'active': ['claim', 'list', '--active', '--brief', '--limit', 50],
            'coverage': ['coverage'],
            'check': ['check'],
            'abstained': ['queue', '--status', 'abstained', '--limit', 50],
            'writes': ['graph', '--kind', 'write', '--limit', 50],
        }.items():
            data = cli.run(*args, '--view', view, code=None)
            assert data == expected[field], field
            hashes[field] = sha(encoded(data))
        summaries = [x for x in expected['claimList']['items'] if x['predicate'] == 'summary']
        for f, item in zip(summaries, expected['summaries'], strict=True):
            for key, args in {
                'effects': ['effects', f['subject'], '--target', f['target'], '--effect', f['effect']],
                'export': ['export', '--from', f['subject'], '--to', f['target']],
            }.items():
                data = cli.run(*args, '--context', f['context'], '--view', view)
                assert data == item[key]
                hashes[key + f['id']] = sha(encoded(data))
    except AssertionError as e:
        raise AssertionError((case, label, str(e))) from e
    return sha(encoded(hashes))


def replay(case, root, compare_to=None, *, single=False):
    session = load(RUN / case / 'session.json')
    if compare_to is not None:
        # Keep archived CLI, original answers, and all issued identities untouched.
        session['cli'] = str(CLI)
    clients = [client(dict(session, db=str(root / kind))) for kind in ('incremental', 'full')]
    observations = []
    schedule = HIST if not single and GROUPS[case]['repo'] == 'saleor/saleor' else [GROUPS[case]['rev']]
    at = {1 if case == 'jsonB' else 0: case}
    at.update({(1 if key == 'stockAgain' else 6): key for key in EXTRA if base(key) == case})
    for i, revision in enumerate(schedule):
        pair = []
        expected = load(OUT / case / f'{i}-sync.json')['result']
        for f, c in enumerate(clients):
            c.ref = revision
            args = [] if i else ['--policy', RUN / case / 'policy.json']
            stats = c.run('sync', *args, *(['--full'] if f else []))
            for k in [
                'view',
                'revision',
                'files',
                'parsedFiles',
                'symbols',
                'stale',
                'invalidated',
                'g',
                'k',
            ]:
                assert stats[k] == expected[k], (i, k, stats[k], expected[k])
            view = stats['view']
            point = dict(sync=compare(c, case, view, f'{i}-initial'), events=[])
            if i in at:
                arm = at[i]
                view, point['events'] = apply(c, arm, view)
                point['post'] = compare(c, case, view, arm + '-final')
            noop = c.run('sync')
            assert noop['view'] == view and noop['parsed'] == noop['stale'] == noop['invalidated'] == 0
            pair.append(point)
        assert pair[0] == pair[1], (i, pair)
        observations.append(dict(index=i, rev=revision, incremental=pair[0], full=pair[1], noopParsed=0))
        print(case, i, 'same', len(pair[0]['events']), flush=True)
    reference = OUT / case / 'replay.json'
    if compare_to is None:
        dump(reference, observations)
    else:
        assert observations == load(reference), case
        dump(compare_to / case / 'replay.json', observations)


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--compare', type=Path, help='Use CANDIDATE and store identical replays separately')
    parser.add_argument('cases', nargs='*')
    args = parser.parse_args()
    if args.compare and args.compare.resolve() == OUT.resolve():
        parser.error('use a separate destination')
    for name in args.cases or GROUPS:
        if name not in GROUPS:
            parser.error('unexpected case')
        with TemporaryDirectory() as tmp:
            replay(name, Path(tmp), args.compare)
