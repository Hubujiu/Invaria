"""Recompute repository size on four Git objects and summarize installed runtime inputs."""

from pathlib import Path
import io
import json
import os
import re
import sys
import tarfile
from collections import Counter
from common import ROOTS, PROJECT, dump, git, sha


def source_stat(rev):
    with tarfile.open(fileobj=io.BytesIO(git(PROJECT, 'archive', rev))) as t:
        files = {m.name: t.extractfile(m).read() for m in t if m.isfile()}
    parts = Counter()
    for path, raw in files.items():
        n = raw.count(b'\n')
        suffix = Path(path).suffix.lower()
        if not path.startswith(('docs/', '.github/')) and suffix not in {
            '',
            '.json',
            '.md',
            '.lock',
            '.yaml',
            '.yml',
        }:
            parts['wholeTreeSourceLines'] += n
        if (
            path.startswith(('src/', 'compiler/', 'integrations/'))
            and not path.startswith(('compiler/test/', 'compiler/eval/'))
            and suffix in {'.mjs', '.js', '.py', '.css', '.html', '.sh'}
        ):
            parts['executableLines'] += n
            if not path.startswith('compiler/web/'):
                parts['executableLinesWithoutWeb'] += n
        if suffix in {'.md', '.mdx'}:
            parts['docsAndPrompts'] += n
        if (
            path.startswith('src/languages/')
            and suffix == '.json'
            or path in {'src/index/python.json', 'src/index/typescript.json'}
        ):
            parts['grammarProfiles'] += n
        if path in {'invaria.json', 'examples/market.policy.json'}:
            parts['policies'] += n
        if path.startswith(('eval/', 'scripts/', 'test/', 'examples/')) and suffix in {
            '.ts',
            '.cjs',
            '.js',
            '.mjs',
            '.py',
            '.sh',
            '.java',
            '.go',
        }:
            parts[path.split('/')[0] + 'Code'] += n
        if path.startswith('eval/') and suffix in {'.json', '.jsonl', '.csv'}:
            parts['evaluationDataBytes'] += len(raw)
            if suffix != '.json':
                parts['otherTabularLinesInWholeTree'] += n
    pkg = json.loads(files['package.json'])
    return dict(
        commit=rev,
        trackedFiles=len(files),
        **parts,
        plusProfilesAndPolicies=parts['executableLines'] + parts['grammarProfiles'] + parts['policies'],
        npm={k: pkg.get(k, {}) for k in ['dependencies', 'devDependencies', 'optionalDependencies']},
        indexNpm=json.loads(files.get('src/index/package.json', '{}')).get('dependencies', {}),
    )


def installed(base):
    lock = json.loads((base / 'package-lock.json').read_bytes())['packages']
    modules = {}
    for p, meta in lock.items():
        if not p:
            continue
        dest = base / p
        assert json.loads((dest / 'package.json').read_bytes())['version'] == meta['version']
        files = [
            f for f in dest.rglob('*') if f.is_file() and 'node_modules' not in f.relative_to(dest).parts
        ]
        wasm = [f for f in files if f.suffix == '.wasm']
        modules[p] = dict(
            version=meta['version'],
            license=meta.get('license'),
            registry=meta['resolved'],
            integrity=meta['integrity'],
            bytes=sum(f.stat().st_size for f in files),
            binaries={f.name: dict(bytes=f.stat().st_size, sha256=sha(f.read_bytes())) for f in wasm},
        )
    return modules


def imports(base):
    roots = ['src', 'compiler', 'integrations']
    files = {
        p.relative_to(base).as_posix(): p
        for folder in roots
        for p in (base / folder).rglob('*.mjs')
        if 'node_modules' not in p.parts
    }
    graph = {}
    writers = []
    for name, f in files.items():
        text = f.read_text()
        items = re.findall(r"""(?:from\s+|import\s*\(?\s*)['"]([^'"]+)['"]""", text)
        if 'node:sqlite' in items:
            writers.append(name)
        graph[name] = sorted(
            set(
                (f.parent / r).resolve().relative_to(base).as_posix()
                for r in items
                if r.startswith('.') and r.endswith('.mjs')
            )
        )
    done = set()

    def walk(p, path):
        assert p not in path, (*path, p)
        if p not in done:
            for q in graph[p]:
                walk(q, [*path, p])
            done.add(p)

    for p in graph:
        walk(p, [])
    assert writers == ['src/index/store.mjs'], writers
    return dict(sourceGraph=graph, cycle=False, sqlite=writers)


if __name__ == '__main__':
    root = Path(sys.argv[1])
    old = json.loads((root / 'm0/references/inventory.json').read_bytes())
    stats = {}
    for v, row in zip(['main', 'core', 'phase1'], ROOTS[-3:]):
        stats[v] = source_stat(row['rev'])
        assert all(
            stats[v][k] == old[v][k]
            for k in ['trackedFiles', 'executableLines', 'executableLinesWithoutWeb', 'wholeTreeSourceLines']
        )
    release = git(PROJECT, 'rev-parse', 'HEAD').decode().strip()
    pin = os.environ['PIN']
    assert not git(
        PROJECT,
        'diff',
        '--name-only',
        pin,
        release,
        '--',
        'src',
        'integrations',
        'compiler',
        'package.json',
        'package-lock.json',
    )
    stats['m1'] = source_stat(release)
    base = Path(os.environ['CANDIDATE']).resolve().parents[1]
    report = dict(sources=stats, installed=installed(base), **imports(base))
    dump(root / 'm1/engineering.json', report)
    print(stats['m1'])
