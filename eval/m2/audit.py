"""Collect only public seat artifacts, verify anchored Git bytes, and prepare a masked rubric."""

from functools import lru_cache
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from lab import RUN, OUT, HERE, EXTRA, GROUPS, HIST, GATES, load, base
from common import dump, git, sha
from frozen.score import QUESTIONS, A, B

REPORT = OUT.parent
RUBRIC = REPORT / 'judging'


def read_log(seat):
    return [json.loads(raw) for raw in (seat / 'traffic.jsonl').read_text().splitlines()]


@lru_cache(None)
def source(group, rev, path):
    repo = GROUPS[group]['repo']
    root = Path(os.environ['SALEOR']) if repo == 'saleor/saleor' else Path(os.environ['SAMPLES']) / group
    return git(root, 'show', rev + ':' + path)


def reference_text(read_source=source):
    text = []
    for case, g in GROUPS.items():
        text.append('\n# ' + case + ' ' + g['repo'] + ' ' + g['rev'] + '\n' + g['question'])
        for q in g['questions']:
            text.append(' '.join([case + '.' + q['id'], q['predicate'], q['from'], q['to'], q['question']]))
        for block in g['excerpts']:
            text.append(block['file'])
            original = read_source(case, g['rev'], block['file'])
            assert sha(original) == block['sha256']
            lines = original.decode().splitlines()
            for lo, hi in block['ranges']:
                text.extend(f'{n:4d}  {lines[n - 1]}' for n in range(lo, hi + 1))
    return '\n'.join(text) + '\n'


def verify_quote(case, rev, quote, read_source=source):
    p = quote['file']
    raw = read_source(case, rev, p)
    assert sha(raw) == quote['sha']
    text = raw.decode()
    starts = [0] + [
        m.end() for m in re.finditer(r'\r\n?|\n' if p.endswith('.py') else r'\r\n?|[\n\u2028\u2029]', text)
    ]

    def position(line, col):
        assert 1 <= line <= len(starts) and col > 0
        begin = starts[line - 1]
        end = starts[line] if line < len(starts) else len(text)
        encoded = text[begin:end].encode('utf-16-le')
        assert 2 * (col - 1) <= len(encoded)
        prefix = text[:begin] + encoded[: 2 * (col - 1)].decode('utf-16-le')
        return len(prefix.encode())

    a, b, c, d = quote['span']
    lo, hi = quote['bytes']
    assert position(a, b) == lo < hi == position(c, d)
    assert sha(raw[lo:hi]) == quote['digest']
    return raw[lo:hi].decode()


def archive(arm, name, stages, assignments):
    role = arm + '-' + name
    seat = RUN / role
    dest = REPORT / 'seats' / role
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    log = read_log(seat)
    answers, seconds, idx = {}, 0, 0
    for step in stages:
        data = load(seat / (step + '.json'))
        assert set(data['answer']) == set(assignments[step])
        assert data['stage'] == step and idx + 1 == data['firstCall'] <= data['lastCall']
        for r in log[idx : data['lastCall']]:
            assert r['stage'] == step and data['start'] <= r['start'] <= r['end'] <= data['end']
        assert abs(data['end'] - data['start'] - data['seconds']) < 0.001
        seconds += data['seconds']
        answers[step] = data['answer']
        idx = data['lastCall']
        shutil.copyfile(seat / (step + '.json'), dest / (step + '.json'))
    assert len(log) == idx and all(r['n'] == n + 1 for n, r in enumerate(log))
    shutil.copyfile(seat / 'traffic.jsonl', dest / 'traffic.jsonl')
    max_calls = GATES['budgets']['renewal' if arm in EXTRA else name]
    return answers, dict(
        calls=idx,
        seconds=round(seconds, 3),
        errors=sum(r['exit'] != 0 for r in log),
        timely=idx <= max_calls and seconds <= GATES['budgets']['seconds'],
    )


