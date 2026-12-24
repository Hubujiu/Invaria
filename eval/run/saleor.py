"""Bench the historical 1,145-file panel. A new process per operation, unchanged scope."""

import json
import math
import os
import re
import shutil
import sqlite3
import subprocess as sp
import threading
import time
import psutil
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from common import CLI, ROOTS, METER, SPEC, PROJECT, dump, materialize, state_bytes
from corpus import subset

P1 = Path(os.environ['WT']) / 'src/index/cli.mjs'
CORE = Path(os.environ['CORE']) / 'src/cli.mjs'
MAIN = Path(os.environ['MAIN']) / 'compiler/cli.mjs'
sample = json.loads((PROJECT / 'test/saleor/may-write-sites.json').read_bytes())
source = 'saleor/app/tasks.py'


def measure(exe, args, state):
    start = time.perf_counter()
    p = sp.Popen(['node', '--import', METER, exe, *map(str, args)], stdout=sp.PIPE, stderr=sp.PIPE)
    process = psutil.Process(p.pid)
    stop = threading.Event()
    peak = 0
    disk = 0

    def monitor():
        nonlocal peak, disk
        while not stop.is_set():
            try:
                children = process.children(recursive=True)
                rss = sum(q.memory_info().rss for q in [process, *children] if q.is_running())
                peak = max(peak, rss)
                disk = max(disk, state_bytes(state))
            except (ProcessLookupError, FileNotFoundError, psutil.Error):
                pass
            stop.wait(0.02)

    thread = threading.Thread(target=monitor, daemon=True)
    thread.start()
    try:
        stdout, stderr = p.communicate(timeout=180)
        duration = (time.perf_counter() - start) * 1000
    finally:
        stop.set()
        thread.join()
    logs = stderr.decode().splitlines()
    high = max([int(s[4:]) * 1024 for s in logs if s.startswith('RSS ')], default=0)
    steady = state_bytes(state)
    stats = {
        'ms': round(duration, 3),
        'rss': high,
        'treeRss': max(peak, high),
        'stableBytes': steady,
        'peakBytes': max(steady, disk),
        'exit': p.returncode,
    }
    try:
        data = json.loads(stdout or '\n'.join(s for s in logs if not s.startswith('RSS ')))
    except ValueError:
        if p.returncode == 0:
            raise
        data = {'error': {'code': 'failure', 'message': stderr.decode()[:300]}}
    if p.returncode:
        stats['error'] = data.get('error')
    return stats, data


def sync(arm, root, state, full=False):
    exe = P1 if arm == 'C' else CLI
    args = [
        'sync',
        '--root',
        root,
        *(['--src', 'saleor', '--cache', state] if arm == 'C' else ['--state', state]),
    ]
    if full:
        args += ['--full']
    stats, res = measure(exe, args, state)
    assert not stats['exit'] and res['files'] == 1145 and not res.get('gaps'), (arm, stats, str(res)[:260])
    return {
        **stats,
        'g': res['g'],
        'parsed': res['parsed'],
        'symbols': res['symbols'],
        'snapshot': res['snapshot'],
        'view': res.get('view'),
    }


def verify_sites(db):
    files = {}
    matches = 0
    owners = set()
    compact = lambda s: re.sub(r'\s', '', s)
    for ref in sample['sites']:
        site = ref['site']
        name = site['file']
        if name not in files:
            t, a = db.execute('SELECT source,anchors FROM files WHERE file=?', (name,)).fetchone()
            files[name] = (t.splitlines(keepends=True), json.loads(a))
        lines, anchors = files[name]

        def take(line, col):
            return lines[line - 1].encode('utf-16-le')[: (col - 1) * 2].decode('utf-16-le')

        same = 0
        for role, l, c, e, k in anchors:
            if (role, l, c, e) != ('call', site['line'], site['column'], site['end']):
                continue
            expr = (''.join(lines[l - 1 : e - 1]) + take(e, k))[len(take(l, c)) :]
            same += int(compact(expr) == compact(ref['expression']))
        assert same == 1, (name, site)
        matches += 1
        path, parts = ref['enclosing'].split('#')
        assert path == name
        names = parts.split('.')
        rows = [
            json.loads(r[0])
            for r in db.execute('SELECT data FROM symbols WHERE file=? AND name=?', (path, names[-1]))
        ]
        assert (
            sum(
                r['owner'] == names[:-1] and r['span'][0] <= site['line'] <= site['end'] <= r['span'][2]
                for r in rows
            )
            == 1
        )
        owners.add(ref['enclosing'])
    assert matches == 223 and len(owners) == 168
    return {'calls': matches, 'owners': len(owners)}


def summary(rows):
    def p(key, rate):
        return sorted(r[key] for r in rows)[math.ceil(rate * len(rows)) - 1]

    return {
        'n': len(rows),
        **{
            k: {'median': p(k, 0.5), 'p95': p(k, 0.95), 'max': p(k, 1)}
            for k in ['ms', 'rss', 'treeRss', 'peakBytes', 'stableBytes']
        },
    }


