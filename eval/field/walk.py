"""Replay signed actions and compare incremental vs forced parsing on real commit walks.
Requires private ephemeral test identities. Does not mutate the original panel.
"""

from contextlib import closing
import json
import sqlite3
import sys
import tempfile
from pathlib import Path

from panel import ARMS, HERE, LAB, cli, dump, git, paths, read, roles
from common import tree_digest, state_bytes, sha, encoded


def digest(c):
    with closing(c.open()) as db:
        return tree_digest(db)


def at(c, view, version):
    def query(*args):
        r = c.run(*args, '--view', view, code=None)
        assert r.get('view') == view, (args, str(r)[:200])
        return r

    result = dict(
        claims=query('claim', 'list', '--limit', 50),
        active=query('claim', 'list', '--active', '--brief', '--limit', 50),
        check=query('check'),
        graph=query('graph', '--kind', 'write'),
        calls=query('graph', '--kind', 'call'),
        effects=[],
    )
    if version == 'candidate':
        result['knowledge'] = query('knowledge')
    for item in result['claims']['items']:
        if item['predicate'] == 'summary':
            # A removed declaration has no callable symbol. Check this separately.
            args = [
                'effects',
                item['subject'],
                '--target',
                item['target'],
                '--context',
                item['context'],
                '--effect',
                item['effect'],
            ]
            value = c.run(*args, '--view', view, code=None)
            if value.get('view') != view:
                assert not item['active'] and c.trace[-1]['exit'] != 0
            result['effects'].append(value)
    return result


def inspect(data, *, neutral=False):
    rows = data['claims']['items']
    live = {f['id']: f for f in rows if f['active']}
    assert set(live) == {f['id'] for f in data['active']['items']}
    for item in live.values():
        assert (
            item['applicability'] == 'current'
            and item['review'] == 'confirmed'
            and item['evidenceStatus'] == 'valid'
        )
        assert set(item['requires']) <= set(live)
    rules = data['check']['rules']
    if neutral:
        assert not rules and data['check']['truth'] == 'UNKNOWN'
        witnesses = []
    else:
        assert len(rules) == 1 and rules[0]['ruleId'] == 'isolate'
        witnesses = sorted(w['claim'] for w in rules[0]['witnesses'])
        assert data['check']['truth'] == ('FALSE' if witnesses else 'UNKNOWN')
        assert all(
            live[i]['predicate'] == 'write' and live[i]['to'] == rules[0]['scope']['binding']
            for i in witnesses
        )
    edges = {}
    for key, kind in [('calls', 'call'), ('graph', 'write')]:
        edges[kind] = sorted(e['claim'] for e in data[key]['edges'])
        assert edges[kind] == sorted(
            f['id'] for f in live.values() if f['predicate'] == kind and f['extent'] == 'witness'
        )
    if 'knowledge' in data:
        assert sorted(i['id'] for i in data['knowledge']['items']) == sorted(
            f['id'] for f in live.values() if f.get('notes')
        )
    for effects in data['effects']:
        for item in effects.get('items', []):
            assert item['id'] in live and set(item['path']) <= set(live)
    return dict(
        view=data['claims']['view'],
        live=sorted(live),
        truth=data['check']['truth'],
        witnesses=witnesses,
        edges=edges,
        stale={f['id']: f['reasons'] for f in rows if f['applicability'] == 'stale'},
        evidence={k: sha(encoded(f['evidence'])) for k, f in live.items()},
        projection=sha(encoded(data)),
    )


def signed(out):
    for stage in read(out / 'stages.json'):
        role = roles[stage]
        for line in (out / 'seats' / role / 'calls.jsonl').read_text().splitlines():
            r = json.loads(line)
            if (
                r['stage'] == stage
                and not r['exit']
                and ' '.join(r['args'][:2])
                in {
                    'task open',
                    'task abstain',
                    'claim propose',
                    'claim approve',
                    'claim reject',
                    'claim return',
                }
            ):
                yield role, r


def reset_client(base, dest):
    return cli(dict(base, db=str(dest)))


def replay(c, folder, out, force):
    result = c.run('sync', '--policy', folder / 'trusted.json', *(['--full'] if force else []))
    assert result == read(out / 'sync.json')['result']
    view = result['view']
    n = 0
    for role, r in signed(out):
        assert r['view'] == view
        event = c.run(
            *r['args'],
            '--key',
            folder / (role + '.pem'),
            '--expect-view',
            view,
            '--request',
            role + '-' + str(r['n']),
        )
        assert event == json.loads(r['stdout'])
        view = event['view']
        n += 1
    return view, n