def collect(arm, read_source=source):
    case = base(arm)
    group = GROUPS[case]
    keys = {r['id']: r for r in group['questions'] if arm not in EXTRA or r['id'] == EXTRA[arm][1]}
    simple = [k for k, q in keys.items() if q['predicate'] != 'summary']
    chain = [k for k in keys if k not in simple]
    assignments = dict(blind=keys, leaf=simple, review=simple, read=keys, summary=chain, confirm=chain)
    aa, author = archive(arm, 'author', ['leaf'] + (['summary'] if chain else []), assignments)
    _, reviewer = archive(arm, 'reviewer', ['blind', 'review'] + (['confirm'] if chain else []), assignments)
    reader = readers = None
    if arm not in EXTRA:
        readers, reader = archive(arm, 'reader', ['read'], assignments)
    roles = dict(author=author, reviewer=reviewer)
    if reader:
        roles['reader'] = reader
    paths = {role: REPORT / 'seats' / (arm + '-' + role) for role in roles}
    assert load(paths['reviewer'] / 'blind.json')['end'] <= load(paths['reviewer'] / 'review.json')['start']
    assert load(paths['author'] / 'leaf.json')['end'] <= load(paths['reviewer'] / 'review.json')['start']
    if chain:
        assert (
            load(paths['reviewer'] / 'review.json')['end'] <= load(paths['author'] / 'summary.json')['start']
        )
        assert (
            load(paths['author'] / 'summary.json')['end'] <= load(paths['reviewer'] / 'confirm.json')['start']
        )
    if reader:
        last = 'confirm' if chain else 'review'
        assert (
            load(paths['reviewer'] / (last + '.json'))['end'] <= load(paths['reader'] / 'read.json')['start']
        )
    final = load(OUT / case / (arm + '-final.json'))
    view, rev = (final['active'][i] for i in ('view', 'revision'))
    assert rev == (HIST[1] if arm in EXTRA else group['rev'])
    for block in group['excerpts']:
        assert sha(read_source(case, rev, block['file'])) == block['sha256']
    if reader:
        assert all(r['view'] == view for r in read_log(paths['reader']))
    rows = [r for r in final['claimList']['items'] if r['author'] == arm + '-author']
    abstain = [r for r in final['abstained']['items'] if r['actor'] == arm + '-author']
    choices = [r['question'] for r in rows] + [r['key'] for r in abstain]
    assert sorted(choices) == sorted(keys), (arm, choices)
    proofs, masked, details = [], {}, []
    for key, q in keys.items():
        label = case + '.' + key
        person = aa['summary' if key in chain else 'leaf'][key]
        proof = next((r for r in rows if r['question'] == key), None)
        active = bool(proof and proof['active'])
        example = dict(
            overview=group['question'],
            question=q,
            revision=rev,
            author=person,
            reader=readers['read'][key] if readers else None,
            referenceA=A[label],
            referenceB=B[label],
        )
        if proof:
            assert proof['variant'] == 'default' and proof['origin'] == 'policy'
            assert proof['evidenceStatus'] == 'valid' and proof['applicability'] == 'current'
            assert all(proof[k] == q[k] for k in ['from', 'to', 'predicate', 'context'])
            if active:
                assert proof['reviewer'] == arm + '-reviewer' and proof['review'] == 'confirmed'
            quotes = proof['evidence']
            raw = [verify_quote(case, rev, e, read_source) for e in quotes]
            assert len(q.get('via', [])) == sum(e['role'] == 'support' for e in quotes)
            assert quotes[-1]['role'] == 'target' and quotes[-1]['file'] == q['to'].split('#')[0]
            subject = next(e for e in quotes if e['role'] == 'subject')
            assert subject['file'] == quotes[0]['file'] == q['from'].split('#')[0]
            assert subject['bytes'][0] <= quotes[0]['bytes'][0] < quotes[0]['bytes'][1] <= subject['bytes'][1]
            proofs.append(dict(question=key, revision=rev, claim=proof['id'], quotes=quotes))
            example['proposal'] = {
                k: proof[k]
                for k in ['id', 'predicate', 'condition', 'reason', 'unknowns', 'requires', 'active']
            }
            example['proposal'].update(site=raw[0], line=quotes[0]['span'][0], file=quotes[0]['file'])
        else:
            example['abstention'] = next(r['reason'] for r in abstain if r['key'] == key)
        masked[label] = example
        citations = set(re.findall(r'c_[\w-]{43}', example['reader'] or '', re.ASCII))
        needs = {proof['id'], *proof['requires']} if active else set()
        reusable = active and proof['id'] in citations
        details.append(
            dict(
                id=label,
                active=active,
                abstain=not proof,
                evidence=bool(proof),
                line=proof['evidence'][0]['span'][0] if proof else None,
                author=arm + '-author',
                reviewer=arm + '-reviewer',
                reused=reusable,
                referencesOK=needs.issubset(citations)
                and citations.issubset({r['id'] for r in rows if r['active']}),
                timely=all(r['timely'] for r in roles.values()),
            )
        )
    dump(OUT / case / (arm + '-audit.json'), dict(details=details, proofs=proofs, roles=roles))
    return masked


if __name__ == '__main__':
    cases = sys.argv[1:] or [*GROUPS, *EXTRA]
    primary, renewals = {}, {}
    for name in cases:
        data = collect(name)
        (renewals if name in EXTRA else primary).update(data)
        print(name, len(data), 'assignments audited')
    if not sys.argv[1:]:
        assert set(primary) == set(QUESTIONS)
        dump(RUBRIC / 'panel.json', primary)
        dump(RUBRIC / 'renewals.json', renewals)
        (RUBRIC / 'source.txt').write_text(reference_text())
        stats = subprocess.check_output(['node', HERE / 'traffic.mjs', REPORT])
        (REPORT / 'traffic.json').write_bytes(stats)
