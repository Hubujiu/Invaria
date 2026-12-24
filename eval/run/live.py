"""Replay facts approved by actual participants. Requires completed author/reviewer/reader seats."""

from contextlib import closing
import json
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory
from common import Client, SPEC, dump, encoded, sha, tree_digest
from governance import formal_edges
from participants import home, seat
from score import score_view, ACTIONS, truth_for

out = Path(sys.argv[1])


def stage(case, root, state, target, step, ref, label):
    users = [Client(root, target / name, ref) for name in ('inc', 'full')]
    expected = SPEC['gates'][label][0]
    exitcode = ACTIONS[truth_for(expected)][0]
    for i, c in enumerate(users):
        if not c.state.exists():
            shutil.copytree(state, c.state)
        sync = c.run('sync', *(['--full'] if i else []))
        view = sync['view']
        check = c.run('check', code=exitcode)
        assert {r['ruleId']: r['truth'] for r in check['rules']} == expected
        graph = c.run('graph', '--view', view)
        claims = c.run('claim', 'list', '--view', view)
        md = c.run('export', '--format', 'md', '--view', view)
        queue = c.run('queue', '--view', view)
        assert len(claims['items']) == 1
        id = claims['items'][0]['id']
        detail = c.run('claim', 'show', id, '--view', view)['items'][0]
        assert {k: detail[k] for k in claims['items'][0]} == claims['items'][0]
        assert detail['dependencies'] and len(detail['history']) >= 2
        with closing(c.open()) as db:
            h = sha(encoded(tree_digest(db)))
            formal = formal_edges(db)
        edges = score_view(label, check, graph, claims, md, formal)
        record = dict(
            check=check,
            detail=detail,
            claims=claims,
            graph=graph,
            markdown=md,
            queue=queue,
            formal=formal,
            hash=h,
        )
        if not i:
            first = record
            fact = claims['items'][0]
            data = dict(
                at=step,
                gate=label,
                revision=ref,
                view=view,
                id=id,
                active=fact['active'],
                reasons=fact['reasons'],
                truth=check['truth'],
                exit=exitcode,
                parsed=sync['parsed'],
                increment=h,
                edges=edges,
            )
        else:
            assert first == record
            data.update(rebuild=h)
    print(case, step, data['active'], data['truth'], flush=True)
    dump(out / case / (step + '.json'), {**first, 'trace': [c.trace for c in users]})
    return data


def replay(case):
    record = json.loads((home / (case + '-reader') / 'settings.json').read_bytes())
    source = Path(record['target'])
    base = Path(record['state'])
    conf = SPEC[case]
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        results = []
        if case == 'lowdb':
            for step, field, expected in zip(
                ['reviewed', 'docs', 'changed', 'rollback'],
                ['start', 'unchanged', 'changed', 'start'],
                conf['expect'],
            ):
                rev = conf[field]
                label = 'lowdb-' + ('reviewed' if expected == 'active' else step)
                row = stage(case, source, base, folder, step, rev, label)
                assert row['active'] == (expected == 'active')
                results.append(row)
                if step == 'changed' and not (home / 'lowdb-revisit').exists():
                    state = home / 'lowdb' / 'after'
                    shutil.copytree(folder / 'inc', state)
                    seat(
                        'lowdb-revisit',
                        {
                            **record,
                            'ref': rev,
                            'view': row['view'],
                            'state': str(state),
                            'role': 'revisit',
                            'max': 14,
                        },
                    )
        else:
            f = source / conf['path']
            docs = source / 'docs.md'
            original = f.read_text()
            assert original == conf['injection'] and not docs.exists()
            try:
                for step in ('reviewed', 'trivia', 'docs', 'body', 'rollback'):
                    if step == 'trivia':
                        f.write_bytes(
                            (
                                '// moved\r\n' + original.replace('sku, 0', 'sku,  0').replace('\n', '\r\n')
                            ).encode()
                        )
                    if step == 'docs':
                        docs.write_text('Unrelated documentation')
                    if step == 'body':
                        f.write_text(original.replace('0)', '99)'))
                    if step == 'rollback':
                        f.write_text(original)
                    results.append(stage(case, source, base, folder, step, None, 'market-' + step))
            finally:
                f.write_text(original)
                docs.unlink(missing_ok=True)
        assert len({r['id'] for r in results}) == 1 and results[0]['view'] == record['view']
        dump(out / (case + '.json'), results)


if __name__ == '__main__':
    for name in ('lowdb', 'market'):
        replay(name)
