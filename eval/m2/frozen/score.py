"""Independent scoring of all assigned M2 observations. Never imports product code."""
from collections import Counter
import json
from pathlib import Path
import sys

if not __debug__:
    raise RuntimeError('Evaluation needs assertions')
HERE = Path(__file__).resolve().parent


def read(name):
    return json.loads((HERE / (name + '.json')).read_bytes())


GATES = read('gates')
PILOT = GATES['pilot']
PANEL = read('questions')
A, B = read('labels-a'), read('labels-b')
QUESTIONS = {
    arm + '.' + q['id']: q for arm, data in PANEL['tasks'].items() for q in data['questions']
}
assert set(QUESTIONS) == set(A) == set(B) and list(PANEL['tasks']) == GATES['assignments']
assert len(A) == PILOT['obligations'] and sum(r['supported'] for r in A.values()) == PILOT['positive']
LINES = {k: sorted(set(A[k]['lines']) & set(B[k]['lines'])) for k in A}
assert all(A[k]['supported'] == B[k]['supported'] == bool(LINES[k]) for k in A)


def metrics(rows):
    tp = sum(r['correctActive'] for r in rows)
    fp = sum(r['active'] for r in rows) - tp
    fn = sum(r['expected'] for r in rows) - tp
    return dict(tp=tp, fp=fp, fn=fn, precision=tp/(tp+fp) if tp+fp else None,
                recall=tp/(tp+fn) if tp+fn else None, f1=2*tp/(2*tp+fp+fn) if tp+fp+fn else None)


def score(records):
    assert Counter(r['id'] for r in records) == Counter(QUESTIONS.keys())
    rows = []
    for r in records:
        k = r['id']
        for key in ('evidence', 'active', 'abstain', 'answer', 'reused', 'reader', 'timely'):
            assert type(r[key]) is bool
        if r['active']:
            assert r['evidence'] and r['author'] and r['reviewer'] and r['author'] != r['reviewer']
            assert not r['abstain']
        valid = r['active'] and r['line'] in LINES[k] and r['answer']
        did = valid or (not LINES[k] and r['abstain'] and r['answer'])
        reuse = r['reused'] and valid and r['reader']
        rows.append(dict(id=k, predicate=QUESTIONS[k]['predicate'], active=r['active'],
                         expected=bool(LINES[k]), correctActive=valid, solved=bool(did and r['timely']),
                         correctReuse=reuse, wrongReuse=r['reused'] and not reuse))
    by_kind = {p: metrics([r for r in rows if r['predicate'] == p])
               for p in sorted({r['predicate'] for r in rows})}
    f1 = [m['f1'] for m in by_kind.values() if m['f1'] is not None]
    n = len(rows)
    result = dict(micro=metrics(rows), macroF1=sum(f1)/len(f1), byPredicate=by_kind,
                  solved=sum(r['solved'] for r in rows), assigned=n,
                  reused=sum(r['correctReuse'] for r in rows), reusable=PILOT['reusable'],
                  wrongReuse=sum(r['wrongReuse'] for r in rows), details=rows)
    m = result['micro']
    result['hardErrors'] = m['fp'] + result['wrongReuse']
    result['sampleFloors'] = dict(
        accuracy=(m['precision'] or 0) >= PILOT['precision'] and m['recall'] >= PILOT['recall']
                 and m['f1'] >= PILOT['microF1'] and result['macroF1'] >= PILOT['macroF1'],
        answered=m['tp'] / PILOT['positive'] >= PILOT['minimumKnownDecisionRate'],
        solved=result['solved'] / n >= PILOT['minimumSolvedRate'],
        reuse=result['reused'] / PILOT['reusable'] >= PILOT['minimumReuseRate'],
        noFalseAccepts=m['fp'] == 0, noWrongReuse=result['wrongReuse'] == 0)
    return result


def controls():
    sample = [dict(id=k, active=bool(lines), abstain=not lines, evidence=True, line=next(iter(lines), 0),
                   answer=True, author='one', reviewer='two', reused=bool(lines), reader=True, timely=True)
              for k, lines in LINES.items()]
    full = score(sample)
    assert all(full['sampleFloors'].values())
    for bad in (sample[1:], sample+[sample[0]], [dict(r, reviewer='one') for r in sample],
                [dict(r, evidence=False) for r in sample]):
        try:
            score(bad)
        except AssertionError:
            continue
        raise AssertionError('negative control accepted')
    for change in (dict(line=-1), dict(answer=False), dict(reader=False), dict(timely=False),
                   dict(reused=False), dict(active=True, abstain=False), dict(active=False, abstain=True)):
        result = score([dict(r, **change) for r in sample])
        assert not all(result['sampleFloors'].values())
    return {'positive':1, 'negative':11, 'questions':len(sample), 'expected':full['micro']['tp']}


if __name__ == '__main__':
    data = controls() if sys.argv[1:] == ['--controls'] else score(json.loads(Path(sys.argv[1]).read_bytes()))
    print(json.dumps(data, ensure_ascii=False, indent=2))
