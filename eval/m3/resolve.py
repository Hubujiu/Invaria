"""P01 supplementary test. Full pinned Git trees, same 138 historical targets.

Separate runs with the exact available inputs. Never choose a tie by its
position. Round-tripping a known answer is only an addressability control.
"""

import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import ROOTS, Client, dump, locate
from navigation import groups


def query(c, view, site, level):
    args = ['resolve', site['name'], '--view', view, '--limit', 50]
    if level != 'name':
        args.extend(['--owner', site['owner']])
    if level == 'implementation':
        args.extend(['--implementation', '--signatures'])
    if level == 'address':
        args.extend(['--path', site['file']])
    out = []
    offset = 0
    while offset is not None:
        row = c.run(*args, '--offset', offset)
        assert row['view'] == view and len(out) == offset
        out.extend(row['items'])
        offset = row.get('nextOffset')
    assert len(out) == row['total']
    assert row['status'] == (
        'unique' if len(out) == 1 and out[0].get('id') else 'ambiguous' if out else 'unknown'
    )
    span = [site[k] for k in ('line', 'column', 'end', 'endColumn')]
    ranks = [
        i
        for i, hit in enumerate(out, 1)
        if hit['file'] == site['file'] and hit['span'] == span and hit.get('id')
    ]
    assert len(ranks) <= 1
    assert row['status'] != 'unique' or ranks == [1], (site, row)
    result = dict(total=len(out), status=row['status'], rank=ranks[0] if ranks else None)
    if level == 'implementation' and ranks:
        item = out[ranks[0] - 1]
        assert item['hasBody'] and item['signature']
        rebound = c.run('resolve', item['locator'], '--view', view)
        assert rebound['status'] == 'unique' and rebound['items'][0]['id'] == item['id']
        result['locator'] = item['locator']
    return result


def run(dest):
    modes = ('name', 'owner', 'address', 'implementation')
    projects = []
    for item, _ in groups():
        info = next(r for r in ROOTS if r['repo'] == item['repo'] and r['rev'] == item['rev'])
        with TemporaryDirectory() as tmp:
            c = Client(locate(info), Path(tmp) / 'state', item['rev'])
            head = c.run('sync')
            results = [
                dict(site=site, **{level: query(c, head['view'], site, level) for level in modes})
                for site in item['sites']
            ]
            projects.append(
                dict(
                    repo=item['repo'],
                    rev=item['rev'],
                    files=head['files'],
                    results=results,
                    calls=len(c.trace),
                )
            )
    rows = [x for p in projects for x in p['results']]
    assert len(projects) == 9 and len(rows) == 138
    metrics = {}
    for level in modes:
        data = [x[level] for x in rows]
        ranks = [r['rank'] for r in data if r['rank']]
        metrics[level] = dict(
            found=len(ranks),
            top1=ranks.count(1),
            top5=sum(r <= 5 for r in ranks),
            unique=sum(r['status'] == 'unique' for r in data),
            ambiguous=sum(r['status'] == 'ambiguous' for r in data),
            unknown=sum(r['status'] == 'unknown' for r in data),
        )
    print(metrics)
    dump(dest, dict(projects=projects, metrics=metrics))


if __name__ == '__main__':
    run(Path(sys.argv[1]))
