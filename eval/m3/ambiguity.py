"""Follow-up P01 diagnostic. Two fresh readers see signatures, never gold ranks or positions.

This selects the 16 within-file ties from the unfiltered whole-repository run.
Four omissions test whether readers abstain. No score is merged into Top-1.
"""

import json
from pathlib import Path
import random
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'run'))
from common import Client, ROOTS, dump, git, locate

seats = ['cedar', 'teal']


def read(file):
    return json.loads(file.read_bytes())


def prepare(result, base):
    tasks = []
    for project in read(result)['projects']:
        tied = [r['site'] for r in project['results'] if r['address']['status'] == 'ambiguous']
        if not tied:
            continue
        info = next(r for r in ROOTS if r['repo'] == project['repo'] and r['rev'] == project['rev'])
        root = locate(info)
        with TemporaryDirectory() as tmp:
            c = Client(root, Path(tmp) / 'db', info['rev'])
            view = c.run('sync')['view']
            for site in tied:
                owner, name = site['owner'], site['name']
                args = ['resolve', name, '--owner', owner, '--signatures', '--view', view]
                choices = c.run(*args, '--limit', 50)
                assert choices['status'] == 'ambiguous' and choices['total'] == len(choices['items'])
                items, truth = [], []
                for v in choices['items']:
                    assert not v['truncated']
                    items.append({k: v[k] for k in ('signature', 'hasBody', 'locator')})
                    if v['file'] == site['file'] and v['span'][0] == site['line']:
                        truth.append(v['locator'])
                assert len(truth) == 1
                if site['file'].endswith('.py'):
                    raw = git(root, 'show', info['rev'] + ':' + site['file']).decode().splitlines()
                    getter = site['role'] == 'getter'
                    assert raw[site['line'] - 2].strip() == (
                        '@property' if getter else '@' + name + '.setter'
                    )
                    intent = '查找读取属性值的实现' if getter else '查找给属性赋值的实现'
                else:
                    intent = '查找实际执行注册操作的实现体'
                tasks.append(dict(query=owner + '.' + name, intent=intent, items=items, truth=truth[0]))
    assert len(tasks) == 16
    for idx in [0, 1, 4, 11]:
        item = tasks[idx]
        keep = [s for s in item['items'] if s['locator'] != item['truth']]
        assert len(keep) == len(item['items']) - 1
        tasks.append(dict(item, items=keep, truth=None))
    dump(base / 'targets.json', tasks)
    for n, seat in enumerate(seats):
        rng = random.Random(4006 + n)
        order = list(range(len(tasks)))
        rng.shuffle(order)
        packet = []
        for i, k in enumerate(order, 1):
            t = tasks[k]
            candidates = list(t['items'])
            rng.shuffle(candidates)
            packet.append(dict(id=i, query=t['query'], intent=t['intent'], candidates=candidates))
        dump(base / (seat + '.json'), order)
        dump(base / seat / 'questions.json', packet)


def score(base, output):
    targets = read(base / 'targets.json')
    result = [{'index': i, 'control': not t['truth'], 'votes': []} for i, t in enumerate(targets)]
    assert len(targets) == 20 and sum(t['control'] for t in result) == 4
    for seat in seats:
        order = read(base / (seat + '.json'))
        candidates = read(base / seat / 'questions.json')
        responses = read(base / seat / 'responses.json')
        assert sorted(order) == list(range(20))
        assert sorted(v['id'] for v in responses) == list(range(1, 21))
        for v in responses:
            idx = v['id'] - 1
            task = candidates[idx]
            chosen = v['choice']
            assert v['reason'] and task['id'] == idx + 1
            assert isinstance(chosen, int) and 0 <= chosen <= len(task['candidates'])
            locator = task['candidates'][chosen - 1]['locator'] if chosen else None
            k = order[idx]
            assert sorted(t['locator'] for t in task['candidates']) == sorted(
                t['locator'] for t in targets[k]['items']
            )
            result[k]['votes'].append(
                dict(seat=seat, locator=locator, correct=locator == targets[k]['truth'])
            )
    dump(output, result)
    print([sum(t['votes'][i]['correct'] for t in result) for i in (0, 1)])


if __name__ == '__main__':
    {'prepare': prepare, 'score': score}[sys.argv[1]](*map(Path, sys.argv[2:]))
