"""Recompute M0 source attestation and R0-R4. No result can change these inputs."""
import csv
import io
import json
import os
import sys
import tarfile
from pathlib import Path
from corpus import DATA, HISTORY, ROOTS, contents, deltas, encoded, git, listing, locate, sha, subset


def csv_rows(name):
    with (DATA / name).open(encoding='utf-8-sig', newline='') as f:
        return list(csv.reader(f))[1:]


def attestation():
    rows = csv_rows('files.csv')
    assert len(rows) == len({r[0] for r in rows}) == 1087
    assert all(all(r[1:5]) for r in rows)
    versions = []
    for i, row in enumerate(ROOTS[-3:]):
        root, rev = locate(row), row['rev']
        expected = {r[0]: r[6 + 2*i] for r in rows if r[6 + 2*i]}
        archive = git(root, 'archive', '--format=tar', rev)
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            actual = {t.name: sha(tar.extractfile(t).read()) for t in tar if t.isfile()}
        assert actual == expected and len(actual) == row['entries']
        assert git(root, 'rev-parse', rev + ':examples/market').strip() == b'5da2e8c428a54f055806e141323543550516b6fa'
        if i:
            assert git(root, 'rev-parse', rev+'^').decode().strip() == ROOTS[i-4]['rev']
        directory = os.getenv(['MAIN', 'CORE', 'WT'][i])
        if directory:
            assert all(sha((Path(directory)/p).read_bytes()) == h for p, h in actual.items())
        versions.append([rev, len(actual), sha(encoded(actual))])
    assert len(csv_rows('languages.csv')) == 17 and len(csv_rows('acceptance.csv')) == 37
    read = lambda path: json.loads(git(root, 'show', ROOTS[-3]['rev']+':'+path))
    ledger = read('docs/gate/evidence/eval-v3.json')
    manifest = read('compiler/eval/manifest.json')
    ids = [s['name']+'/'+c for s in manifest['suites'] for c in s['cases']]
    expected = {r[0]: r[1] for r in csv_rows('cases.csv') if all(r[1:7])}
    assert len(ids) == len(expected) == len(ledger['cases']) == 215
    assert sorted(ids) == sorted(expected) == sorted(c['id'] for c in ledger['cases'])
    for c in ledger['cases']:
        data = {k:c.get(k) for k in ('id','phase','expected','actual','regression')}
        assert c['ok'] and sha(encoded(data)) == expected[c['id']]
    return dict(versions=versions, cases=len(ids), fingerprint=ledger['inputs'],
                rules=read('invaria.json')['forbidImports'], paths=len(rows))


def manifest():
    result = {'R0': attestation(), 'R1': [], 'R4': {}}
    assert len(ROOTS) == len({r['rev'] for r in ROOTS}) == 47
    assert sum(r['entries'] for r in ROOTS[:43]) == 6675
    for r in ROOTS:
        root, rev = locate(r), r['rev']
        files = listing(root, rev)
        assert len(files) == r['entries'] and sum(f[2] for f in files.values()) == r['bytes']
        result['R1'].append([rev, sha(encoded(files))])
    main = locate(ROOTS[-3])
    rev = ROOTS[-3]['rev']
    project_files = [p for p in listing(main, rev)
                     if p.startswith(('compiler/test/generalization/', 'docs/gate/evidence/release-holdout/'))
                     and p.endswith('.json')]
    result['R2'] = {p:sha(git(main,'show',rev+':'+p)) for p in project_files}
    assert len([p for p in project_files if p.endswith('projects.json')]) == 8
    tasks = {r['id']:r for r in map(json.loads,(DATA / 'public-tasks.jsonl').read_text().splitlines())}
    for r in json.loads((DATA / 'public-rubric.json').read_bytes()):
        for hint in r['referenceHints']:
            task = tasks[r['id']]
            assert hint['commit'] in task['sequence']
            repo = locate(next(t for t in ROOTS if t['repo'] == task['repo']))
            blob = git(repo, 'show', hint['commit']+':'+hint['file'])
            assert sha(blob) == hint['fileSha256'] and 1 <= hint['startLine'] <= hint['endLine'] <= len(blob.splitlines())
    assert len((DATA / 'public-tasks.jsonl').read_text().splitlines()) == 10
    saleor = ROOTS[43]
    root = locate(saleor)
    c, b, a = git(root,'rev-list','--first-parent','-3',saleor['rev']).decode().split()
    sample = git(main, 'show', ROOTS[-1]['rev']+':test/saleor/may-write-sites.json')
    assert json.loads(sample)['saleor'] == c and len(json.loads(sample)['sites']) == 223
    result['R3'] = dict(steps=[a,b,c,c,b,a], subset=sha(encoded(subset(root,c))), anchors=sha(sample))
    for name in HISTORY:
        r = next(r for r in ROOTS if r['repo'].split('/')[-1] == name)
        root = locate(r, long=True)
        revs = git(root, 'rev-list', '--first-parent', '--reverse', '-21', r['rev']).decode().split()
        assert len(set(revs)) == 21 and revs[-1] == r['rev']
        prev, steps = {}, []
        for rev in revs:
            now = listing(root, rev)
            delta = deltas(prev, now)
            steps.append([rev, len(now), sha(encoded(now)), len(delta), sha(encoded(delta))])
            prev = now
        result['R4'][r['repo']] = steps
    return encoded(result)+b'\n'


if __name__ == '__main__':
    path = DATA / 'manifest.json'
    data = manifest()
    if sys.argv[1:] == ['--initialize']:
        with path.open('xb') as dest:
            dest.write(data)
    assert data == path.read_bytes()
    print(json.dumps({'sha256':sha(data),'sourcePaths':1087,'cases':215,'roots':47,'histories':12,'transitions':240}))