def control(c, folder, initial, version, *, neutral=False):
    before = inspect(initial, neutral=neutral)
    # Keep the prescribed witness missing even if the panel chose a different write.
    # Exercise revocation of that other decision as an unscored control as well.
    writes = before['witnesses'] or before['edges']['write']
    if not writes:
        return dict(result='missing-witness')
    assert len(writes) == 1
    change = c.run(
        'claim',
        'revoke',
        writes[0],
        '--expect-view',
        before['view'],
        '--key',
        folder / 'reviewer.pem',
        '--request',
        'control-revoke',
        '--reason',
        'SIMULATION in a separate database',
    )
    view = change['view']
    after = at(c, view, version)
    state = inspect(after, neutral=neutral)
    # The approved set may contain an additional independent assertion.
    # Only the revoked witness and its transitive dependents may disappear.
    retired = set(writes)
    while True:
        previous = len(retired)
        retired.update(
            f['id']
            for f in initial['claims']['items']
            if f['active'] and retired.intersection(f['requires'])
        )
        if len(retired) == previous:
            break
    assert state['truth'] == 'UNKNOWN'
    assert set(state['live']) == set(before['live']) - retired
    c.run('sync', '--full')
    assert at(c, view, version) == after
    return dict(
        result='withdrawn' if neutral or before['witnesses'] else 'missing-witness',
        state=state,
        wire=json.dumps(change, ensure_ascii=False, separators=(',', ':')),
        cost=c.trace,
    )


def round_trip(arm, temp, *, sequence=None, neutral=False):
    project, version = ARMS[arm]
    folder, out = paths(arm)
    base = read(folder / 'state.json')
    original = cli(base)
    initial = read(out / 'read.json')['observed']
    start = digest(original)
    if sequence is None:
        sequence = read(HERE / 'history.json')[project]
    assert sequence[0] == base['rev']
    assert (
        git(original.root, 'rev-list', '--first-parent', '-n', str(len(sequence)), sequence[0])
        .decode()
        .splitlines()
        == sequence
    )
    revs = sequence[1:] + list(reversed(sequence[:-1])) + sequence[:1]
    results = []
    for force in (False, True):
        c = reset_client(base, temp / str(force))
        view, n = replay(c, folder, out, force)
        assert view == base['view'] and digest(c) == start
        assert at(c, view, version) == initial
        rows = []
        prev = inspect(initial, neutral=neutral)
        for i, rev in enumerate(revs):
            c.ref = rev
            c.trace = []
            sync = c.run('sync', *(['--full'] if force else []))
            assert sync['revision'] == rev
            current = inspect(at(c, sync['view'], version), neutral=neutral)
            row = dict(ref=rev, files=sync['files'], g=sync['g'], k=sync['k'], tree=digest(c), **current)
            assert set(current['live']) <= set(prev['live'])
            assert set(prev['stale']) <= set(current['stale'])
            if force:
                match = results[0]['walk'][i]
                assert row == {k: match[k] for k in row}, (i, [k for k in row if row[k] != match[k]])
            if i == len(revs) - 1:
                assert current == prev and row['tree'] == rows[-1]['tree']
            rows.append(dict(row, sync=sync, cost=c.trace, dbBytes=state_bytes(c.state)))
            prev = current
            if i % 10 == 0:
                print(arm, 'full' if force else 'inc', i + 1, len(revs), len(current['live']), flush=True)
        results.append(dict(replayed=n, full=force, walk=rows))
    copy = reset_client(base, temp / 'copy')
    copy.state.mkdir(mode=0o700)
    with closing(original.open()) as db, closing(sqlite3.connect(copy.state / 'index.sqlite')) as shadow:
        db.backup(shadow)
    revoked = control(copy, folder, initial, version, neutral=neutral)
    assert digest(original) == start
    dump(
        out / 'history.json',
        dict(start=start, initial=inspect(initial, neutral=neutral), runs=results, revoke=revoked),
    )
    print(arm, len(revs), n, revoked['result'], flush=True)


if __name__ == '__main__':
    for arm in sys.argv[1:] or ARMS:
        with tempfile.TemporaryDirectory(dir=LAB / 'tmp') as temp:
            round_trip(arm, Path(temp))
