"""Independent synthetic intervention on the real checked paths. Never touch upstream refs."""

from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from panel import ARMS, LAB, PUBLIC, TREES, dump, git, paths, read
from walk import at, digest, inspect, replay, reset_client


def revisions(project, root, label):
    rev = TREES[project][0]
    upstream = LAB / 'repos' / project
    git(root, 'init', '--quiet')
    objects = git(upstream, 'rev-parse', '--path-format=absolute', '--git-path', 'objects').strip()
    (root / '.git/objects/info/alternates').write_bytes(objects + b'\n')
    git(root, 'read-tree', rev)
    path = label['to'].split('#')[0]
    text = git(root, 'show', rev + ':' + path)
    name = label['to'].split('.')[-1].encode()
    parent = rev
    refs = []
    for new in (False, True):
        lines = text.splitlines(keepends=True)
        if new:
            pos = label['sites'][-1] - 1
            old = b'.' + name + b'('
            assert lines[pos].count(old) == 1
            lines[pos] = lines[pos].replace(old, b'.changed_' + name + b'(')
        data = b'\n' + b''.join(lines)
        oid = git(root, 'hash-object', '-w', '--stdin', payload=data).decode().strip()
        mode = git(root, 'ls-tree', rev, '--', path).decode().split()[0]
        git(root, 'update-index', '--cacheinfo', mode + ',' + oid + ',' + path)
        tree = git(root, 'write-tree').decode().strip()
        who = 'Invaria Evaluation <eval@example.invalid> 1700000000 +0000'
        raw = f'tree {tree}\nparent {parent}\nauthor {who}\ncommitter {who}\n\nSynthetic edit, local only\n'
        parent = (
            git(root, 'hash-object', '-t', 'commit', '-w', '--stdin', payload=raw.encode()).decode().strip()
        )
        refs.append(parent)
    return [*refs, rev], path


def test(arm, tmp):
    project, version = ARMS[arm]
    folder, out = paths(arm)
    initial = read(out / 'read.json')['observed']
    label = read(PUBLIC / 'final-labels' / (project + '.json'))
    root = tmp / 'copy'
    root.mkdir()
    refs, path = revisions(project, root, label)
    base = dict(read(folder / 'state.json'), root=str(root))
    live = {f['id']: f for f in initial['claims']['items'] if f['active']}
    touched = {i for i, f in live.items() if f['predicate'] == 'write' and f['to'] == label['to']}
    if not touched:
        return dict(status='missing')
    touched.update(i for i, f in live.items() if touched.intersection(f['requires']))
    walks = []
    for force in (False, True):
        c = reset_client(base, tmp / str(force))
        replay(c, folder, out, force)
        walk = []
        for i, ref in enumerate(refs):
            c.ref = ref
            c.trace = []
            sync = c.run('sync', *(['--full'] if force else []))
            obs = at(c, sync['view'], version)
            state = inspect(obs)
            current = {f['id']: f for f in obs['claims']['items'] if f['active']}
            assert set(live) >= set(current)
            positions = 0
            if i == 0:
                assert current.keys() == live.keys()
                for k, f in current.items():
                    old = live[k]
                    assert f.get('notes') == old.get('notes')
                    for before, after in zip(old['evidence'], f['evidence'], strict=True):
                        assert before['digest'] == after['digest']
                        if before['file'] == path:
                            a, b, d, e = before['span']
                            assert after['span'] == [a + 1, b, d + 1, e]
                            assert after['bytes'] == [n + 1 for n in before['bytes']]
                            positions += 1
                assert positions
            else:
                assert not touched.intersection(current)
                assert state['truth'] == 'UNKNOWN'
                if i == 2:
                    assert set(state['live']) <= set(walk[-1]['live'])
            walk.append(dict(ref=ref, changedPositions=positions, table=digest(c), **state, cost=c.trace))
        walks.append(walk)
        print(arm, 'forced' if force else 'inc', [len(x['live']) for x in walk], flush=True)
    for a, b in zip(*walks, strict=True):
        assert all(a[k] == b[k] for k in a if k != 'cost')
    return dict(status='verified', watch=sorted(touched), runs=walks)


if __name__ == '__main__':
    for key in sys.argv[1:] or ARMS:
        with TemporaryDirectory(dir=LAB / 'tmp') as folder:
            dump(paths(key)[1] / 'edit.json', test(key, Path(folder)))
