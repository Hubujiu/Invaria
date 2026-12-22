"""Install locked binary static parsers in the compiler's own dependency tree."""
import hashlib
from pathlib import Path
import os
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parent.parent
lock = root / 'compiler/plugins/builtin/languages/analysis.lock'
key = hashlib.sha256(lock.read_bytes()).hexdigest()[:16]
dest = root / 'node_modules' / ('.analysis-' + sys.implementation.cache_tag + '-' + key)

if __name__ == '__main__':
    if not dest.is_dir():
        dest.parent.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            packages = Path(tmp) / 'packages'
            subprocess.run([sys.executable, '-I', '-m', 'pip', 'install', '--disable-pip-version-check',
                            '--no-deps', '--no-compile', '--only-binary=:all:', '--require-hashes',
                            '--target', str(packages), '-r', str(lock)], check=True)
            os.rename(packages, dest)
    print('Installed static parsers in', dest)
