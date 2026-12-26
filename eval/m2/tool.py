"""One evaluation seat. Keep the invocation log separate from operator paths and keys."""
import fcntl
import json
from pathlib import Path
import subprocess
import sys
import time

seat = Path(__file__).resolve().parent
lock = (seat / 'lock').open('a')
fcntl.flock(lock, fcntl.LOCK_EX)
setup = json.loads((seat / 'seat.json').read_bytes())
stage = setup['stage']
role = setup['role']
state = Path(setup['session'])
session = json.loads(state.read_bytes())
log = seat / 'traffic.jsonl'
count = len(log.read_text().splitlines()) if log.exists() else 0
sealed = seat / (stage + '.json')
raw = sys.argv[1:]


def require(ok, msg):
    if not ok:
        if setup.get('discovery') and not sealed.exists():
            with (seat/'blocked.jsonl').open('a') as f:
                f.write(json.dumps(dict(stage=stage, reason=msg, at=time.time()))+'\n')
        raise SystemExit(msg)


require(not sealed.exists(), 'This assignment has been sealed')
if raw == ['--assignment']:
    print(json.dumps(setup['assignment'], ensure_ascii=False, indent=2))
    raise SystemExit()
if raw == ['--finish']:
    answer = json.load(sys.stdin)
    require(isinstance(answer, dict) and set(answer) == {r['id'] for r in setup['assignment']['questions']}
            and all(isinstance(v, str) and v.strip() and len(v) <= 5000 for v in answer.values()),
            'Provide a JSON object mapping exactly the assigned question IDs to short public answers')
    end = time.time()
    require(count > setup['since'], 'No CLI observations')
    with sealed.open('x') as f:
        json.dump(dict(stage=stage, assignment=setup['assignment'], start=setup['start'],
                       end=end, seconds=round(end - setup['start'], 3),
                       firstCall=setup['since']+1, lastCall=count, answer=answer), f,
                  ensure_ascii=False, indent=2)
        f.write('\n')
    print('Recorded', seat.name, stage, count, 'CLI calls overall')
    raise SystemExit()

require(count < setup['max'], 'Call budget exhausted')
require(raw and not any(s.split('=')[0] in {
    '--state', '--ref', '--key', '--request', '--expect-view', '--view', '--root', '--policy',
    '--src', '--include', '--exclude', '--input', '--snapshot', '--describe', '--version', '--help',
    '-h', '-v', '--', '--pretty',
} for s in raw), 'This seat fixes identity, version, scope and input mode')
cmd = ' '.join(raw[:2]) if raw[0] in ('task', 'claim') else raw[0]
read = {'guide', 'status'}
if role != 'reader':
    read |= {'task show', 'inspect', 'find', 'anchors', 'files', 'directories', 'read', 'search', 'context'}
if stage != 'blind':
    read |= {'claim show', 'claim list', 'coverage', 'queue', 'effects', 'graph', 'export', 'task history'}
discovery = setup.get('discovery', False)
if discovery:
    read -= {'queue', 'coverage', 'status', 'task history'}
    if role != 'reader':
        read -= {'graph', 'effects', 'export'}
    else:
        read.discard('claim show')
        if cmd == 'claim list':
            require('--active' in raw, 'This reader sees active facts only')
mutate = set()
if role == 'author':
    mutate = {'task abstain', 'claim propose'}
    if discovery:
        mutate.add('task open')
elif role == 'reviewer' and stage != 'blind':
    mutate = {'claim approve', 'claim reject', 'claim return'}
repair = setup.get('repair', False)
if repair:
    if stage == 'withdraw':
        mutate = {'claim revoke'}
    if role == 'author':
        mutate = {'claim propose'}
require(cmd in read | mutate, 'Outside this role or phase')
if role == 'author' and cmd in mutate and cmd != 'task open':
    require(len(raw) > 2 and (raw[2].startswith('agent_') if discovery
                              else raw[2] in {q['id'] for q in setup['assignment']['questions']}),
            'Only the assigned question keys may be changed')
if repair and role == 'author' and cmd in mutate:
    require(raw[2] in setup['allowedTasks'], 'Only the assigned corrections')
if role == 'reviewer' and cmd in mutate:
    require(len(raw) > 2 and raw[2] in setup['allowedClaims'], 'Only assigned proposals may be reviewed')

args = list(raw)
if cmd != 'guide':
    args += ['--root', session['root'], '--ref', session['rev'], '--state', session['db']]
    if cmd in mutate:
        request = ('repair-' if repair else '') + seat.name+'-'+str(count+1)
        args += ['--expect-view', session['view'], '--request', request, '--key', setup['key']]
    else:
        args += ['--view', session['view']]
start = time.time()
p = subprocess.run(['node', session['cli'], *args], capture_output=True, input=b'', timeout=120)
end = time.time()
entry = dict(n=count+1, stage=stage, args=raw, view=session['view'], start=start, end=end,
             exit=p.returncode, stdout=p.stdout.decode(), stderr=p.stderr.decode())
with log.open('a') as f:
    f.write(json.dumps(entry, ensure_ascii=False) + '\n')
if not p.returncode and cmd in mutate:
    session['view'] = json.loads(p.stdout)['view']
    temp = state.with_suffix('.next')
    temp.write_text(json.dumps(session))
    temp.replace(state)
sys.stdout.buffer.write(p.stdout)
sys.stderr.buffer.write(p.stderr)
sys.exit(p.returncode)
