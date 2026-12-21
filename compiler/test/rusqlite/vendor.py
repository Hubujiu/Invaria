"""Materialize the lock-pinned fixture in an empty, private temporary directory."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile

fixture = Path(__file__).resolve().parent
sys.path.insert(0, str(fixture.parents[1]))
from assets import inputs, crates


def materialize(assets):
    lock = fixture / 'Cargo.lock'
    expected = crates(lock)
    # No registry cache or network. Verify against Cargo.lock before reading
    # any archive. No archive symlinks, metadata, permissions or scripts run.
    for archive in inputs(assets, lock):
        root = Path('vendor', archive.stem)
        root.mkdir(parents=True)
        digests, total = {}, 0
        with tarfile.open(archive, 'r:gz') as tar:
            for entry in tar:
                path = PurePosixPath(entry.name)
                if (not entry.isfile() or len(path.parts) < 2 or path.parts[0] != archive.stem
                        or '..' in path.parts or '\\' in entry.name):
                    raise ValueError('Unexpected crate entry ' + entry.name)
                relative = path.relative_to(archive.stem)
                total += entry.size
                if total > 64 * 1024 * 1024 or len(digests) >= 10000:
                    raise ValueError('Oversized fixture crate')
                target = root / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(entry) as source, target.open('xb') as output:
                    shutil.copyfileobj(source, output)
                digests[str(relative)] = hashlib.sha256(target.read_bytes()).hexdigest()
        with (root / '.cargo-checksum.json').open('x') as out:
            json.dump(dict(package=expected[archive.name][1], files=digests), out, sort_keys=True)
    for name in ['Cargo.toml', 'Cargo.lock', 'src/main.rs']:
        shutil.copyfile(fixture / name, name)
    Path('.cargo').mkdir()
    Path('.cargo/config.toml').write_text(
        '[source.crates-io]\nreplace-with = "verified"\n[source.verified]\ndirectory = "vendor"\n'
    )
    print(json.dumps({name: file[len(name)+1:-6] for file, (name, _) in expected.items()}))


if __name__ == '__main__':
    materialize(Path(sys.argv[1]))
