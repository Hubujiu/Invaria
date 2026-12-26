"""Seal a public field run with deterministic paths, SHA-256 manifest and no local identity material."""

from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

from panel import PUBLIC, HERE
from common import sha


def safe(root, p):
    assert not p.is_symlink() and p.resolve().is_relative_to(root)
    name = p.relative_to(root).as_posix()
    assert not p.name.startswith('.') and p.suffix in (
        '.md',
        '.log',
        '.jsonl',
        '.json',
        '.txt',
        '.sha256',
        '',
    )
    assert p.name not in ('seat.json', 'state.json', 'lock', 'private-view.json')
    data = p.read_bytes()
    assert not re.search(rb'-----BEGIN [A-Z ]*PRIVATE KEY-----|/workspace/scratch/', data), name
    return name, data


def pack(root, dest):
    manifest = root / 'SHA256SUMS'
    paths = sorted(root.rglob('*'))
    assert not any(p.is_symlink() for p in paths)
    entries = [safe(root, p) for p in paths if p.is_file() and p != manifest]
    manifest.write_text(''.join(sha(data) + '  ' + name + '\n' for name, data in entries))
    subprocess.run([sys.executable, HERE / 'recheck.py', '--tokens'], check=True)
    assert not dest.resolve().is_relative_to(root)
    with ZipFile(dest, 'w', compression=ZIP_DEFLATED) as z:
        for key, data in [*entries, safe(root, manifest)]:
            info = ZipInfo('knowledge/' + key, date_time=(2026, 12, 26, 0, 0, 0))
            info.external_attr = 0o100644 << 16
            z.writestr(info, data, compress_type=ZIP_DEFLATED)
    with ZipFile(dest) as z:
        assert z.testzip() is None
    print('manifest', sha(manifest.read_bytes()))
    print('archive', sha(dest.read_bytes()))


if __name__ == '__main__':
    pack(PUBLIC.resolve(), Path(sys.argv[1]))
