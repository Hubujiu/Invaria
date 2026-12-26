"""Verify the published measurements and optional npm pack. --write seals reviewed public data."""

from argparse import ArgumentParser
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

from replay import load, manifest

HERE = Path(__file__).resolve().parent


def package(data, file):
    release = json.loads(data['quality/release.json'])
    assert sha256(file.read_bytes()).hexdigest() == release['packageSHA256']
    seen = set()
    with tarfile.open(file, 'r:gz') as tar:
        for entry in tar:
            name = entry.name.removeprefix('package/')
            assert entry.name == 'package/' + name and entry.isfile() and name not in seen
            assert sha256(tar.extractfile(entry).read()).hexdigest() == release['sources'][name]
            seen.add(name)
    assert seen == release['sources'].keys()
    print('Verified npm pack:', release['package'], len(seen), 'files.', flush=True)


def audit(data):
    for name, value in data.items():
        path = Path(name)
        assert all(not s.startswith('.') for s in path.parts)
        assert path.name not in {'state.json', 'seat.json', 'private-view.json', 'trusted.json'}
        assert path.name in {'LICENSE', 'SHA256SUMS'} or path.suffix in {
            '.md',
            '.mmd',
            '.json',
            '.jsonl',
            '.txt',
            '.log',
            '.sha256',
            '.yml',
            '.sarif',
        }, name
        assert not re.search(
            rb'-----BEGIN [A-Z ]*PRIVATE KEY-----|/workspace/|/home/agent/|/tmp/', value
        ), name
        assert '\0' not in value.decode()
    assert data['results.json'] == (HERE / 'results.json').read_bytes()
    for name in [
        'PLAN.md',
        'SHA256SUMS',
        'cases.json',
        'entrypoints.json',
        'history-labels.json',
        'directions.json',
        'transfer.md',
        'transfer.sha256',
        'transfer-history.json',
        'transfer-plan.json',
        'handoff.json',
    ]:
        assert data['frozen/' + name] == (HERE / name).read_bytes()
    for name in ['seats.md', 'judges.md']:
        assert data['frozen/' + name] == (HERE.parent / 'field' / name).read_bytes()


def verify(root, tokens):
    subprocess.run([sys.executable, HERE / 'replay.py', root, '--controls'], check=True)
    with TemporaryDirectory() as tmp:
        env = dict(os.environ, RUN=tmp, REPORT=str(root / 'transfer'))
        cmd = [sys.executable, HERE / 'transfer.py', 'verify']
        subprocess.run(cmd + (['--tokens'] if tokens else []), env=env, check=True)


def main():
    assert __debug__, 'Use Python without -O'
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('--package', type=Path)
    parser.add_argument('--tokens', action='store_true')
    parser.add_argument('--write', type=Path, help='New destination outside the report')
    args = parser.parse_args()
    root = args.report.resolve(strict=True)
    data = load(root)
    audit(data)
    if args.package:
        package(data, args.package)
    if args.write:
        assert not args.write.resolve().is_relative_to(root) and not args.write.exists()
        data['SHA256SUMS'] = manifest(data).encode()
        (root / 'SHA256SUMS').write_bytes(data['SHA256SUMS'])
    verify(root, args.tokens)
    if args.write:
        with ZipFile(args.write, 'x') as archive:
            for name, body in sorted(data.items()):
                info = ZipInfo('m3/' + name, date_time=(2026, 12, 26, 0, 0, 0))
                info.external_attr = 0o100600 << 16
                archive.writestr(info, body, compress_type=ZIP_DEFLATED)
        with ZipFile(args.write) as archive:
            assert archive.testzip() is None
        print('SHA-256', sha256(args.write.read_bytes()).hexdigest())


if __name__ == '__main__':
    main()
