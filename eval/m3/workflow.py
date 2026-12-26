"""Exercise the real trusted PR shell steps on local Git objects only.

Run from a reviewed M3 checkout with PyYAML, a populated npm cache and
the Node version pinned by the workflow. Neither hosting nor repository
environment protection is simulated.
"""

import json
import os
import subprocess as sp
import sys
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml

root = Path(__file__).resolve().parents[2]
env = {
    **os.environ,
    'GIT_CONFIG_GLOBAL': '/dev/null',
    'GIT_CONFIG_NOSYSTEM': '1',
    'GIT_ALLOW_PROTOCOL': 'file',
    'GIT_TERMINAL_PROMPT': '0',
    'GIT_AUTHOR_NAME': 'Sample',
    'GIT_AUTHOR_EMAIL': 'sample@example.invalid',
    'GIT_COMMITTER_NAME': 'Sample',
    'GIT_COMMITTER_EMAIL': 'sample@example.invalid',
    'GIT_AUTHOR_DATE': '2026-01-01T00:00:00Z',
    'GIT_COMMITTER_DATE': '2026-01-01T00:00:00Z',
    'npm_config_offline': 'true',
}


def git(path, *args, body=None):
    return sp.check_output(['git', '-C', path, *args], input=body, text=True, env=env).strip()


def generate(bare, base, number, edits):
    git(bare, 'read-tree', base)
    for path, text in edits.items():
        oid = git(bare, 'hash-object', '-w', '--stdin', body=text)
        git(bare, 'update-index', '--add', '--cacheinfo', '100644', oid, path)
    tree = git(bare, 'write-tree')
    change = git(bare, 'commit-tree', tree, '-p', base, '-m', 'change')
    merge = git(bare, 'commit-tree', tree, '-p', base, '-p', change, '-m', 'merge')
    git(bare, 'update-ref', f'refs/pull/{number}/merge', merge)
    return change, merge


def exercise(temp, base):
    origin = temp / 'origin.git'
    run = temp / 'runner'
    git(temp, 'clone', '-q', '--no-hardlinks', '--bare', root, origin)
    git(temp, 'clone', '-q', '--no-hardlinks', origin, run)
    git(run, 'checkout', '-q', '--detach', base)
    raw = (run / '.github/workflows/invaria.yml').read_bytes()
    steps = yaml.safe_load(raw)['jobs']['scope']['steps']
    identify, govern = [step['run'] for step in steps if 'run' in step]
    src = git(origin, 'show', base + ':src/util.mjs')
    cases = [
        ('clean', {'README.md': 'documentation only\n'}, 0, 'TRUE'),
        (
            'blocked',
            {
                'src/util.mjs': "import 'node:sqlite'\n" + src,
                'invaria.json': '{"schema":4}',
                'package-lock.json': 'proposed lockfile is not installed',
            },
            1,
            'FALSE',
        ),
        ('gap', {'src/unsupported.go': 'package feature\n'}, 3, 'UNKNOWN'),
        ('local-state', {'.invaria/demo': 'fixture'}, 1, None),
    ]
    rows = []
    for i, (name, edits, code, expected) in enumerate(cases, 1):
        folder = temp / str(i)
        folder.mkdir()
        output = folder / 'out'
        change, merge = generate(origin, base, i, edits)
        refs = dict(BASE=base, GITHUB_SHA=merge, CHANGE=change, NUMBER=str(i))

        def execute(script):
            return sp.run(
                ['bash', '-c', script],
                env=dict(env, RUNNER_TEMP=str(folder), GITHUB_OUTPUT=str(output), **refs),
                cwd=run,
                capture_output=True,
                timeout=120,
            )

        scan = execute(identify)
        if expected is None:
            assert scan.returncode == code and b'Local .invaria state' in scan.stderr
            rows.append(dict(name=name, scopeExit=code))
        else:
            assert scan.returncode == 0, scan.stderr
            review = name != 'clean'
            assert output.read_text().splitlines() == [f'review={str(review).lower()}', 'govern=true']
            result = execute(govern)
            assert result.returncode == code, (name, result)
            report = json.loads((folder / 'architecture-pr.json').read_bytes())
            assert report['truth'] == expected and report['previous']['truth'] == 'TRUE'
            assert (report['base']['revision'], report['head']['revision']) == (base, merge)
            assert report['base']['policyHash'] == report['head']['policyHash']
            hits = [r for r in report['rules'] if r['truth'] == 'FALSE']
            if name == 'blocked':
                assert [r['ruleId'] for r in hits] == ['databaseOwner']
                assert hits[0]['witnesses'][0]['span'][0] == 1
            rows.append(dict(name=name, code=code, truth=report['truth'], review=review, merge=merge))
        assert git(run, 'rev-parse', 'HEAD') == base and not git(run, 'status', '--porcelain')
    return dict(base=base, workflow=sha256(raw).hexdigest(), runner='local', checks=rows)


if __name__ == '__main__':
    with TemporaryDirectory() as dest:
        result = exercise(Path(dest), git(root, 'rev-parse', 'HEAD'))
    Path(sys.argv[1]).write_text(json.dumps(result, indent=2) + '\n')
    print(result)
