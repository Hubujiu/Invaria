"""Offline rehearsal of the application workflow with two independent Git histories."""
from itertools import takewhile
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

if not __debug__:
    raise RuntimeError('Consumer workflow checks require Python assertions')

root = Path(__file__).resolve().parents[2]
template = (root / 'compiler/templates/consumer.yml').read_text()
lines = template.splitlines()
# Execute the exact literal run blocks. GitHub event data is passed in the
# environment, never interpolated into shell programs.
def block(name):
    i = lines.index('        id: ' + name)
    j = lines.index('        run: |', i)
    assert not any(line.startswith('      - ') for line in lines[i:j])
    body = '\n'.join(s[10:] for s in takewhile(lambda s: s.startswith('          '), lines[j + 1:]))
    assert body and '${{' not in body
    return body


def run(cwd, *command, status=0, **env):
    result = subprocess.run(command, cwd=cwd, capture_output=True, text=True, timeout=60,
                            env={**environment, **env})
    if result.returncode != status:
        raise AssertionError(f'{command[0]} exit {result.returncode}, expected {status}\n'
                             + result.stdout + result.stderr)
    return result.stdout.strip()


def step(name, cwd, **env):
    return run(cwd, 'bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', block(name), **env)


def git(cwd, *args):
    return run(cwd, 'git', *args)


def commit(cwd, title):
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-qm', title)
    return git(cwd, 'rev-parse', 'HEAD')


