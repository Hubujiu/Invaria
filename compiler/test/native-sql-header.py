"""Compare or regenerate the unmodified SQLite C API from the pinned Go driver."""

import argparse
import gzip
import hashlib
from pathlib import Path
from zipfile import ZipFile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--record', action='store_true')
args = parser.parse_args()
here = Path(__file__).resolve().parent
root = here.parents[1]
digest, source = (here / 'gosql.lock').read_text().split()
folder = root / 'vendor/gosql'
if not folder.is_dir():
    folder = root / '.invaria/assets/gosql'
archive = folder / Path(source).name
if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
    raise ValueError('Mismatched go-sqlite3 archive')
target = here.parent / 'adapters/extra/sqlite3.h.gz'
with ZipFile(archive) as package:
    header = package.read(source.removesuffix('.zip').replace('/@v/', '@') + '/sqlite3-binding.h')
if args.record:
    target.write_bytes(gzip.compress(header, mtime=0))
if gzip.decompress(target.read_bytes()) != header:
    raise ValueError('SQLite header differs from the pinned archive')
print('PASS SQLite C API', len(header), 'bytes', hashlib.sha256(header).hexdigest())
