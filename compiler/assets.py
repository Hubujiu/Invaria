
"""Prepare the offline edition on a trusted Linux x86-64 CPython 3.12 builder.

No network unless --fetch is supplied. Existing inputs are verified in place.
Use an empty output directory for a new lock set. Never consume PR lockfiles.
"""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import sysconfig
import tempfile
import tomllib
from urllib.request import urlopen

root = Path(__file__).resolve().parents[1]


def npm_locks():
    seen = set()
    groups = {'npm': {}, 'build': {}}
    for sub in ('.', 'integrations/mcp', 'compiler/test/drizzle'):
        lock = json.loads((root / sub / 'package-lock.json').read_text())
        for path, entry in lock['packages'].items():
            if not path:
                continue
            key, url = entry['integrity'], entry['resolved']
            if not key.startswith('sha512-') or not url.startswith('https://registry.npmjs.org/'):
                raise ValueError('Unsafe npm source ' + path)
            if key in seen:
                continue
            seen.add(key)
            group = 'npm' if sub == '.' and not entry.get('dev') else 'build'
            groups[group][key] = url
    return groups


def npm_packs(folder, locks, fetch=False, create=False):
    if create and not folder.exists():
        # npm pack on a locked registry URL returns the original archive.
        with tempfile.TemporaryDirectory(dir=folder.parent) as tmp:
            subprocess.run(['npm', 'pack', '--ignore-scripts', '--silent', '--no-audit',
                            *([] if fetch else ['--offline']), *locks.values()],
                           cwd=tmp, stdout=subprocess.DEVNULL, check=True, timeout=600)
            npm_packs(Path(tmp), locks)
            Path(tmp).rename(folder)
    if not folder.is_dir() or folder.is_symlink():
        raise ValueError('Missing archive directory ' + str(folder))
    wanted = set(locks)
    files = []
    for file in sorted(folder.iterdir()):
        if file.suffix != '.tgz' or file.is_symlink() or not file.is_file():
            raise ValueError('Unexpected npm archive ' + str(file))
        with file.open('rb') as stream:
            key = 'sha512-' + base64.b64encode(hashlib.file_digest(stream, 'sha512').digest()).decode()
        if key not in wanted:
            raise ValueError('Unverified or duplicate npm archive ' + str(file))
        wanted.remove(key)
        files.append(file)
    if wanted:
        raise ValueError('Missing npm archives ' + ', '.join(locks[k] for k in sorted(wanted)))
    return files


def pinned(file, approved):
    if file.is_symlink() or not file.is_file():
        raise ValueError('Expected a regular file ' + str(file))
    with file.open('rb') as stream:
        key = hashlib.file_digest(stream, 'sha256').hexdigest()
    if key not in approved:
        raise ValueError('Unverified archive ' + str(file))


def crates(lock):
    """Only the trusted fixture's registry dependencies. No Cargo config or resolution."""
    expected = {}
    for package in tomllib.loads(lock.read_text())['package']:
        name, version = package['name'], package['version']
        if name == 'invaria-rust-sample' and 'source' not in package:
            continue
        if (package['source'] != 'registry+https://github.com/rust-lang/crates.io-index' or
                not re.fullmatch(r'[a-zA-Z0-9_-]+', name) or
                not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version) or
                not re.fullmatch(r'[0-9a-f]{64}', package['checksum'])):
            raise ValueError('Unexpected crate ' + name)
        file = f'{name}-{version}.crate'
        if file in expected:
            raise ValueError('Duplicate crate ' + name)
        expected[file] = (name, package['checksum'])
    return expected


