"""Read pinned upstream archives as data. No checkout, configure, build or index reuse."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen

root = Path(__file__).resolve().parents[2]
out = root / 'output/holdout-native'
out.mkdir(parents=True, exist_ok=True)
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--fetch', action='store_true', help='explicit download step only')
parser.add_argument('--measure', action='store_true', help='also measure repeated callback navigation with o200k_base')
default_assets = root / 'vendor/holdouts' if (root / 'vendor/holdouts').is_dir() else root / '.invaria/assets/holdouts'
parser.add_argument('--assets', type=Path, default=default_assets)
parser.add_argument('--fetch-to-assets', action='store_true', help='save downloads to the supplied --assets directory')
args = parser.parse_args()
releases = json.loads(Path(__file__).with_suffix('.lock').read_text())


def archive(name):
    repo, ref, digest = releases[name]
    cache = root / '.invaria' / 'holdouts' / (name + '.tar.gz')
    path = args.assets / cache.name
    url = f'https://codeload.github.com/{repo}/tar.gz/refs/tags/{ref}'
    if args.fetch:
        with urlopen(url, timeout=90) as response:
            data = response.read(8 * 1024 * 1024)
        if sha256(data).hexdigest() != digest:
            raise ValueError("Archive checksum mismatch " + url)
        dest = path if args.fetch_to_assets else cache
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        print('Fetched', name, ref, digest)
    if not path.exists():
        path = cache
    if not path.is_file() or sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError('Missing or corrupt archive, run --fetch first: ' + name)
    return path


def choose(name, f):
    if name == 'zlib':
        return ('/' not in f and f.endswith(('.c','.h'))) or f in {
            'contrib/iostream3/zfstream.cc', 'contrib/iostream3/zfstream.h'}
    return f in ('src/parser.c', 'src/tree_sitter/parser.h', 'bindings/rust/lib.rs')


def inspect(case, name, files, profile=None):
    with tempfile.TemporaryDirectory() as work:
        if profile:
            Path(work, 'invaria.analysis.json').write_text(json.dumps(profile))
        for file, data in files.items():
            dest = Path(work, 'src', file)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
        result = subprocess.run(['node', str(root/'compiler/cli.mjs'), 'scan', '--root', work],
                                stdout=subprocess.PIPE, timeout=150)
        assert result.returncode in (0, 1)
        g = json.loads(result.stdout)
        assert sum(len(a['files']) for a in g['adapters']) == len(files)
        assert result.returncode == int(bool(g['problems']))
        verified = [c for c in g['calls'] if c.get('via')]
        refs = g.get('references', [])
        unresolved = Counter(p['message'] for p in g['problems'])
        origins = Counter()
        choices = []
        for p in g['problems']:
            proof=p.get('proof',{})
            if proof.get('candidates'):
                choices.append(p)
            contract=proof.get('contract') or (proof.get('kind')=='callback' and proof.get('origin'))
            if contract:
                origins[contract.get('name',proof['detail']),contract['file'],contract['line']]+=1
        if case == 'adler32':
            assert result.returncode == 0 and len(g['calls']) == 3
        elif name == 'zlib':
            stream = 'src/contrib/iostream3/zfstream.'
            constructors = [c for c in g['calls'] if c.get('resolution') == 'constructor']
            assert sorted((c['file'], c['line'], c['column'], c['to']) for c in constructors) == [
                *((stream+'cc', line, 23, stream+'cc#gzfilebuf::gzfilebuf')
                  for line in (375, 381, 390, 430, 436, 445)),
                (stream+'h', 464, 10, stream+'h#gzomanip2<int, int>::gzomanip2')]
            assert [(c['line'], c['to']) for c in verified] == [
                (46,'src/gzwrite.c#gzsetparams'), (67,'src/gzlib.c#gzopen'),
                (95,'src/gzlib.c#gzdopen'), (117,'src/gzclose.c#gzclose'),
                (197,'src/gzread.c#gzread'), (237,'src/gzwrite.c#gzwrite'), (252,'src/gzwrite.c#gzwrite')]
            assert all(c['file'] == 'src/contrib/iostream3/zfstream.cc' for c in verified)
            assert result.returncode == 1 and any('indirect' in p for p in unresolved)
            assert len(refs) == 10 and {r['container'] for r in refs} == {'configuration_table'}
            assert origins['zalloc','src/zlib.h',98]==15 and origins['zfree','src/zlib.h',99]==11
            assert len(choices)==1 and choices[0]['file']=='src/deflate.c' and choices[0]['line']==1185
            assert [(v['name'],v['line']) for v in choices[0]['proof']['candidates']]==[
                ('deflate_stored',1627),('deflate_fast',1811),('deflate_slow',1910)]
            assert not any(c['file']=='src/deflate.c' and c['line']==1185 for c in g['calls'])
            assert not any('__builtin_va_' in p for p in unresolved)
            if profile:
                assert not any(p.startswith('Clang:') for p in unresolved)
        else:
            # LANGUAGE is initialized with a function address, not a direct call.
            assert not verified and result.returncode == 1
            assert any('Indirect Rust function reference' in p for p in unresolved)
            assert {r['container'] for r in refs} == {'language'}
            assert len([name for name,_,_ in origins if name=='mark_end'])==1
            assert sum(n for (name,_,_),n in origins.items() if name=='mark_end')==unresolved['Unresolved indirect call mark_end']
        repo, ref, digest = releases[name]
        summary = dict(repository='https://github.com/'+repo, ref=ref, archiveSha256=digest,
                       sourceFiles=sorted(files), lines=sum(len(k.splitlines()) for k in files.values()),
                       engine=g['engine'], factsSha256=sha256(result.stdout).hexdigest(),
                       rustCfgSkipped=[s for s in g.get('skipped',[]) if s.get('reason')=='rust-cfg'],
                       exit=result.returncode, symbols=len(g['symbols']), calls=len(g['calls']),
                       profile=profile, references=refs, crossABI=verified,
                       unresolvedCount=len(g['problems']), reasons=dict(sorted(unresolved.items())),
                       choices=choices,
                       callbackDeclarations=[dict(symbol=k[0],file=k[1],line=k[2],sites=n)
                                             for k,n in sorted(origins.items())])
        print(case, len(files), 'files', summary['lines'], 'lines', summary['calls'], 'calls',
              len(verified), 'ABI links', len(refs), 'addresses', summary['unresolvedCount'], 'unresolved, exit', result.returncode)
        if args.measure and case=='tree-sitter-c-release':
            subprocess.run(['node',str(root/'compiler/test/callback-cost.mjs'),work],
                           timeout=180,check=True,cwd=root)
        return summary


report = {}
for name in releases:
    archive_file = archive(name)
    if args.fetch:
        continue
    files = {}
    with tarfile.open(archive_file) as tar:
        for item in tar:
            rel = PurePosixPath(*PurePosixPath(item.name).parts[1:])
            if not item.isfile() or rel.is_absolute() or '..' in rel.parts or not choose(name, str(rel)):
                continue
            files[str(rel)] = tar.extractfile(item).read()
    if name == 'zlib':
        report['adler32'] = inspect('adler32', name, {k:files[k] for k in ['adler32.c','zlib.h','zconf.h','zutil.h']})
    report[name] = inspect(name, name, files)
    if name == 'zlib':
        report['zlib-linux'] = inspect('zlib-linux', name, files, {'clang': {'defines': {'HAVE_UNISTD_H': 1}}})
        assert report['zlib']['unresolvedCount'] - report['zlib-linux']['unresolvedCount'] == 10
    else:
        key = name+'-release'
        report[key] = inspect(key, name, files, {'rust': {'test': False}})
        assert report[key]['unresolvedCount'] == report[name]['unresolvedCount'] - 1
        assert report[key]['callbackDeclarations'] == report[name]['callbackDeclarations']
        assert len(report[key]['rustCfgSkipped']) == 1
        assert report[key]['rustCfgSkipped'][0]['file']=='src/bindings/rust/lib.rs'
if report:
    (out / 'report.json').write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')
