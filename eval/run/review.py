"""Prepare masked answers and original lowdb sources for two independent judges."""

import json
import random
from common import ROOTS, DATA, SPEC, dump, git, locate, sha
from participants import home


def packet():
    spec = SPEC['agent']
    q = next(x for x in json.loads((DATA / 'public-rubric.json').read_bytes()) if x['id'] == spec['task'])
    row = next(r for r in ROOTS if r['repo'] == SPEC['lowdb']['repo'])
    origin = locate(row)

    def blob(path):
        return git(origin, 'show', row['rev'] + ':' + path)

    for ref in q['referenceHints']:
        assert ref['commit'] == row['rev'] and sha(blob(ref['file'])) == ref['fileSha256']
    names = [f'p{i + 1:02}' for i in range(len(spec['order']))]
    random.Random(2514).shuffle(names)
    index = {chr(65 + i): name for i, name in enumerate(names)}
    answers = {k: json.loads((home / n / 'answer.json').read_bytes())['answer'] for k, n in index.items()}
    files = {
        'src/core/Low.ts': (1, 70),
        'src/core/Low.test.ts': (1, 90),
        'src/presets/node.ts': (1, 45),
        'src/adapters/Memory.ts': (1, 28),
        'src/adapters/node/JSONFile.ts': (1, 30),
        'src/adapters/node/DataFile.ts': (1, 45),
        'src/adapters/node/TextFile.ts': (1, 45),
        'package.json': (55, 66),
        'package-lock.json': (4672, 4695),
    }
    notes = [
        'Question: Does async Low.update always trigger an adapter write and durable disk I/O?',
        'Minimum checks: ' + ' | '.join(q['minimumChecks']),
        'Source ' + row['rev'],
    ]
    for path, (start, end) in files.items():
        lines = blob(path).decode().splitlines()
        notes += ['\n' + path, *[f'{n} {lines[n - 1]}' for n in range(start, min(end, len(lines)) + 1)]]
    for k, answer in answers.items():
        notes += ['\n=== ' + k + ' ===', answer]
    (home / 'masked.txt').write_text('\n'.join(notes) + '\n')
    dump(home / 'mask.json', index)
    supplement = ['Source ' + row['rev']]
    for path, start, end in [
        ('src/adapters/node/TextFile.ts', 46, 80),
        ('README.md', 50, 74),
        ('src/examples/server.ts', 1, 50),
    ]:
        lines = blob(path).decode().splitlines()
        supplement += ['\n' + path, *[f'{n} {lines[n - 1]}' for n in range(start, min(end, len(lines)) + 1)]]
    (home / 'supplement.txt').write_text('\n'.join(supplement) + '\n')


if __name__ == '__main__':
    packet()
