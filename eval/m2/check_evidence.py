"""Rebuild the masked M2 panel and audit from public evidence, without a model or private signing keys."""

from argparse import ArgumentParser
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory


def documents(root, collect):
    from audit import GROUPS, HIST, source
    from common import sha

    refs = {}
    for case, group in GROUPS.items():
        revisions = {group['rev']}
        if case == 'stock':
            revisions.add(HIST[1])
        for rev in sorted(revisions):
            license_name = 'LICENSE.txt' if case == 'flask' else 'LICENSE'
            files = {block['file']: block['sha256'] for block in group['excerpts']}
            for name, digest in {**files, license_name: None}.items():
                # Only the files enumerated in the frozen rubric can be used as source.
                file = root / 'inputs' / rev / (name if name == license_name else name + '.txt')
                if collect:
                    original = source(case, rev, name)
                    file.parent.mkdir(parents=True, exist_ok=True)
                    if not file.exists():
                        file.write_bytes(original)
                    assert file.read_bytes() == original
                raw = file.read_bytes()
                if digest:
                    assert sha(raw) == digest
                    refs[case, rev, name] = raw
    return lambda case, rev, file: refs[case, rev, file]


def checked_claims(snapshot):
    """Reconcile every signed row with its brief projection before grouping by predicate."""
    page = snapshot['claimList']
    assert 'nextOffset' not in page
    assert all(snapshot[k]['view'] == page['view'] for k in ('coverage', 'check', 'abstained', 'writes'))
    claims, brief = {}, []
    for row in page['items']:
        key = row['id']
        assert key not in claims, ('duplicate claim', key)
        claims[key] = row
        current = row['applicability'] == 'current'
        assert row['applicability'] in ('current', 'stale')
        assert row['evidenceStatus'] == ('valid' if current else 'stale')
        assert row['coverage'] == row['extent']
        expected = current and row['review'] == 'confirmed' and row['extent'] != 'partial'
        assert row['active'] is expected, ('unexpected activity', key)
        if not expected:
            continue
        assert row['reviewer'] and row['reviewer'] != row['author']
        omitted = ('evidence', 'schema', 'site', 'extent', 'task', 'module')
        item = {k: v for k, v in row.items() if k not in omitted}
        item['citations'] = [[e['role'], e['file'], *e['span']] for e in row['evidence']]
        brief.append(item)
    assert snapshot['active'] == dict(page, items=brief), 'active list differs from full claims'
    live = {r['id'] for r in brief}
    assert all(set(r['requires']) <= live for r in brief)
    assert len(snapshot['summaries']) == sum(f['predicate'] == 'summary' for f in claims.values())
    return claims


def wire(root, group, arm, *, opened=None):
    """Link public signed submissions to the published answers and the two independent replays."""
    from audit import read_log, load, EXTRA
    from common import sha, encoded

    stage = ['blind', 'leaf', 'review', 'summary', 'confirm', 'read']
    i = {'jsonB': 1, 'stockAgain': 1, 'jsonAgain': 6}.get(arm, 0)
    folder = root / 'observations' / group
    view = load(folder / f'{i}-initial.json')['active']['view']
    final = load(folder / (arm + '-final.json'))
    claims = {k: f for k, f in checked_claims(final).items() if f['author'] == arm + '-author'}
    skipped = {f['id']: f for f in final['abstained']['items'] if f['actor'] == arm + '-author'}
    replay = load(folder / 'replay.json')[i]
    history = []
    for role in ['author', 'reviewer'] + ([] if arm in EXTRA else ['reader']):
        history.extend(read_log(root / 'seats' / (arm + '-' + role)))
    issued, votes, abstained, payloads, actions = set(), set(), set(), [], []
    for r in sorted(history, key=lambda r: (stage.index(r['stage']), r['n'])):
        assert r['view'] == view
        payloads.append(sha((r['stdout'] + '\0' + r['stderr']).encode()))
        if r['exit'] or r['args'][0] == 'guide' or r['stdout'].startswith('# Invaria'):
            continue
        data = json.loads(r['stdout'])
        if 'receipt' not in data:
            assert data['view'] == view
            continue
        view = data['view']
        assert not data['replayed']
        actions.append(sha(encoded(data)))
        receipt = data['receipt']
        action = receipt['signed']['action']
        if action['kind'] == 'task-open':
            q = action['question']
            assert opened is not None and q['id'] == receipt['key'] and q['id'] not in opened
            opened[q['id']] = (q, receipt['task'])
        elif action['kind'] == 'submit':
            (key,) = receipt['ids']
            (item,) = action['batch']
            assert key not in issued and claims[key]['question'] == action['proposal']['id']
            assert all(claims[key][k] == v for k, v in item.items())
            issued.add(key)
        elif action['kind'] == 'task-abstain':
            key = receipt['task']
            assert key not in abstained and skipped[key]['key'] == action['id']
            assert skipped[key]['reason'] == action['reason']
            abstained.add(key)
        else:
            key = action['id']
            assert key in issued and key not in votes
            states = {'approve': 'confirmed'}
            if opened is not None:
                states.update(reject='rejected', **{'return': 'returned'})
            assert claims[key]['review'] == states[action['kind']]
            assert claims[key]['reviewer'] == receipt['signed']['actor']
            votes.add(key)
    assert issued == votes == claims.keys() and abstained == skipped.keys()
    assert view == final['active']['view']
    assert actions == replay['full']['events'] == replay['incremental']['events']
    if opened is None:
        assert payloads == load(root / 'optimization/read-1/byte-replay.json')[arm]
    return len(payloads), len(actions)


def audit_public(root, tmp, capture):
    # Reuse the original audit in a temporary destination. Only the public
    # allowlisted answers, observations and Git source documents are needed.
    os.environ.update(RUN=str(tmp), REPORT=str(tmp))
    (tmp / 'agent').symlink_to(root / 'seats', target_is_directory=True)
    from audit import HERE, GROUPS, EXTRA, OUT, base, collect, load, reference_text

    get = documents(root, capture)
    subprocess.run(['node', HERE / 'traffic.mjs', root, '--verify-only'], check=True)
    src = root / 'observations'
    originals, renewals = {}, {}
    calls = decisions = 0
    for arm in [*GROUPS, *EXTRA]:
        case = base(arm)
        (OUT / case).mkdir(parents=True, exist_ok=True)
        name = arm + '-final.json'
        shutil.copyfile(src / case / name, OUT / case / name)
        (renewals if arm in EXTRA else originals).update(collect(arm, get))
        proof = arm + '-audit.json'
        assert (OUT / case / proof).read_bytes() == (src / case / proof).read_bytes()
        n, m = wire(root, case, arm)
        calls += n
        decisions += m
    for case in GROUPS:
        for index, _ in enumerate(load(src / case / 'replay.json')):
            checked_claims(load(src / case / f'{index}-initial.json'))
        for path in (src / case).glob('*-leaves.json'):
            checked_claims(load(path))
        assert (src / case / 'replay.json').read_bytes() == (
            root / 'optimization/replay' / case / 'replay.json'
        ).read_bytes()
    panel = root / 'judging'
    assert originals == load(panel / 'panel.json') and renewals == load(panel / 'renewals.json')
    assert reference_text(get).encode() == (panel / 'source.txt').read_bytes()
    print(
        f'{calls} visible responses, {decisions} signed actions, {len(originals)} tasks, {len(renewals)} renewals verified.'
    )


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument(
        '--capture', action='store_true', help='Collect public input files from trusted Git objects'
    )
    args = parser.parse_args()
    with TemporaryDirectory() as tmp:
        audit_public(args.report.resolve(), Path(tmp), args.capture)
