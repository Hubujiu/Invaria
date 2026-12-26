"""Keep the old endpoint-free failures separate from fresh holdouts."""

import os
from pathlib import Path

from panel import PUBLIC, dump, read
from common import sha

old = Path(os.environ['OLDREP'])
groups = dict(discovery='91622e1', east='91622e1', west='0a2eea7', north='91622e1', south='3aa87dd')
rows = {}
for seat, version in groups.items():
    folder = old / seat
    result = read(folder / 'result.json')
    text = read(folder / 'judgment.json')
    truth, count = result['states'][seat + '-final']
    localization = result.get('contentMatches', False) and result.get('ruleStatesMatch', False)
    assert not result['pass']
    rows[seat] = dict(
        version=version,
        judgment=text,
        totals=result['totals'],
        truth=truth,
        count=count,
        historicalPass=result['pass'],
        withinBudget=result.get('withinBudget'),
        structureIgnoringClock=localization,
        hashes={file: sha((folder / file).read_bytes()) for file in ['judgment.json', 'result.json']},
    )


def total(key):
    return sum(r['judgment'][key] for r in rows.values())


diag = dict(
    n=len(rows),
    originalPass=sum(r['historicalPass'] for r in rows.values()),
    blind=total('blind'),
    facts=total('facts'),
    reader=total('reader'),
    structure=sum(r['structureIgnoringClock'] for r in rows.values()),
    structureAndText=sum(
        r['structureIgnoringClock'] and r['judgment']['facts'] and r['judgment']['reader']
        for r in rows.values()
    ),
)
dump(PUBLIC / 'regression/previous.json', dict(summary=diag, attempts=rows))
print(diag)
