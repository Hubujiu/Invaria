"""Check a clean install of the private CLI package, current docs and self-index."""

from contextlib import closing
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
from tempfile import TemporaryDirectory
from common import PROJECT, Client, dump, git, listing, sha


def commands(section):
    return re.findall(r'```bash\n(.*?)\n```', section, re.S)


def examples(app, tmp):
    usage = (app / 'docs/usage.md').read_text()
    readme = (app / 'README.md').read_text()
    quick = commands(readme)[0].split('\n', 1)[1]  # npm ci belongs to the separate source checkout.
    demo = commands(usage.split('## 完整演示\n', 1)[1].split('## 旧选区接口', 1)[0])
    assert len(demo) == 4 and 'npm ' not in quick
    # The documentation is part of the verified tool package, not a target repository.
    transcripts = {}
    for name, script, exit_code in [
        ('quick', quick, 3),
        ('view', commands(usage)[0], 0),
        ('lifecycle', '\n'.join(demo), 0),
    ]:
        p = sp.run(
            ['bash', '-euo', 'pipefail', '-c', script],
            cwd=app,
            capture_output=True,
            text=True,
            timeout=60,
            env={'PATH': os.environ['PATH'], 'TMPDIR': str(tmp), 'HOME': str(tmp)},
        )
        assert p.returncode == exit_code and not p.stderr, (
            name,
            p.returncode,
            p.stderr[:500],
            p.stdout[-600:],
        )
        transcripts[name] = p.stdout
    assert '路径存在性 TRUE' in transcripts['lifecycle']
    evidence = [json.loads(row) for row in transcripts['lifecycle'].splitlines() if row.startswith('{')]
    checks = [row for row in evidence if 'rules' in row]
    assert [r['truth'] for r in checks] == ['UNKNOWN', 'FALSE', 'UNKNOWN']
    assert any(r.get('stale') == 1 for r in evidence)
    assert any('onlyInventoryWrites` | FALSE' in row for row in transcripts['lifecycle'].splitlines())
    return transcripts


def selftest(exe, root, pin):
    files = listing(PROJECT, pin)
    trusted = root / 'approved.json'
    trusted.write_bytes(git(PROJECT, 'show', pin + ':invaria.json'))
    cli = Client(PROJECT, root / 'index', pin, exe)
    initial = cli.run('sync', '--policy', trusted)
    assert initial['revision'] == pin and initial['files'] == len(files)
    check = cli.run('check', '--view', initial['view'], code=3)
    actual = {r['ruleId']: r['truth'] for r in check['rules']}
    assert actual == dict(databaseOwner='TRUE', independentOperations='TRUE', neutralLanguages='UNKNOWN')
    with closing(cli.open()) as db:
        modules = [
            p for p in files if p.endswith('.mjs') and p.startswith(('src/', 'compiler/', 'integrations/'))
        ]
        for f in modules:
            assert db.execute('SELECT lang,issue FROM files WHERE file=?', (f,)).fetchone() == ('js', None)
    stats = cli.run('coverage', '--view', initial['view'])
    return dict(sync=initial, check=check, coverage=stats, modules=modules, cost=cli.trace)


def verify(app, out):
    app = app.resolve()
    exe = app / 'src/cli.mjs'
    pin = os.environ['PIN']
    for p in app.rglob('*'):
        assert not p.name.endswith(('.pem', '.sqlite')) and p.name not in ['.invaria', 'eval']
    release = json.loads((app / 'package.json').read_bytes())
    public = sp.check_output([app.parent / '.bin/invaria', '--version'], text=True).strip()
    assert public == release['version']
    runtime = [
        p
        for p in listing(PROJECT, pin)
        if p.startswith('src/')
        or p in ['compiler/cli.mjs', 'integrations/mcp/server.mjs', 'examples/market.policy.json']
    ]
    for path in runtime:
        assert (app / path).read_bytes() == git(PROJECT, 'show', pin + ':' + path)
    digest = {p: sha((app / p).read_bytes()) for p in runtime}
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        result = selftest(exe, folder, pin)
        transcripts = examples(app, folder)
        for name, text in transcripts.items():
            (out / (name + '.log')).write_text(text)
    dump(out / 'self-index.json', result)
    dump(out / 'installed.json', dict(version=public, files=digest, examples=list(transcripts), pin=pin))
    print(
        public,
        len(runtime),
        'runtime files',
        len(result['modules']),
        'parsed modules',
        len(transcripts),
        'demo flows',
    )


if __name__ == '__main__':
    verify(*map(Path, sys.argv[1:]))
