"""Replay each sealed primary view. Both payloads must also match the recorded observation."""

import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from perf import CLI, GROUPS, OUT, load, replay


def collect(dest):
    dest.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory() as scratch:
        for name in GROUPS:
            flags, _ = replay(name, Path(scratch) / name, CLI)
            expected = load(OUT / name / (name + '-final.json'))
            for mode in ('full', 'brief'):
                cmd = ['node', CLI, 'claim', 'list', '--active', '--limit', '50', *flags]
                if mode == 'brief':
                    cmd.append('--brief')
                raw = subprocess.check_output(cmd, timeout=120)
                assert json.loads(raw) == expected['active' if mode == 'brief' else 'claimList']
                (dest / (name + '-' + mode + '.json')).write_bytes(raw)
            print(name, flush=True)


if __name__ == '__main__':
    collect(Path(sys.argv[1]))
