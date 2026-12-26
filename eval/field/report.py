"""Small retained evidence behind the human report. Detailed wires stay in the public archive."""

import json

from panel import ARMS, HERE, PUBLIC, read, dump, paths
from evaluate import ballots
from recheck import verify_edits
from common import sha

scores = read(PUBLIC / 'result.json')
judgments = ballots()
revisions = read(PUBLIC / 'changes.json')
table = []
for arm, (project, version) in ARMS.items():
    verify_edits(arm)
    f = paths(arm)[1]
    r = scores['rows'][arm]
    points = r['points']
    terms = [
        project,
        version,
        str(int(r['structure']['valid'])),
        *(str(points[k]) for k in ('blind', 'records', 'reader', 'transfer', 'probes')),
        str(r['usable']),
        '是' if r['complete'] else '否',
    ]
    print('| ' + ' | '.join(terms) + ' |')
    cost = r['cost']
    trial = read(f / 'sync.json')
    table.append(
        [
            project,
            version,
            cost['calls'],
            cost['errors'],
            cost['blocked'],
            cost['visibleTokens'],
            r['reader']['calls'],
            r['reader']['argumentTokens'] + r['reader']['outputTokens'],
            round(cost['elapsedMs'] / 1000, 1),
            round(cost['ms'] / 1000, 2),
        ]
    )
    reader = f / 'seats/reader'
    ids = read(reader / 'read.json')['answer']['ids'].split()
    replies = [json.loads(s) for s in (reader / 'calls.jsonl').read_text().splitlines()]
    r['readerEvidence'] = dict(
        commands=[row['args'][0] for row in replies],
        cited=len(ids),
        visible=sum(any(not reply['exit'] and key in reply['stdout'] for reply in replies) for key in ids),
    )
    r['judges'] = judgments[arm]
    r['source'] = trial
    edits = read(f / 'edit.json')
    if edits['status'] == 'verified':
        r['edit'] = dict(
            moved=edits['runs'][0][0]['changedPositions'],
            live=[len(row['live']) for row in edits['runs'][0]],
            needed=len(edits['watch']),
        )
print()
for row in table:
    print('| ' + ' | '.join(str(v) for v in row) + ' |')
print()
for project, losses in revisions.items():
    print(project, losses['matches'][0])
scores['revisions'] = revisions
scores['historical'] = read(PUBLIC / 'regression/previous.json')
scores['subject'] = {
    'stable': 'bfd246114732863befb60345b8e866264f574d2e',
    'candidate': '746e9d24808e44aa62a09847f4193e4c4bce38c8',
}
scores['references'] = {k: read(PUBLIC / 'final-labels' / (k + '.json')) for k in revisions}
scores['sealedResults'] = sha((PUBLIC / 'SHA256SUMS').read_bytes())
dump(HERE / 'results.json', scores)
