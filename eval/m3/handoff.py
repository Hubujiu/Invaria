"""Replay study journals on Git objects and new state directories, without the study's private keys."""

from argparse import ArgumentParser
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import Client, dump, encoded, sha
from field import isolate, tables
from field_history import continuous
from proofs import verify

HERE = Path(__file__).resolve().parent
SEATS = {'python-diskcache': 'pine', 'huey': 'sage', 'bullmq': 'jade', 'django-oscar': 'fern'}
PINS = HERE / 'handoff.json'


def read(path):
    return json.loads(path.read_bytes())


def protect(source, dest):
    with dest.open('xb') as output:
        dest.chmod(0o600)
        output.write(source.read_bytes())


def export(panel, name, dest, temp, view):
    """Collection only. Upgrade an online copy, never the original."""
    d = read(panel / 'state.json')
    assert Path(d['root']).name == name
    old = Client(d['root'], Path(d['db']), d['rev'], d['cli'])
    before = tables(old)
    c = Client(d['root'], temp / 'stage', d['rev'])
    c.state.mkdir(mode=0o700)
    with closing(old.open()) as db, closing(sqlite3.connect(c.state / 'index.sqlite')) as copy:
        db.backup(copy)
    sync = c.run('sync')
    assert sync['view'] == view and not sync['parsed'] and not sync['stale']
    dest.mkdir(parents=True)
    policy = dest / 'policy.json'
    protect(panel / 'trusted.json', policy)
    journal = dest / 'journal.json'
    saved = c.run('backup', '--view', view, '--out', journal)
    assert saved['digest'] == sha(journal.read_bytes()) and before == tables(old)
    return dict(
        revision=d['rev'],
        view=view,
        events=saved['k'],
        claims=saved['claims'],
        digest=saved['digest'],
        policy=sha(policy.read_bytes()),
    )


def replay_neutral(client, report):
    trace = read(report / 'transfer/panels/quartz/history.json')
    seq = read(HERE / 'transfer-history.json')

    def compare(expected):
        # head.meta embeds this machine's repository and policy paths. Compare the seven
        # portable tables byte-for-byte, and all public version fields via restore/sync.
        observed = tables(client)
        assert observed.keys() == expected.keys() and len(observed) == 8
        assert all(observed[k] == expected[k] for k in observed if k != 'head')

    compare(trace['start'])
    assert client.ref == seq[0]
    for rev, step in zip(seq[1:] + seq[-2::-1] + seq[:1], trace['runs'][0]['walk'], strict=True):
        client.ref = rev
        assert client.run('sync') == step['sync']
        compare(step['tree'])
        assert client.run('check', code=3)['truth'] == step['truth'] == 'UNKNOWN'
        active = client.run('claim', 'list', '--active', '--view', step['view'])['items']
        assert sorted(row['id'] for row in active) == step['live']


def check(name, pin, report, git_root, temp, score, walk):
    folder = report / 'journals' / name
    policy, journal = temp / 'policy', temp / 'journal'
    protect(folder / 'policy.json', policy)
    protect(folder / 'journal.json', journal)
    assert sha(policy.read_bytes()) == pin['policy'] and sha(journal.read_bytes()) == pin['digest']
    root = temp / 'isolated'
    isolate(git_root / name, root)
    c = Client(root, temp / 'restored', pin['revision'])
    receipt = c.run('restore', '--bundle', journal, '--digest', pin['digest'], '--policy', policy)
    assert all(receipt[key] == pin[key] for key in ('view', 'revision', 'claims', 'digest'))
    assert receipt['k'] == pin['events']
    assert c.run('backup', '--out', temp / 'second')['digest'] == pin['digest']
    published = c.run('knowledge', '--view', receipt['view'])
    if score is None:
        sample = read(report / 'transfer/panels/quartz/read.json')['observed']
        assert published == sample['knowledge']
        assert c.run('check', code=3) == sample['check']
        if walk:
            replay_neutral(c, report)
        return
    assert sha(encoded(published['items'][0])) == score['record']
    assert verify(c, receipt['view'], policy, name) == score['projection']
    md = c.run('export', '--kind', 'all', '--format', 'md', '--view', receipt['view'])
    assert md == (report / 'projections' / (name + '.md')).read_text()
    assert c.run('export', '--format', 'sarif') == read(report / 'projections' / (name + '.sarif'))
    if walk:
        claims = c.run('claim', 'list', '--active')['items']
        later = continuous(name, c, policy, journal, pin['digest'], claims, temp)
        old = score['history']
        assert later['steps'] == old['steps'] and later['selected'] == old['selected']
        for a, b in zip(later['ci'], old['ci'], strict=True):
            assert all(a[k] == b[k] for k in ('head', 'exit', 'gate'))


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('repositories', type=Path)
    parser.add_argument('--only', choices=[*SEATS, 'django-redis'])
    parser.add_argument('--walk', action='store_true')
    parser.add_argument('--collect', nargs=2, type=Path, metavar=('M2_SEATS', 'NEW_SEATS'))
    args = parser.parse_args()
    os.environ.pop('M3_DOCS', None)
    rows = {r['project']: r for r in read(args.report / 'field.json')}
    assert set(SEATS) == set(rows)
    pins = {} if args.collect else read(PINS)
    names = [*SEATS, 'django-redis']
    if args.collect:
        assert not args.only
    else:
        assert set(pins) == set(names)
    for name in [args.only] if args.only else names:
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            score = rows.get(name)
            if args.collect:
                prior, neutral = args.collect
                if score:
                    seat, view = prior / SEATS[name], score['migratedView']
                else:
                    seat = neutral / 'quartz'
                    view = read(args.report / 'transfer/panels/quartz/read.json')['observed']['claims'][
                        'view'
                    ]
                pins[name] = export(seat, name, args.report / 'journals' / name, path, view)
            check(name, pins[name], args.report, args.repositories, path, score, args.walk)
            print(name, pins[name]['events'], pins[name]['view'], flush=True)
    if args.collect:
        dump(PINS, pins)


if __name__ == '__main__':
    main()
