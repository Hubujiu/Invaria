"""Install pinned analyzers on the trusted side. Installation is separate from analysis."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import tempfile
from urllib.request import urlopen

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
default_assets = root / 'vendor' if (root / 'vendor/wheels').is_dir() else root / '.invaria/assets'
parser.add_argument('--assets', type=Path, default=default_assets, help='local wheels/ and headers/ directories')
parser.add_argument('--offline', action='store_true', help='forbid downloads, including during setup')
parser.add_argument('--without-headers', action='store_true', help='skip the fixed Linux sysroot (disables C/C++)')
args = parser.parse_args()
local = root / ".invaria"
local.mkdir(exist_ok=True)


def fingerprint(lock):
    return hashlib.sha256(lock.read_bytes()).hexdigest()[:16]


def install_wheels():
    lock = root / "compiler/adapters/analysis.lock"
    dest = local / sys.implementation.cache_tag / fingerprint(lock)
    if dest.is_dir():
        return dest
    dest.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=local) as work:
        packages = Path(work, "packages")
        wheels = args.assets / "wheels"
        cmd = [sys.executable, "-I", "-m", "pip", "install", "--disable-pip-version-check",
               "--only-binary=:all:", "--no-deps", "--no-compile", "--require-hashes",
               "--target", str(packages), "-r", str(lock)]
        if args.offline or (wheels.is_dir() and sys.implementation.cache_tag == 'cpython-312'
                            and sysconfig.get_platform() == 'linux-x86_64'):
            cmd += ["--no-index", "--find-links", str(wheels)]
        subprocess.run(cmd, check=True)
        os.rename(packages, dest)
    return dest


def headers(path, sha, work):
    name = Path(path).name
    local_deb = args.assets / "headers" / name
    if local_deb.is_file():
        data = local_deb.read_bytes()
    elif args.offline:
        sys.exit("Missing offline package " + str(local_deb))
    else:
        for base in ['https://deb.debian.org/debian/', 'https://snapshot.debian.org/archive/debian/20261122T000000Z/']:
            try:
                with urlopen(base + path, timeout=90) as response:
                    data = response.read(8 * 1024 * 1024)
                break
            except OSError as error:
                print(base, error, file=sys.stderr)
        else:
            sys.exit("Download failed for " + name)
    if hashlib.sha256(data).hexdigest() != sha:
        sys.exit("Wrong checksum for " + name)
    archive = work / name
    archive.write_bytes(data)
    # Extraction only. dpkg-deb -x never installs or executes package scripts.
    subprocess.run(['dpkg-deb', '-x', str(archive), str(work / 'unpacked')], check=True)


def install_headers():
    lock = root / 'compiler/adapters/headers.lock'
    dest = local / ('headers-' + fingerprint(lock))
    if dest.is_dir():
        return dest
    with tempfile.TemporaryDirectory(dir=local) as tmp:
        work = Path(tmp)
        for line in lock.read_text().splitlines():
            sha, path = line.split()
            headers(path, sha, work)
        usr = work / 'unpacked/usr'
        inc = work / 'sysroot'
        # The virtual filesystem follows no links outside these header trees.
        for directory in ['include', 'lib/llvm-18/lib/clang/18/include']:
            shutil.copytree(usr / directory, inc / directory, symlinks=True)
        for file in inc.rglob('*'):
            if file.is_symlink():
                actual = (usr / file.relative_to(inc)).resolve()
                file.unlink()
                if actual.is_relative_to(usr) and actual.is_file():
                    shutil.copyfile(actual, file)
        os.rename(inc, dest)
    return dest


print("Invaria analysis dependencies:", install_wheels())
if not args.without_headers:
    print("Invaria analysis headers:", install_headers())
