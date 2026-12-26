"""Measure the actual Git delivery and the locked installation. Use the frozen M1 line definition."""

import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import CLI, PROJECT, git
from engineering import imports, installed, source_stat


def collect(root):
    def runtime(artifact):
        return (root / artifact / 'runtime-commit.txt').read_text().strip()

    release = git(PROJECT, 'rev-parse', 'HEAD').decode().strip()
    snapshots = json.loads((root / 'baselines/engineering.json').read_bytes())
    revisions = {key: row['commit'] for key, row in snapshots['sources'].items()}
    revisions.update(
        functional=runtime('foundation/quality'),
        optimized=runtime('optimization/verified/quality'),
        retained='bfd246114732863befb60345b8e866264f574d2e',
        scope=runtime('scope/quality'),
        qualified=runtime('quality'),
        delivery=release,
    )
    application = ['src', 'compiler', 'integrations', 'package.json', 'package-lock.json']
    assert not git(PROJECT, 'diff', '--name-only', revisions['qualified'], release, '--', *application)
    assert not git(PROJECT, 'diff', '--name-only', revisions['optimized'], revisions['retained'], '--', *application)
    sources = {name: source_stat(commit) for name, commit in revisions.items()}
    for k in snapshots['sources']:
        assert sources[k] == snapshots['sources'][k]
    runtime_dir = CLI.parents[1]
    modules = installed(runtime_dir)
    assert modules == snapshots['installed']
    source = sources['delivery']
    policy = git(PROJECT, 'show', release + ':examples/market.semantic.json').count(b'\n')
    demo = git(PROJECT, 'show', release + ':scripts/demo-semantic.mjs').count(b'\n')
    return dict(
        sources=sources,
        installed=modules,
        installedBytes=sum(x['bytes'] for x in modules.values()),
        semanticPolicy=policy,
        demoScript=demo,
        includingProfilesPoliciesDemo=source['plusProfilesAndPolicies'] + policy + demo,
        **imports(runtime_dir),
    )


if __name__ == '__main__':
    print(json.dumps(collect(Path(os.environ['REPORT'])), indent=2, ensure_ascii=False, sort_keys=True))
