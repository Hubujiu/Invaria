"""Independent answer checks. No grader sees the raw CLI, brand, seat or other votes."""

import random
import sys
from pathlib import Path

from readers import FIELDS, PROJECTS, save, read

JUDGES = ['birchwood', 'rosewood']


def prepare(base, labels):
    rows = []
    for seat, project in zip(FIELDS, PROJECTS, strict=True):
        answers = read(base / seat / 'response.json')['answers']
        for answer, probe in zip(answers, read(labels / (project + '.json'))['probes'], strict=True):
            rows.append(dict(ask=probe['ask'], gold=probe['answer'], answer=answer))
    for i, name in enumerate(JUDGES):
        folder = base / name
        folder.mkdir()
        selected = list(range(len(rows)))
        random.Random(807 + i).shuffle(selected)
        save(folder / 'questions.json', [dict(id=k + 1, **rows[n]) for k, n in enumerate(selected)])
        save(base / (name + '.json'), selected)


def gather(base, output):
    merged = [[] for _ in range(8)]
    for name in JUDGES:
        folder = base / name
        votes = read(folder / 'votes.json')
        assert sorted(v['id'] for v in votes) == list(range(1, 9))
        for row in votes:
            idx = read(base / (name + '.json'))[row['id'] - 1]
            assert row['grade'] in ['correct', 'missing', 'incorrect'] and row['reason']
            merged[idx].append(dict(grade=row['grade'], reason=row['reason']))
    table = []
    for i, votes in enumerate(merged):
        grades = [v['grade'] for v in votes]
        table.append(
            dict(
                project=PROJECTS[i // 2],
                probe=i % 2 + 1,
                votes=votes,
                agree=len(set(grades)) == 1,
                passed=grades.count('correct') == 2,
            )
        )
    print(sum(v['passed'] for v in table), len(table), sum(v['agree'] for v in table))
    save(output, table)


if __name__ == '__main__':
    {'prepare': prepare, 'gather': gather}[sys.argv[1]](*map(Path, sys.argv[2:]))
