"""Rebuild copies of the four M2 field journals with a clean executable. Private inputs stay local."""

from contextlib import closing
from pathlib import Path
import json
import shutil
import sqlite3
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from field_history import continuous
from proofs import verify
from common import Client, dump, encoded, git, sha, tree_digest


def tables(client):
    with closing(client.open()) as db:
        return tree_digest(db)


def projection(client):
    return {
        'truth': client.run('check', code=None)['truth'],
        'records': client.run('knowledge')['items'],
        'active': client.run('claim', 'list', '--active')['items'],
    }


def isolate(source, dest):
    dest.mkdir()
    git(dest, 'init', '--quiet')
    objects = git(source, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
    (dest / '.git/objects/info/alternates').write_bytes(objects)


def run(folder, temp):
    data = json.loads((folder / 'state.json').read_bytes())
    root, rev = Path(data['root']), data['rev']
    src = Client(root, Path(data['db']), rev, Path(data['cli']))
    original = tables(src)
    old = projection_read_only(src, data['view'])
    stage = Client(root, temp / 'stage', rev)
    stage.state.mkdir(mode=0o700)
    with closing(src.open()) as source, closing(sqlite3.connect(stage.state / 'index.sqlite')) as dest:
        source.backup(dest)
    fresh = stage.run('sync')
    assert fresh['view'] != data['view'] and fresh['parsed'] == fresh['stale'] == 0
    upgraded = projection(stage)
    assert upgraded['records'] == old['records'] and upgraded['active'] == old['active']
    assert len(upgraded['records']) == 1 and upgraded['truth'] == 'FALSE'
    assert all(value == original[key] for key, value in tables(stage).items() if key != 'head')
    bundle = temp / 'journal'
    saved = stage.run('backup', '--view', fresh['view'], '--out', bundle)
    assert saved['digest'] == sha(bundle.read_bytes())
    isolate(root, temp / 'clone')
    trust = temp / 'policy'
    shutil.copyfile(folder / 'trusted.json', trust)
    trust.chmod(0o600)
    cold = Client(temp / 'clone', temp / 'cold', rev)
    assert cold.run('check', '--policy', trust, code=3, ci=True)['truth'] == 'UNKNOWN'
    clean = Client(temp / 'clone', temp / 'new', rev)
    args = ['--bundle', bundle, '--digest', saved['digest'], '--policy', trust]
    receipt = clean.run('restore', *args, ci=True)
    assert receipt['view'] == fresh['view'] and upgraded == projection(clean)
    assert clean.run('backup', '--out', temp / 'copy')['digest'] == saved['digest']
    proof = tables(clean)
    assert all(value == original[key] for key, value in proof.items() if key != 'head')
    clean.run('restore', *args, code=2)
    assert proof == tables(clean)
    scores = verify(clean, receipt['view'], trust, root.name)
    trail = continuous(root.name, clean, trust, bundle, saved['digest'], upgraded['active'], temp)
    assert proof == tables(clean)
    account = upgraded['records'][0]
    atom = next(f for f in upgraded['active'] if f['predicate'] == 'write')
    decision = clean.run(
        'claim',
        'revoke',
        atom['id'],
        '--key',
        folder / 'reviewer.pem',
        '--request',
        'm3-revoke',
        '--expect-view',
        receipt['view'],
        '--reason',
        'Exercise removal of an underlying witness on a private copy.',
    )
    assert decision['invalidated'] >= 1
    archived = clean.run('backup', '--out', temp / 'revoked')
    later = Client(temp / 'clone', temp / 'later', rev)
    later.run('restore', '--bundle', bundle, '--digest', archived['digest'], '--policy', trust, code=2)
    assert not later.state.exists()
    later.run('restore', '--bundle', temp / 'revoked', '--digest', archived['digest'], '--policy', trust)
    assert later.run('check', code=3)['truth'] == 'UNKNOWN'
    assert not later.run('knowledge')['items']
    assert not later.run('graph', '--kind', 'write')['edges']
    assert later.run('history')['items'] == clean.run('history')['items']
    assert original == tables(src)
    return {
        'project': root.name,
        'revision': rev,
        'journalEvents': fresh['k'],
        'migratedClaims': saved['claims'],
        'active': len(upgraded['active']),
        'proofTables': len(original) - 1,
        'reparsed': fresh['parsed'],
        'record': sha(encoded(account)),
        'originalView': data['view'],
        'migratedView': receipt['view'],
        'bytes': saved['bytes'],
        'gate': ['UNKNOWN', 'FALSE', 'UNKNOWN'],
        'withdrawn': decision['invalidated'] + 1,
        'originalUntouched': True,
        'projection': scores,
        'history': trail,
        'trace': stage.trace + cold.trace + clean.trace + later.trace,
    }


def projection_read_only(client, view):
    return {
        'records': client.run('knowledge', '--view', view)['items'],
        'active': client.run('claim', 'list', '--active', '--view', view)['items'],
    }


if __name__ == '__main__':
    results = []
    for arm in ('pine', 'sage', 'fern', 'jade'):
        with TemporaryDirectory() as tmp:
            report = run(Path(sys.argv[1]) / arm, Path(tmp))
            results.append(report)
            print(report['project'], report['gate'], report['migratedClaims'], flush=True)
    dump(Path(sys.argv[2]), results)
