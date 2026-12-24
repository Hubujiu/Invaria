"""Reconcile every Git object and recreated worktree, exact name positions and full slices."""

import json
import re
import sys
from collections import Counter
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from common import Client, ROOTS, dump, locate, materialize, sha, listing, state_bytes
from corpus import contents, language, encoded
from score import reference, declaration_counts, score_files, symbols_pass


def inspect_slices(db, tree, root, revision, oracle):
    source = {p: x for p, x in tree.items() if language(p) and x[0].startswith('100')}
    actual, spans = {}, Counter()
    for f, b in contents(root, source):
        filehash, issue, text, anchors, requests = db.execute(
            'SELECT sha,issue,source,anchors,requests FROM files WHERE file=?', (f,)
        ).fetchone()
        found = []
        actual[revision, f] = (filehash, issue or 'parsed', found)
        if issue:
            continue
        assert text.encode() == b and sha(b) == filehash
        pattern = r'\r\n?|[\n\u2028\u2029]' if language(f) != 'py' else r'\r\n?|\n'
        begins = [0] + [m.end() for m in re.finditer(pattern, text)]
        chunks = [text[a:z] for a, z in zip(begins, begins[1:] + [len(text)])]
        starts = [0]
        for s in chunks:
            starts.append(starts[-1] + len(s.encode()))

        def offset(i, col):
            s = chunks[i - 1]
            if s.isascii():
                assert 1 <= col <= len(s) + 1
                return starts[i - 1] + col - 1
            u = s.encode('utf-16-le')
            assert 0 <= 2 * (col - 1) <= len(u)
            return starts[i - 1] + len(u[: 2 * (col - 1)].decode('utf-16-le').encode())

        def part(span):
            a, c, d, e = span
            start, end = offset(a, c), offset(d, e)
            assert 0 <= start < end <= len(b), (f, span)
            return start, end

        for kind, *span in json.loads(anchors):
            start, end = part(span)
            assert b[start:end].decode()
            spans[kind] += 1
        for r in json.loads(requests):
            a, z = part(r['span'])
            assert r['digest'] == sha(b[a:z]), (f, r)
            spans['dependencies'] += 1
        for name, raw in db.execute('SELECT name,data FROM symbols WHERE file=? ORDER BY pos', (f,)):
            s = json.loads(raw)
            a, z = part(s['span'])
            x, y = part(s['nameSpan'])
            u, v, w = s['bytes']
            assert (a, z) == (u, w) and a <= x < y <= z and b[x:y].decode() == name, (f, name, s)
            if v is not None:
                assert u <= v <= w
                assert (b[u:v].decode() + b[v:w].decode()).encode() == b[u:w]
                spans['bodies'] += 1
            found.append([s['kind'], s['owner'], name, *s['nameSpan']])
            spans['declarations'] += 1
    labels = {k: v for k, v in oracle.items() if k[0] == revision}
    if labels:
        return (*declaration_counts(labels, actual), spans)
    assert not actual
    return {}, [], spans


def inspect(r, oracle, work):
    root, rev = locate(r), r['rev']
    with TemporaryDirectory() as tmp:
        state = Path(tmp) / 'state'
        if work:
            target = Path(tmp) / 'project'
            tree = materialize(root, rev, target, worktree=True)
        else:
            target = root
            tree = listing(root, rev)
        client = Client(target, state, None if work else rev)
        cold = client.run('sync')
        warm = client.run('sync')
        assert cold['view'] == warm['view'] and warm['parsed'] == 0 and warm['invalidated'] == 0
        result = {
            'repo': r['repo'],
            'rev': rev,
            'mode': 'work' if work else 'git',
            'cold': cold,
            'warm': warm,
            'cost': client.trace[:],
            'disk': state_bytes(state),
        }
        with closing(client.open()) as db:
            rows = [
                dict(file=p, mode=m, bytes=n, state=issue or 'parsed', storedText=stored)
                for p, m, n, issue, stored in db.execute(
                    'SELECT file,mode,bytes,issue,source IS NOT NULL FROM files ORDER BY file'
                )
            ]
            gaps = score_files(rows, tree, None if work else rev, cold.get('revision'))
            assert len(rows) == cold['files'] and cold['parsedFiles'] == len(rows) - gaps
            assert dict(Counter(r['state'] for r in rows if r['state'] != 'parsed')) == cold['gaps']
            result['inventory'] = sha(encoded(rows))
            result['coverage'] = client.run('coverage', '--view', cold['view'])
            assert sum(x['files'] for x in result['coverage']['syntax']) == r['entries']
            assert sum(x['bytes'] for x in result['coverage']['syntax']) == r['bytes']
            if not work:
                counts, errors, spans = inspect_slices(db, tree, root, rev, oracle)
                result.update(counts=counts, errors=errors, spans=spans)
            hashes = {}
            for table, order in [('files', 'file'), ('symbols', 'file,pos'), ('links', 'file,pos')]:
                import hashlib

                h = hashlib.sha256()
                for record in db.execute('SELECT * FROM ' + table + ' ORDER BY ' + order):
                    row = list(record)
                    if table == 'files':
                        row[2] = None
                        if row[7] in ('link', 'submodule', 'restricted', 'size'):
                            row[5] = row[6] = None
                    h.update(encoded(row))
                hashes[table] = h.hexdigest()
            result['structural'] = hashes
        return result


def main(dest, source):
    oracle = reference(source)
    all_counts = {lang: Counter() for lang in ('js', 'ts', 'py')}
    for i, r in enumerate(ROOTS):
        path = dest / (r['rev'] + '.json')
        if path.exists():
            pair = json.loads(path.read_bytes())
        else:
            pair = [inspect(r, oracle, flag) for flag in (False, True)]
            dump(path, pair)
        a, b = pair
        assert a['structural'] == b['structural'] and a['inventory'] == b['inventory'], (
            r,
            a['structural'],
            b['structural'],
        )
        for lang, c in a['counts'].items():
            all_counts[lang].update(c)
        print(i, r['repo'], a['cold']['files'], a['cold']['parsedFiles'], len(a['errors']), flush=True)
    dump(dest / 'summary.json', all_counts)
    print(all_counts)
    symbols_pass(all_counts)


if __name__ == '__main__':
    main(*map(Path, sys.argv[1:]))