def inputs(folder, lock, fetch=False):
    if fetch and not folder.exists():
        with tempfile.TemporaryDirectory(dir=folder.parent) as tmp:
            if folder.name in ('wheels', 'django', 'sqlalchemy'):
                subprocess.run([sys.executable,'-I','-m','pip','download','--disable-pip-version-check',
                                '--only-binary=:all:','--no-deps','--require-hashes','-r',str(lock),'--dest',tmp],
                               check=True,timeout=600)
            elif folder.name == 'rusqlite':
                for file, (name, checksum) in crates(lock).items():
                    target = Path(tmp, file)
                    with urlopen(f'https://static.crates.io/crates/{name}/{file}', timeout=90) as response:
                        target.write_bytes(response.read(8 * 1024 * 1024))
                    pinned(target, {checksum})
            elif folder.name in ('headers', 'jdbc', 'gosql'):
                hosts = ['https://proxy.golang.org/'] if folder.name == 'gosql' else [
                    'https://deb.debian.org/debian/', 'https://snapshot.debian.org/archive/debian/20261122T000000Z/']
                for line in lock.read_text().splitlines():
                    checksum, package = line.split()
                    target = Path(tmp, Path(package).name)
                    for base in hosts:
                        try:
                            with urlopen(base + package, timeout=90) as response:
                                target.write_bytes(response.read(8 * 1024 * 1024))
                            break
                        except OSError as exc:
                            print(exc, file=sys.stderr)
                    pinned(target, {checksum})
            else:
                subprocess.run([sys.executable,'-I',str(lock.with_suffix('.py')),'--fetch','--assets',tmp,
                                '--fetch-to-assets'],check=True,timeout=360)
            inputs_as(folder.name,Path(tmp),lock)
            Path(tmp).rename(folder)
    return inputs_as(folder.name,folder,lock)


def inputs_as(name, folder, lock):
    if not folder.is_dir() or folder.is_symlink():
        raise ValueError('Missing asset directory ' + str(folder) + '. Use --fetch on a trusted builder.')
    body = lock.read_text().replace('\\\n',' ')
    hashes = lambda s: set(re.findall(r'\b[0-9a-f]{64}\b',s))
    if name in ('wheels', 'django', 'sqlalchemy'):
        expected = {}
        for line in body.splitlines():
            if '==' not in line or line.startswith('#'):
                continue
            req = line.split()[0].replace('-', '_').replace('==','-').lower()
            expected[req] = hashes(line)
        def identity(f):
            return '-'.join(f.name.lower().split('-')[:2]) if f.suffix=='.whl' else None
    elif name == 'rusqlite':
        expected = {file:{checksum} for file, (_, checksum) in crates(lock).items()}
        identity = lambda f: f.name
    elif name in ('headers', 'jdbc', 'gosql'):
        expected = {Path(line.split()[1]).name: hashes(line) for line in body.splitlines()}
        identity = lambda f: f.name
    else:
        expected = {k+'.tar.gz':{v[-1]} for k,v in json.loads(body).items()}
        identity = lambda f: f.name
    files = sorted(folder.iterdir())
    for f in files:
        pinned(f,expected.pop(identity(f),set()))
    if not files or expected:
        raise ValueError('Incomplete assets in ' + name + ' ' + ', '.join(expected))
    return files


def sources():
    return {name:root/lock for name,lock in [
        ('wheels','compiler/adapters/analysis.lock'), ('django','compiler/test/django.lock'),
        ('sqlalchemy','compiler/test/sqlalchemy.lock'), ('jdbc','compiler/test/jdbc.lock'),
        ('gosql','compiler/test/gosql.lock'), ('rusqlite','compiler/test/rusqlite/Cargo.lock'),
        ('headers','compiler/adapters/headers.lock'), ('holdouts','compiler/test/holdouts.lock')]}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out',type=Path,default=root/'.invaria/assets')
    parser.add_argument('--fetch',action='store_true',help='download missing groups, verifying every archive')
    args = parser.parse_args()
    if sys.implementation.cache_tag!='cpython-312' or sysconfig.get_platform()!='linux-x86_64':
        sys.exit('The offline archive targets Linux x86-64 and CPython 3.12')
    dest = args.out.resolve()
    dest.mkdir(parents=True,exist_ok=True)
    for name,lock in sources().items():
        print(name,len(inputs(dest/name,lock,args.fetch)),'pinned archives')
    for name,locks in npm_locks().items():
        print(name,len(npm_packs(dest/name,locks,args.fetch,True)),'pinned archives')