def contexts(root, states, heads):
    args = {
        'B': (CORE, ['--root', root, '--src', 'saleor', '--snapshot', heads['B']['snapshot']]),
        'C': (P1, ['--cache', states['C'], '--snapshot', heads['C']['snapshot']]),
        'E': (CLI, ['--root', root, '--state', states['E'], '--view', heads['E']['view']]),
    }
    results = {}
    for size in (4, 20):
        stats = {k: [] for k in args}
        for i in range(0, len(sample['sites']), size):
            batch = sample['sites'][i : i + size]
            spans = [f"{s['file']}:{s['line']}-{s['end']}" for s in (r['site'] for r in batch)]
            labels = []
            for item, cite in zip(batch, spans):
                site = item['site']
                source = (root / site['file']).read_text().split('\n')
                text = '\n'.join(source[site['line'] - 1 : site['end']])
                compact = lambda s: re.sub(r'\s', '', s)
                assert compact(item['expression']) in compact(text)
                labels.append({'cite': cite, 'source': text})
            for arm in ('BCE', 'CEB', 'EBC')[(i // size) % 3]:
                exe, flags = args[arm]
                measure_row, reply = measure(exe, ['context', *spans, *flags], states[arm])
                assert not measure_row['exit'] and reply['items'] == labels, (
                    arm,
                    i,
                    measure_row,
                    str(reply)[:140],
                )
                stats[arm].append({**measure_row, 'ranges': len(spans)})
        results[str(size)] = stats
    return results


def read_only(state):
    return closing(sqlite3.connect((state / 'index.sqlite').resolve().as_uri() + '?mode=ro', uri=True))


def legacy(base, root):
    # 0.7.0 uses an in-tree state directory. Never reuse its outputs for the other arms.
    target = base / 'legacy'
    shutil.copytree(root, target)
    state = target / '.invaria'
    stats, payload = measure(MAIN, ['sync', '--root', target, '--src', 'saleor'], state)
    if not stats['exit']:
        with closing(sqlite3.connect((state / 'state.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
            rows = [r[0] for r in db.execute('SELECT file_path FROM files')]
        stats.update(
            files=len(rows),
            parsed=payload['builds'][0]['stats']['parsedFiles'],
            verdict=payload['verdict'],
            truth=payload['builds'][0]['truth'],
        )
    return stats


def validate(source_state, original):
    with read_only(source_state) as db:
        assert db.execute('SELECT count(*) FROM files').fetchone() == (1145,)
        assert (
            db.execute('SELECT source FROM files WHERE file=?', (source,)).fetchone()[0].encode() == original
        )


def bench(out):
    spec = SPEC['performance']
    row = ROOTS[43]
    assert row['rev'] == sample['saleor']
    origin = Path(os.environ['SALEOR'])
    chosen = subset(origin, row['rev'])
    with TemporaryDirectory() as tmp:
        base = Path(tmp)
        root = base / 'work'
        materialize(origin, row['rev'], root, selection=chosen)
        path = root / source
        original = path.read_bytes()
        before = b'payloads.using(settings.DATABASE_CONNECTION_REPLICA_NAME)'
        assert original.count(before) == 1
        changed = original.replace(before, b'payloads.using(settings.TEST_REPLICA)')
        states = {arm: base / arm for arm in 'BCE'}
        b, files = measure(CORE, ['files', '--src', 'saleor', '--root', root], states['B'])
        assert not b['exit'] and files['total'] == 1145
        heads = {'B': files}
        totals = {'A-sync-src': legacy(base, root), 'B-files-src': b}
        dump(out / 'non-equivalent.json', totals)
        print(totals, flush=True)
        hits = {}
        panels = {k: {arm: [] for arm in 'CE'} for k in ('cold', 'noop', 'edit', 'full')}

        def pair(k, i, dirs, contents):
            for arm in ('CE', 'EC')[i % 2]:
                row = sync(arm, root, dirs[arm], k == 'full')
                assert row['parsed'] == dict(cold=1145, noop=0, edit=1, full=1145)[k], (arm, k, i, row)
                validate(dirs[arm], contents)
                if k == 'cold' and not i:
                    with read_only(dirs[arm]) as db:
                        hits[arm] = verify_sites(db)
                    dump(out / 'anchors.json', hits)
                panels[k][arm].append(row)
                heads[arm] = row
            if i % 5 == 0 or k in ('cold', 'full'):
                print(k, i, heads['C']['ms'], heads['E']['ms'], flush=True)
                dump(out / (k + '.json'), panels[k])

        n = spec['pairs']
        for i in range(n - 1):
            with TemporaryDirectory(dir=base) as cold:
                pair('cold', i, {arm: Path(cold) / arm for arm in 'CE'}, original)
        pair('cold', n - 1, states, original)
        assert heads['B']['snapshot'] == heads['C']['snapshot']
        original_snapshots = {a: heads[a]['snapshot'] for a in 'CE'}
        for i in range(spec['warmSamples']):
            pair('noop', i, states, original)
        dump(out / 'noop.json', panels['noop'])
        for i in range(spec['warmSamples']):
            data = original if i % 2 else changed
            path.write_bytes(data)
            pair('edit', i, states, data)
            for a in 'CE':
                assert (heads[a]['snapshot'] == original_snapshots[a]) == (data == original)
        dump(out / 'edit.json', panels['edit'])
        assert path.read_bytes() == original
        reads = contexts(root, states, heads)
        dump(out / 'contexts.json', reads)
        # Rebuild the same alternating edits against an existing database.
        for i in range(n):
            data = original if i % 2 else changed
            path.write_bytes(data)
            pair('full', i, states, data)
            for a in 'CE':
                assert heads[a]['snapshot'] == panels['edit'][a][i]['snapshot']
        results = {key: {a: summary(v) for a, v in rows.items()} for key, rows in {**panels, **reads}.items()}
        dump(out / 'summary.json', results)
        print({k: [v[a]['ms']['p95'] for a in v] for k, v in results.items()})


if __name__ == '__main__':
    bench(Path(sys.argv[1]))