with tempfile.TemporaryDirectory(prefix='invaria consumer ') as tmp:
    work = Path(tmp)
    tool, app, remote = (work / name for name in ('tool', 'app', 'origin'))
    environment = dict(PATH=os.environ['PATH'], HOME=tmp, GITHUB_WORKSPACE=tmp, LANG='C.UTF-8',
        GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1', GITHUB_SERVER_URL='https://github.com',
        GIT_AUTHOR_NAME='Test', GIT_COMMITTER_NAME='Test', GIT_AUTHOR_EMAIL='ci@example.invalid',
        GIT_COMMITTER_EMAIL='ci@example.invalid', INVARIA_SOURCES='src',
        GITHUB_REPOSITORY='shop/orders', TOOL_REPOSITORY='reviewed/tool')

    # Install from reviewed files only. Reuse already installed dependencies
    # from the trusted test checkout without invoking npm in the application.
    shutil.copytree(root / 'compiler', tool / 'compiler',
                    ignore=shutil.ignore_patterns('node_modules', '__pycache__', '*.pyc'))
    for rel in ('package.json', 'package-lock.json'):
        (tool / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / rel, tool / rel)
    git(tool, 'init', '-q', '-b', 'main')
    environment['TOOL_SHA'] = commit(tool, 'Trusted compiler')
    (tool / 'node_modules').symlink_to(root / 'node_modules', target_is_directory=True)
    step('pin', work)
    step('verify', tool)
    step('verify', tool, status=1, TOOL_SHA='0' * 40)
    for override in [dict(TOOL_SHA='main'), dict(TOOL_SHA=''), dict(TOOL_REPOSITORY='Shop/Orders')]:
        step('pin', work, status=1, **override)
    assert template.count('npm ci ') == 1 and 'working-directory: tool\n        run: |\n          npm ci ' in template
    assert 'eval:' not in template and 'environment: invaria-policy' in template
    assert template.count('persist-credentials: false') == 2
    print('PASS separate pinned tool required, floating or missing revisions rejected')

    shutil.copytree(root / 'examples/polyglot/typescript', remote, ignore=shutil.ignore_patterns('.invaria'))
    # Neither the base nor the proposed application supplies the analyzer.
    (remote / 'compiler').mkdir()
    for module in ('cli', 'scope'):
        (remote / f'compiler/{module}.mjs').write_text('throw Error("ran application compiler")\n')
    (remote / 'package.json').write_text('{"scripts":{"preinstall":"exit 1"}}\n')
    git(remote, 'init', '-q', '-b', 'main')
    good = commit(remote, 'Orders reserve through the owner')
    git(work, 'clone', '-q', '--no-local', '--no-checkout', str(remote), str(app))
    assert git(app, 'rev-parse', 'HEAD') != environment['TOOL_SHA']
    source = 'src/orders/checkout.ts'
    clean = (remote / source).read_text()
    bypass = """import { Stock } from '../ledger/data.ts'

export function Checkout(sku: string, qty: number) {
  Stock.set(sku, 0)
  return true
}
"""
    relaxed = json.loads((remote / 'invaria.json').read_text())
    modules = relaxed['modules']
    modules['inventory'] = [modules['inventory'], modules.pop('orders')]

    broken = None
    for number, (scenario, edits, verdict, review) in enumerate([
        ('normal', {source: clean.replace('return Reserve', 'return qty > 0 && Reserve')}, 0, 'false'),
        ('violation', {source: bypass}, 1, ''),
        ('policy-only', {'invaria.json': json.dumps(relaxed)}, 1, ''),
        ('fixed', {source: clean}, 0, 'false'),
        ('approval', {'invaria.json': json.dumps(relaxed)}, 0, 'true'),
        ('outside', {'scripts/other.ts': 'throw Error("outside src")\n'}, 0, 'true'),
    ], 1):
        base = broken if scenario in ('policy-only', 'fixed') else good
        assert base
        git(remote, 'switch', '-q', '--detach', base)
        for rel, body in edits.items():
            (remote / rel).parent.mkdir(parents=True, exist_ok=True)
            (remote / rel).write_text(body)
        change = commit(remote, scenario)
        git(remote, 'switch', '-q', '--detach', base)
        git(remote, 'merge', '--no-ff', '-qm', 'Synthetic merge', change)
        merge = git(remote, 'rev-parse', 'HEAD')
        git(remote, 'update-ref', f'refs/pull/{number}/merge', merge)
        if scenario == 'violation':
            broken = merge
        git(app, 'switch', '-q', '--detach', base)
        environment.update(BASE=base, CHANGE=change, GITHUB_SHA=merge, NUMBER=str(number),
                           GITHUB_OUTPUT=str(work / 'status'), GITHUB_STEP_SUMMARY=str(work / 'summary'))
        if scenario == 'normal':
            step('fetch', app, READ_TOKEN='fixture', CHANGE=base, status=1)
        step('fetch', app, READ_TOKEN='fixture')
        status = work / 'status'
        status.write_text('')
        step('gate', app, status=1 if verdict == 1 else 0)
        assert status.read_text() == (f'review={review}\n' if review else '')
        out = app / 'output/review'
        result = json.loads((out / 'verdict.json').read_text())
        assert result['review']['base']['revision'] == base and result['review']['head']['revision'] == merge
        assert result['verdict'] == ('blocked' if verdict == 1 else 'review' if scenario == 'approval' else 'pass')
        assert result['policySource'] == 'internal'
        model = json.loads((out / 'model.json').read_text())
        assert model['review'] == result['review']
        assert git(app, 'rev-parse', 'HEAD') == base and not (app / 'node_modules').exists()
        assert not (tool / 'output').exists()
        assert (out / 'report.md').read_text() in (work / 'summary').read_text()
        assert (out / 'index.html').stat().st_size > 1000
        if verdict == 1:
            assert [(d['rule'], d['file'], d['line']) for d in model['projections'][0]['diagnostics']] == [
                ('OWNER_WRITE', source, 4)]
            sarif = json.loads((out / 'report.sarif').read_text())
            finding = next(d for d in sarif['runs'][0]['results'] if d['ruleId'] == 'OWNER_WRITE')
            site = finding['locations'][0]['physicalLocation']
            assert site['artifactLocation']['uri'] == source and site['region']['startLine'] == 4
            step('final', work, status=1, GATE='failure', REVIEW='true', POLICY='success')
        if scenario in ('approval', 'policy-only'):
            assert git(app, 'diff', '--name-only', base, merge) == 'invaria.json'
            assert result['review']['policy']['requiresApproval'] and result['review']['policy']['changed']
            assert (out / 'trusted-changes.txt').read_text().strip() == 'invaria.json'
        if scenario == 'outside':
            assert (out / 'scope-changes.txt').read_text() == '"scripts/other.ts"\n'
        if review == 'true':
            step('approve', work, status=1, REVIEW_ENABLED='')
            step('approve', work, REVIEW_ENABLED='true')
            for state in ('failure', 'skipped', 'cancelled'):
                step('final', work, status=1, GATE='success', REVIEW=review, POLICY=state)
        if review:
            step('final', work, GATE='success', REVIEW=review,
                 POLICY='success' if review == 'true' else 'skipped')
        print(f'PASS {scenario} verdict={verdict} review={review or "blocked"}')
        shutil.rmtree(out)
        shutil.rmtree(app / '.invaria')
