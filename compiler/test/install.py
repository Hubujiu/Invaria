"""Smoke-test the actual npm tarball in an unrelated empty, isolated project."""

import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[2]
version = json.loads((root / 'package.json').read_text())['version']
name = 'invaria-' + version + '.tgz'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    '--package', type=Path, default=root / name if (root / name).exists() else root / 'output' / name
)
default_assets = root / 'vendor' if (root / 'vendor/wheels').is_dir() else root / '.invaria/assets'
parser.add_argument('--assets', type=Path, default=os.environ.get('INVARIA_ASSETS', default_assets))
parser.add_argument(
    '--full', action='store_true', help='require all analyzers and replay the 16-language Git fixture'
)
args = parser.parse_args()
archive = args.package.resolve()
assets = args.assets.resolve()

with tempfile.TemporaryDirectory(prefix='invaria-clean-install-') as tmp:
    temp = Path(tmp)
    env = {
        k: v
        for k, v in os.environ.items()
        if k in ['PATH', 'LC_ALL', 'LANG', 'INVARIA_GO', 'INVARIA_JAVA', 'INVARIA_PYTHON']
    }
    env.update(
        HOME=tmp,
        npm_config_cache=str(temp / 'cache'),
        npm_config_offline='true',
        npm_config_userconfig=str(temp / 'user.npmrc'),
        npm_config_globalconfig=str(temp / 'global.npmrc'),
        GIT_CONFIG_GLOBAL='/dev/null',
        GIT_CONFIG_NOSYSTEM='1',
    )
    if (root / '.invaria/go/bin/go').is_file():
        env.setdefault('INVARIA_GO', str(root / '.invaria/go/bin/go'))
    (temp / 'package.json').write_text('{"private":true}')
    exe = './node_modules/.bin/invaria'
    directory = Path('node_modules/invaria')

    def run(*cmd, code=0, stderr=False):
        r = subprocess.run(cmd, cwd=temp, env=env, capture_output=True, text=True, timeout=180)
        if r.returncode != code:
            raise RuntimeError(' '.join(map(str, cmd)) + '\n' + r.stderr[-1024:] + '\n' + r.stdout[-1024:])
        return r.stderr if stderr else r.stdout

    run('npm', 'install', '--offline', '--ignore-scripts', '--no-fund', '--no-audit', archive)
    assert run(exe, '--version').strip() == 'Invaria ' + version
    assert not (temp / directory / 'compiler/test').exists()
    assert not (temp / directory / 'node_modules/playwright-core').exists()
    print(
        'PASS empty npm cache, offline install, CLI',
        version,
        'sha256',
        hashlib.sha256(archive.read_bytes()).hexdigest(),
    )
    for project in ['typescript', 'python']:
        example = directory / 'examples/polyglot' / project
        result = json.loads(run(exe, 'check', '--root', example, '--out', project))
        assert result['status'] == 'pass' and result['counts']['edges'] == 3
        assert json.loads(run(exe, 'verify', project))['exit'] == 0
        assert 'WRITE via Reserve → Hold' in run(
            exe, 'route', 'stock', 'Reserve', '--model', project + '/model.json', '--root', example
        )
        print('PASS standalone CLI check, verify and route', project)
    evidence = root / 'docs/gate/evidence'
    run('git', 'clone', '-q', '--branch', 'main', evidence / 'contracts.bundle', 'orders')
    cases = json.loads((evidence / 'contracts-report.json').read_bytes())['results']
    for head, base, code in [('good', None, 0), ('retry', 'good', 1), ('test_edit', 'good', 3),
                             ('relaxed', 'retry', 1), ('fixed', 'retry', 0)]:
        mode = ['pr', '--base', base] if base else ['check']
        result = run(exe, *mode, '--head', head, '--root', 'orders', '--out', head, code=code)
        expected = next(r for r in cases if r['name'] == head)
        assert hashlib.sha256(result.encode()).hexdigest() == expected['stdout']
        assert json.loads(run(exe, 'verify', head, code=code))['exit'] == code
        actual = run(exe, 'contracts', '--model', head + '/model.json', code=code)
        source = ['--base', base] if base else []
        assert actual == run(exe, 'contracts', *source, '--root', 'orders', '--head', head, code=code)
    run(exe, 'index', '--model', 'good/model.json', '--index', 'private')
    indexed = run(exe, 'search', 'reserve', '--model', 'good/model.json', '--index', 'private')
    assert indexed == run(exe, 'search', 'reserve', '--model', 'good/model.json')
    assert json.loads(indexed)['total'] > 0
    print('PASS installed signed retry contract, policy approval, repair, model queries and private text index')
    if (assets / 'wheels').is_dir() and (assets / 'headers').is_dir():
        run(
            env.get('INVARIA_PYTHON', 'python3'),
            '-I',
            directory / 'compiler/setup.py',
            '--offline',
            '--assets',
            assets,
        )
        for project in ['hybrid', 'sqlite']:
            example = directory / 'examples/polyglot' / project
            result = json.loads(run(exe, 'check', '--root', example, '--out', project))
            assert result['status'] == 'pass' and result['counts']['edges'] == 3
            print('PASS installed', project, result['engine'])
        for project in ['native', 'dispatch', 'sqlalchemy', 'jdbc']:
            example = directory / 'examples/boundaries' / project
            result = json.loads(run(exe, 'check', '--root', example, '--out', project))
            assert result['status'] == 'pass' and result['counts']['edges'] == 3
            flags = ['--variant', 'fast'] if project == 'native' else []
            route = run(exe, 'route', 'stock', 'Reserve', '--model', project + '/model.json', *flags)
            assert {
                'native': 'macro DEBIT',
                'dispatch': 'reflection inventory.Api.Reserve',
                'sqlalchemy': 'SQLAlchemy',
                'jdbc': 'JDBC PreparedStatement.executeUpdate',
            }[project] in route
            print('PASS installed', project, 'ownership path')
    elif args.full:
        raise ValueError('Full install validation requires the offline wheel and header archives')
    else:
        print(
            'Optional native assets absent. For full coverage set INVARIA_ASSETS to the offline vendor directory.'
        )
    if args.full:
        ready = json.loads(run(exe, 'doctor'))
        assert ready['status'] == 'ready' and not ready['unsupported'] and len(ready['checks']) == 18
        print(
            'PASS installed doctor',
            len(ready['checks']),
            'probes,',
            len(set(c['adapter'] for c in ready['checks'])),
            'adapters',
        )
        # Only alter the private throw-away extraction. A corrupted optional
        # component must make the Rust probe fail even on an otherwise clean system.
        wasm = temp / directory / 'compiler/adapters/extra/mbe/engine.wasm'
        original = wasm.read_bytes()
        try:
            wasm.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
            rust = directory / 'examples/polyglot/rust'
            invalid = json.loads(run(exe, 'doctor', '--root', rust, code=2))
            assert invalid['status'] == 'error' and len(invalid['checks']) == 1
            assert not invalid['checks'][0]['ok'] and invalid['checks'][0]['adapter'] == 'rust'
            assert 'checksum mismatch' in invalid['checks'][0]['error']
            print('PASS damaged Rust macro engine blocks installed doctor, exit 2')
        finally:
            wasm.write_bytes(original)
        header = temp / directory / 'compiler/adapters/extra/sqlite3.h.gz'
        original = header.read_bytes()
        try:
            native = directory / 'examples/polyglot/c'
            for kind, body in [
                ('altered', gzip.compress(gzip.decompress(original) + b'\n', mtime=0)),
                ('truncated', original[:-8]),
                ('missing', None),
            ]:
                if body is None:
                    header.unlink()
                else:
                    header.write_bytes(body)
                damaged = json.loads(run(exe, 'doctor', '--root', native, code=2))
                assert damaged['status'] == 'error' and len(damaged['checks']) == 1
                assert damaged['checks'][0]['error'] == 'Unverified SQLite C API header'
                assert 'Reinstall' in damaged['checks'][0]['hint']
                error = json.loads(run(exe, 'check', '--root', native, code=2, stderr=True))
                assert error['exit'] == 2 and error['message'] == 'Unverified SQLite C API header', error
                print('PASS', kind, 'SQLite header blocks installed doctor and check, exit 2')
        finally:
            header.write_bytes(original)
        run('git', 'clone', '-q', '--branch', 'main', evidence / 'warehouse.bundle', 'store')
        stamps = json.loads((evidence / 'warehouse-report.json').read_bytes())['results']
        for scenario, base, head, code in [('pr', 'good', 'bad', 1), ('fixed', 'bad', 'fixed', 0)]:
            stamp = next(r for r in stamps if r['name'] == scenario)
            result = run(
                exe, 'pr', '--root', 'store', '--base', base, '--head', head, '--out', scenario, code=code
            )
            assert len(json.loads(result)['diagnostics']) == (13 if code else 0)
            assert hashlib.sha256(result.encode()).hexdigest() == stamp['stdout']
            assert json.loads(run(exe, 'verify', scenario, code=code))['exit'] == code
            for f in [
                'model.json',
                'verdict.json',
                'manifest.json',
                'summary.md',
                'results.sarif',
                'index.html',
            ]:
                assert hashlib.sha256((temp / scenario / f).read_bytes()).hexdigest() == stamp[f], (scenario, f)
            print(
                'PASS installed 16-language CLI',
                base + '..' + head,
                'exit',
                code,
                'stdout and six artifacts identical',
            )
