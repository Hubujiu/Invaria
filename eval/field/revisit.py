"""Replay only the interfaces behind known misses, with the archived evaluator. No retrials."""

from pathlib import Path
import json
import os
import sys
from tempfile import TemporaryDirectory

out = Path(os.environ['REPORT']) / 'regression'
os.environ.update(REPORT=os.environ['OLDREP'], RUN=os.environ['OLDENV'], READCLI=os.environ['BASECLI'])
sys.path.insert(0, str(Path(os.environ['ARCHIVE']) / 'eval/m2'))

from guidance import CASES, inputs, mutations, client, load, RUN, CLI  # noqa: E402
from private_field import original, check, collect  # noqa: E402


def detail(case, exe, work):
    inspected, expected, folder = inputs(case)
    old = load(RUN / case / 'session.json')
    c = client(dict(old, cli=str(exe), db=str(work)))
    sync = c.run('sync', '--policy', RUN / case / 'policy.json')
    assert sync == load(folder / '0-sync.json')['result']
    view = sync['view']
    for r, signed, seat in mutations(case):
        assert r['view'] == view
        response = c.run(
            *r['args'],
            '--key',
            RUN / case / (seat + '.pem'),
            '--expect-view',
            view,
            '--request',
            seat + '-' + str(r['n']),
        )
        assert response == signed
        view = response['view']
        if view == inspected['view']:
            output = c.run(*inspected['args'], '--view', view)
            assert {k: v for k, v in output.items() if k != 'governance'} == expected
            return output
    raise AssertionError('No matching signed question')


def save(file, row):
    (out / file).write_text(json.dumps(row, ensure_ascii=False, indent=2) + '\n')


r = original()
with TemporaryDirectory() as tmp:
    row = collect(Path(tmp), r['args'])
    check(row, r['args'], json.loads(r['stderr']))
    save('lowdb-field.json', row)
hints = {}
for case in CASES:
    with TemporaryDirectory() as tmp:
        before = detail(case, os.environ['READCLI'], Path(tmp) / 'before')
        after = detail(case, CLI, Path(tmp) / 'after')
    assert 'governance' not in before
    rule = after['governance']['resources']
    assert len(rule) == 1 and rule[0]['relation'] == CASES[case][2]
    hints[case] = dict(old=before, new=after)
    print(case, rule[0]['relation'], rule[0]['binding'])
save('legacy-guidance.json', hints)
