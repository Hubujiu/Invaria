"""Post-hoc paired replay of public, read-only queries from the C/E transcripts.

This isolates CLI payloads on the same request. It does not simulate an Agent,
and it cannot price an LLM run. Use only a fixed read-command allowlist and fixed executable paths.
"""

from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import subprocess as sp
import sys
from tempfile import TemporaryDirectory
from common import CLI, Client, ROOTS, SPEC, call, dump, encoded, locate, materialize, sha


def content(cmd, res):
    if cmd == 'read':
        return [res['cite'], res['source']]
    if cmd == 'context':
        return [(i['cite'], i['source']) for i in res['items']]
    if cmd == 'search':
        locations = [(i['file'], i['line'], i['column'], i.get('source')) for i in res['items']]
        return [res['total'], res.get('nextOffset'), locations]
    assert cmd == 'find'
    locations = [(i['file'], i['span'], i['owner'], i['kind'], i.get('source')) for i in res['items']]
    return [res.get('nextOffset'), locations]


def sample(folder, public):
    ref = next(r for r in ROOTS if r['repo'] == SPEC['lowdb']['repo'])
    root = folder / 'data'
    materialize(locate(ref), ref['rev'], root)
    cache = folder / 'syntax'
    idx = Path(os.environ['WT']) / 'src/index/cli.mjs'
    core = Path(os.environ['CORE']) / 'src/cli.mjs'
    rc, data, _ = call(idx, ['sync', '--root', root, '--cache', cache])
    assert not rc
    e = Client(root, folder / 'state')
    view = e.run('sync')['view']
    out = []
    texts = []
    for i, arm in enumerate(SPEC['agent']['order'], 1):
        if arm not in 'CE':
            continue
        seat = f'p{i:02}'
        for line in (public / seat / 'traffic.jsonl').read_bytes().splitlines():
            r = json.loads(line)
            cmd, *args = r['args']
            case = dict(seat=seat, n=r['n'], command=cmd)
            out.append(case)
            if cmd not in {'find', 'read', 'search', 'context'}:
                case.update(status='different interface')
                continue
            assert not r['input'] and all(
                not arg.startswith('-') or arg in ('--details', '--source', '--lines', '--locations')
                for arg in args
            )
            captured = {}
            for version in 'CE':
                exe = CLI
                settings = ['--root', root, '--state', e.state, '--view', view]
                if version == 'C':
                    if cmd in ['find', 'context']:
                        exe = idx
                        settings = ['--cache', cache, '--snapshot', data['snapshot']]
                    else:
                        exe = core
                        settings = ['--root', root]
                p = sp.run(['node', exe, cmd, *args, *settings], capture_output=True, text=True, timeout=30)
                if version == arm:
                    assert (
                        r['exit'] == p.returncode and r['stdout'] == p.stdout and r['stderr'] == p.stderr
                    ), (seat, r['n'])
                entry = {'exit': p.returncode, 'outputHash': sha(encoded([p.stdout, p.stderr]))}
                texts.extend([p.stdout, p.stderr])
                if not p.returncode:
                    entry['contentHash'] = sha(encoded(content(cmd, json.loads(p.stdout))))
                captured[version] = entry
            case.update(captured)
            case['status'] = (
                'failed'
                if any(v['exit'] for v in captured.values())
                else (
                    'same'
                    if captured['C']['contentHash'] == captured['E']['contentHash']
                    else 'different scope or locations'
                )
            )
    script = """
const {createRequire}=require('node:module')
const {encode}=createRequire(process.argv[1])('gpt-tokenizer/encoding/o200k_base')
console.log(JSON.stringify(JSON.parse(require('node:fs').readFileSync(0)).map(s=>encode(s).length)))
"""
    tokens = iter(
        json.loads(
            sp.check_output(
                ['node', '-e', script, Path(os.environ['MAIN']) / 'package.json'], input=encoded(texts)
            )
        )
    )
    table = defaultdict(Counter)
    for row in out:
        if 'C' not in row:
            continue
        for label in 'CE':
            row[label]['tokens'] = next(tokens) + next(tokens)
        if row['status'] == 'same':
            table[row['command']].update(calls=1, C=row['C']['tokens'], E=row['E']['tokens'])
    assert next(tokens, None) is None
    qa = json.loads((public / 'summary.json').read_bytes())['qa']
    assert len(out) == qa['C']['total']['calls'] + qa['E']['total']['calls']
    return dict(source=ref['rev'], matched=table, states=Counter(r['status'] for r in out), queries=out)


if __name__ == '__main__':
    raw = Path(sys.argv[1])
    with TemporaryDirectory() as tmp:
        result = sample(Path(tmp), raw / 'agents')
        print(result['states'], result['matched'])
        dump(raw / 'common-queries.json', result)
