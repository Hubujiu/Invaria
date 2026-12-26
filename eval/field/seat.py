"""One local blind seat. Pass through CLI arguments; keep credentials out of the transcripts."""

import fcntl
import json
from pathlib import Path
import subprocess
import sys
import time

folder = Path(__file__).resolve().parent
lock = (folder / 'lock').open('a')
fcntl.flock(lock, fcntl.LOCK_EX)


def load(path):
    return json.loads(path.read_bytes())


seat = load(folder / 'seat.json')
state = Path(seat['session'])
session = load(state)
role, stage = seat['role'], seat['stage']
closed = folder / (stage + '.json')
log = folder / 'calls.jsonl'
number = len(log.read_bytes().splitlines()) + 1 if log.exists() else 1
args = sys.argv[1:]


def append(file, **fields):
    with (folder / file).open('a') as out:
        print(json.dumps(dict(stage=stage, **fields), ensure_ascii=False), file=out)


def require(allowed, reason):
    if not allowed:
        append('blocked.jsonl', at=time.time(), args=args, reason=reason)
        raise SystemExit(reason)


if closed.exists():
    raise SystemExit('Sealed. Await your next phase.')
if args == ['--assignment']:
    print(json.dumps(seat['task'], ensure_ascii=False, indent=2))
    raise SystemExit()
if args == ['--finish']:
    answer = json.load(sys.stdin)
    require(
        number > seat['first']
        and isinstance(answer, dict)
        and set(answer) == set(seat['task']['fields'])
        and all(isinstance(x, str) and x.strip() for x in answer.values()),
        'Answer each assigned field with text after using CLI.',
    )
    with closed.open('x') as f:
        json.dump(
            dict(
                assignment=seat['task'],
                answer=answer,
                started=seat['start'],
                ended=time.time(),
                first=seat['first'],
                last=number - 1,
                view=session['view'],
            ),
            f,
            ensure_ascii=False,
            indent=2,
        )
    print('Sealed', stage, number - 1, 'calls cumulative')
    raise SystemExit()

require(
    args
    and not any(
        x.split('=', 1)[0]
        in {
            '--state',
            '--root',
            '--view',
            '--input',
            '--ref',
            '--src',
            '--policy',
            '--key',
            '--request',
            '--expect-view',
            '--include',
            '--exclude',
            '--snapshot',
            '--version',
            '--',
            '-v',
            '-h',
            '--describe',
            '--help',
        }
        for x in args
    ),
    'Only the managed CLI arguments are allowed',
)
cmd = ' '.join(args[:2]) if args[0] in ('claim', 'task') else args[0]
read = {'guide'}
if role != 'reader':
    read |= {'search', 'files', 'find', 'inspect', 'context', 'read', 'anchors', 'directories'}
if role == 'reader':
    read |= {'claim list', 'effects', 'knowledge'}
    require(cmd != 'claim list' or '--active' in args, 'Published items only')
elif stage != 'blind':
    read |= {'task show', 'claim show', 'claim list', 'review'}
write = (
    {'task open', 'claim propose', 'task abstain'}
    if role == 'author'
    else {'claim approve', 'claim reject', 'claim return'}
    if role == 'reviewer' and stage != 'blind'
    else set()
)
require(cmd in read | write, 'Outside the assigned phase')
if role == 'author' and cmd in write:
    if cmd == 'task open':
        require(
            '--predicate' in args and args.index('--predicate') + 1 < len(args),
            'Pass --predicate with a separate value',
        )
        pred = args[args.index('--predicate') + 1]
    else:
        require(len(args) > 2 and args[2] in session['tasks'], 'Use the signed question key')
        pred = session['tasks'][args[2]]
    require(
        (pred == 'summary') == (stage in ('summary', 'redo-summary')), 'Submit atoms and summary separately'
    )
if role == 'reviewer' and cmd in write:
    require(len(args) > 2 and args[2] in seat['assigned'], 'Review only assigned proposals')
    require(
        cmd != 'claim return' or stage in ('review', 'confirm'),
        'Supplement already requested; approve or reject',
    )
argv = list(args)
if cmd != 'guide':
    argv += ['--root', session['root'], '--ref', session['rev'], '--state', session['db']]
    if cmd in write:
        argv += ['--key', seat['key'], '--expect-view', session['view'], '--request', f'{role}-{number}']
    else:
        argv += ['--view', session['view']]
start = time.time()
p = subprocess.run(['node', session['cli'], *argv], capture_output=True, input=b'')
append(
    'calls.jsonl',
    n=number,
    at=start,
    end=time.time(),
    view=session['view'],
    args=args,
    exit=p.returncode,
    stdout=p.stdout.decode(),
    stderr=p.stderr.decode(),
)
if cmd in write and not p.returncode:
    result = json.loads(p.stdout)
    session['view'] = result['view']
    if cmd == 'task open':
        session['tasks'][result['receipt']['key']] = pred
    tmp = state.with_suffix('.next')
    tmp.write_text(json.dumps(session))
    tmp.replace(state)
sys.stdout.buffer.write(p.stdout)
sys.stderr.buffer.write(p.stderr)
sys.exit(p.returncode)
