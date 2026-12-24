"""Pin the source, caller role and cache for one evaluation seat. Log only observable CLI traffic."""

import datetime as dt
import json
from pathlib import Path
import subprocess
import sys
import time

here = Path(__file__).resolve().parent
settings = here / 'settings.json'
f = json.loads(settings.read_bytes())
log = here / 'traffic.jsonl'
n = len(log.read_text().splitlines()) if log.exists() else 0
# The optional answer mailbox never runs the CLI and is kept outside its call budget.
if sys.argv[1:] == ['--finish']:
    stage = ('decision' if f.get('reviewOpen') else 'blind') if f['role'] == 'reviewer' else 'answer'
    assigned = json.loads((here / (stage + '.start')).read_bytes())
    answer = sys.stdin.read(16385).strip()
    if not answer or len(answer) > 16384 or not log.exists():
        raise SystemExit('Expected a short final answer after using the CLI')
    end = dt.datetime.now(dt.timezone.utc)
    with (here / (stage + '.json')).open('x') as dest:
        json.dump(
            dict(
                name=here.name,
                tag=stage,
                answer=answer,
                start=assigned['start'],
                end=end.strftime('%H:%M:%S'),
                endedAt=end.timestamp(),
                assignedAt=assigned['epoch'],
                seconds=round(end.timestamp() - assigned['epoch'], 3),
            ),
            dest,
            ensure_ascii=False,
            indent=2,
        )
        dest.write('\n')
    print('Recorded', here.name, stage)
    raise SystemExit()
if n >= f['max']:
    raise SystemExit('Call budget exhausted')
raw = sys.argv[1:]
if not raw:
    raise SystemExit('Expected CLI arguments')
cmd = raw[0]
role = f['role']
arm = f['arm']
permitted = {'read', 'search', 'files', 'find', 'context', 'slice', 'inspect', 'anchors', 'directories'}
if role != 'qa':
    permitted.update(['queue', 'task', 'status', 'coverage', 'graph', 'export'])
    if role == 'author' or f.get('reviewOpen'):
        permitted.add('claim')
if role == 'reader':
    permitted = {'status', 'claim', 'graph', 'export', 'coverage'}
if cmd not in permitted:
    raise SystemExit('Command outside the assigned evaluation scope')
for arg in raw:
    if arg.split('=')[0] in (
        '--state',
        '--cache',
        '--root',
        '--view',
        '--policy',
        '--g',
        '--snapshot',
        '--expect-view',
        '--key',
        '--request',
        '--src',
        '--ref',
        '--include',
        '--exclude',
    ):
        raise SystemExit('The evaluation seat supplies identity, version and permissions')
execfile = f['cli']
argv = [*raw, '--root', f['target']]
if cmd == 'claim':
    action = raw[1]
    ok = role == 'author' and action == 'submit' or role == 'reviewer' and action in ('approve', 'reject')
    if action not in ('show', 'list') and not ok:
        raise SystemExit('Not assigned this decision')
    if ok:
        argv += [
            '--key',
            f['key'],
            '--expect-view',
            f['view'],
            '--request',
            f.get('prefix', '') + role + '-' + str(n),
        ]
if arm == 'E':
    argv += ['--state', f['state']]
    if f.get('ref'):
        argv += ['--ref', f['ref']]
    if '--key' not in argv:
        argv += ['--view', f['view']]
if arm == 'C' and cmd in ('find', 'slice', 'anchors', 'context'):
    execfile = f['index']
    argv = [*raw, '--cache', f['cache'], '--snapshot', f['snapshot']]
if arm == 'A':
    argv += ['--generation-id', str(f['generation'])]
body = sys.stdin.buffer.read() if '--input' in raw and '-' in raw else b''
start = time.time()
p = subprocess.run(['node', execfile, *argv], input=body, capture_output=True, timeout=90)
end = time.time()
record = {
    'n': n + 1,
    'args': raw,
    'start': start,
    'end': end,
    'exit': p.returncode,
    'stdout': p.stdout.decode(),
    'stderr': p.stderr.decode(),
    'input': body.decode(),
}
with log.open('a') as dest:
    dest.write(json.dumps(record, ensure_ascii=False) + '\n')
if not p.returncode and '--key' in argv:
    f['view'] = json.loads(p.stdout)['view']
    settings.write_text(json.dumps(f))
sys.stdout.buffer.write(p.stdout)
sys.stderr.buffer.write(p.stderr)
sys.exit(p.returncode)
