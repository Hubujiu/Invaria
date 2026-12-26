"""Materialize licensed source excerpts for byte verification and independent reading."""

from pathlib import Path
from panel import HERE, LAB, PUBLIC, TREES, ARMS, dump, read, git, paths
from common import sha


def export(labels):
    for line in labels.read_text().splitlines():
        digest, path = line.split('  ')
        assert sha((PUBLIC / path).read_bytes()) == digest

    manifest = {}
    for project, (ref, count) in TREES.items():
        root = LAB / 'repos' / project
        label = read(PUBLIC / 'final-labels' / (project + '.json'))
        upstream = git(root, 'remote', 'get-url', 'origin').decode().strip()
        assert upstream.startswith('https://github.com/') and '@' not in upstream and '?' not in upstream
        assert len(git(root, 'ls-tree', '-rz', ref).split(b'\0')) - 1 == count
        files = {label[k].split('#')[0] for k in ('from', 'via', 'to')}
        for item in label['points'] + label['probes']:
            files.update(r.split(':')[0] for r in item['refs'])
        for arm, (name, _) in ARMS.items():
            if name != project:
                continue
            _, out = paths(arm)
            for phase in ('leaf', 'redo-leaf', 'summary', 'redo-summary', 'read'):
                path = out / (phase + '.json')
                if path.exists():
                    files.update(
                        e['file'] for f in read(path)['observed']['claims']['items'] for e in f['evidence']
                    )
        entry = manifest[project] = dict(url=upstream, ref=ref, files={})
        for f in sorted(files | {'LICENSE'}):
            assert not Path(f).is_absolute() and '..' not in Path(f).parts
            blob = git(root, 'rev-parse', ref + ':' + f).decode().strip()
            data = git(root, 'cat-file', 'blob', blob)
            dest = PUBLIC / 'sources' / project / (f if f == 'LICENSE' else f + '.txt')
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            entry['files'][f] = dict(blob=blob, sha=sha(data), bytes=len(data))
        print(project, count, len(files))
    dump(PUBLIC / 'sources/manifest.json', manifest)


if __name__ == '__main__':
    export(HERE / 'labels.sha256')
