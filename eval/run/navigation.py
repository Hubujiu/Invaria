"""Secondary historical 138-target navigation exercise. No model or semantic credit."""

import json
import os
import sys
from collections import defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory
from common import CLI, Client, ROOTS, call, dump, git, locate, sha

main = Path(os.environ['MAIN'])
core = Path(os.environ['CORE'])
p1 = Path(os.environ['WT'])


def load(folder, name):
    data = (folder / name).read_bytes()
    checks = (folder / 'SHA256SUMS').read_text().splitlines()
    assert sha(data) + '  ' + name in checks
    return json.loads(data)


def groups():
    origins = {r['repo']: r for r in ROOTS[:43]}
    folders = [
        main / 'compiler/test/generalization' / key for key in ('resources', 'unseen', 'third', 'fourth')
    ]
    for path in [*folders, core / 'docs/gate/evidence/release-holdout']:
        projects = load(path, 'projects.json')
        for item in load(path, 'sites.json'):
            if item['lang'] not in ['ts', 'py']:
                continue
            rev, repo = item['rev'], item['repo']
            project = next(p for p in projects if p['repo'] == repo)
            assert origins[repo]['rev'] == project['rev'] == rev
            files = {}
            for name, h in project['files'].items():
                data = git(locate(origins[repo]), 'show', rev + ':' + name)
                assert h == sha(data)
                files['src/' + name] = data
            yield item, files


def paged(exe, command, name, args):
    items = []
    offset = 0
    while offset is not None:
        rc, r, _ = call(exe, [command, name, *args, '--offset', offset, '--limit', 50])
        assert not rc, (name, r)
        items += r['items']
        offset = r.get('nextOffset')
        assert offset is None or offset == len(items) > 0
    return items


def run(item, files, tmp):
    for dest in ('work', 'old'):
        for name, data in files.items():
            p = tmp / dest / name
            p.parent.mkdir(exist_ok=True, parents=True)
            p.write_bytes(data)
    root = tmp / 'work'
    old = tmp / 'old'
    cache = tmp / 'cache'
    client = Client(root, tmp / 'state')
    index = client.run('sync')
    assert index['parsedFiles'] == len(files)
    a = main / 'compiler/cli.mjs'
    b = core / 'src/cli.mjs'
    c = p1 / 'src/index/cli.mjs'
    assert call(a, ['sync', '--root', old])[0] == 0
    rc, head, _ = call(c, ['sync', '--root', root, '--cache', cache])
    assert not rc and head['parsed'] == len(files)
    flags = ['--root', root, '--sensitive', '--locations', '--snapshot', head['snapshot']]
    requests = {
        'A': (a, 'find', ['--root', old]),
        'B': (b, 'search', flags),
        'C': (c, 'find', ['--cache', cache, '--snapshot', head['snapshot']]),
        'E': (CLI, 'find', ['--root', root, '--state', client.state, '--view', index['view']]),
    }
    queries = defaultdict(list)
    for site in item['sites']:
        queries[site['name']].append(site)
    results = []
    locations = {}
    for name, labels in queries.items():
        responses = {arm: paged(exe, cmd, name, options) for arm, (exe, cmd, options) in requests.items()}

        def location(row):
            # Keep non-location items in the result order, as in scripts/index/compare.mjs.
            r = row.get('site') or row
            return [r.get('file'), r['span'][0] if r.get('span') else r.get('line')]

        locations[name] = {arm: [location(row) for row in rows] for arm, rows in responses.items()}
        for s in labels:
            path = 'src/' + s['file']
            wanted = [path, s['line']]
            ranks = {
                arm: rows.index(wanted) + 1 if wanted in rows else None
                for arm, rows in locations[name].items()
            }
            span = [s['line'], s['column'], s['end'], s['endColumn']]
            hits = [
                h
                for h in responses['E']
                if h['file'] == path
                and h['span'] == span
                and (h['owner'] or [None])[-1] == s.get('owner')
                and h.get('id')
            ]
            exact = False
            if len(hits) == 1:
                hit = hits[0]
                full, signature, body = [
                    client.run('inspect', hit['id'], '--view', index['view'], '--part', part)
                    for part in ['full', 'signature', 'body']
                ]
                start, end = full['bytes']
                assert (
                    signature['source'] + body['source'] == full['source'] == files[path][start:end].decode()
                )
                assert sha(files[path][start:end]) == full['digest']
                exact = True
            results.append(dict(site=s, rank=ranks, exact=exact))
    return dict(
        repo=item['repo'],
        rev=item['rev'],
        files=len(files),
        queries=len(queries),
        locations=locations,
        results=results,
    )


def bench(output):
    projects = []
    for item, files in groups():
        with TemporaryDirectory() as tmp:
            result = run(item, files, Path(tmp))
        projects.append(result)
        print(item['repo'], len(result['results']), sum(r['exact'] for r in result['results']), flush=True)
    sites = [s for p in projects for s in p['results']]
    assert (
        len(projects),
        sum(p['files'] for p in projects),
        sum(p['queries'] for p in projects),
        len(sites),
    ) == (9, 58, 113, 138)
    table = {}
    for arm in 'ABCE':
        ranks = [s['rank'][arm] for s in sites if s['rank'][arm]]
        table[arm] = dict(found=len(ranks), first=ranks.count(1), top5=sum(x <= 5 for x in ranks))
    dump(output, dict(projects=projects, byLine=table, m1Exact=sum(s['exact'] for s in sites)))
    print(table)


if __name__ == '__main__':
    bench(Path(sys.argv[1]))
