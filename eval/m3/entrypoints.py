"""Explicit P03 entry-point contract on the four real first-parent histories."""

import json
import os
import subprocess as sp
import sys
from pathlib import Path
from posixpath import dirname, join, normpath
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import Client, dump, git

here = Path(__file__).resolve().parent

plans = json.loads((here / 'entrypoints.json').read_bytes())
histories = json.loads((here.parent / 'field/history.json').read_bytes())
compiler = Path(os.environ['MAIN']) / 'node_modules/typescript'
extract = """
const ts=require(process.argv[1])
const f=ts.createSourceFile('unit.ts', require('node:fs').readFileSync(0,'utf8'), ts.ScriptTarget.Latest)
if(f.parseDiagnostics.length) process.exit(1)
const items=f.statements.filter(s=>ts.isExportDeclaration(s) && !s.exportClause && !s.isTypeOnly)
console.log(JSON.stringify(items.map(s=>[s.moduleSpecifier.text, f.getLineAndCharacterOfPosition(s.getStart(f)).line + 1])))
"""


def verify(repo, rev, links):
    files = set(git(repo, 'ls-tree', '-rz', '--name-only', rev).decode().split('\0'))
    lines = []
    for file, request, target in links:
        code = git(repo, 'show', rev + ':' + file)
        parsed = json.loads(sp.check_output(['node', '-e', extract, compiler], input=code))
        (number,) = (line for name, line in parsed if name == request)
        path = normpath(join(dirname(file), request))
        assert files & {path + ext for ext in ['.ts', '.tsx', '.js', '/index.ts', '/index.js']} == {target}
        lines.append(number)
    return lines


def check(c, view, entries):
    report = c.run('export', '--kind', 'architecture', '--view', view)
    declarations = report['architecture']['declarations']
    assert {r['name'] for r in declarations if r['status'] == 'bound'} == entries


def run(base, out):
    result = []
    for project, plan in plans.items():
        repo = base / project
        seq = list(reversed(histories[project]))
        assert (
            seq
            == git(repo, 'rev-list', '--first-parent', '--reverse', '-n', str(len(seq)), seq[-1])
            .decode()
            .splitlines()
        )
        rules = [
            dict(id=mod, kind='entrypoints', module=mod, paths=entries)
            for mod, entries in plan['public'].items()
        ]
        entries = {path for paths in plan['public'].values() for path in paths}
        links = plan.get('reexports', [])
        with TemporaryDirectory() as folder:
            policy = Path(folder) / 'policy.json'
            dump(policy, dict(schema=4, modules=plan['modules'], rules=rules))
            c = Client(repo, Path(folder) / 'state', seq[0])
            check(c, c.run('sync', '--policy', policy)['view'], entries)
            steps = []
            for old, new in zip(seq, seq[1:]):
                changed = set(
                    git(repo, 'diff', '--name-only', '--no-renames', '-z', old, new).decode().split('\0')
                ) - {''}
                c.ref = new
                r = c.run('sync', '--impact')
                check(c, r['view'], entries)
                actual = r['impact']['certain']['entrypoints']
                possible = r['impact']['possible']['entrypoints']
                assert set(r['impact']['certain']['files']) == changed
                assert set(actual) == entries & changed
                assert set(possible) <= entries - changed
                required, lines = [], []
                if links and links[-1][-1] in changed:
                    lines = [verify(repo, v, links) for v in (old, new)]
                    required = sorted(f for f, _, _ in links if f not in changed)
                    assert set(required) <= set(possible)
                steps.append(
                    dict(
                        before=old,
                        after=new,
                        files=sorted(changed),
                        actual=actual,
                        possible=possible,
                        required=required,
                        lines=lines,
                    )
                )
            result.append(dict(project=project, entries=sorted(entries), steps=steps))
            print(project, len(steps), sum(len(t['actual']) for t in steps), flush=True)
    dump(out, result)


if __name__ == '__main__':
    run(*map(Path, sys.argv[1:]))
