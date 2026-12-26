"""Preserve both unseeded allocation trials. Advance copies, replay from zero and compare."""

from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import sys
from tempfile import TemporaryDirectory

import lab
import replay
from check_evidence import checked_claims
from common import dump
from lab import load, HIST, GROUPS, RUN

ROOT = lab.OUT.parent
ARMS = ('north', 'south')


def collect(name, work):
    GROUPS[name] = GROUPS['stock']
    out = ROOT / name / 'observations' / name
    dest = ROOT / name / 'rollback'
    assert not dest.exists()
    # Snapshot an already approved database before doing anything to its copy.
    session = load(RUN / name / 'session.json')
    db = work / 'copy'
    db.mkdir()
    with (
        closing(lab.client(session).open()) as original,
        closing(sqlite3.connect(db / 'index.sqlite')) as clone,
    ):
        original.backup(clone)
    assert session['step'] == 0 and session['rev'] == HIST[0]
    before = load(out / (name + '-final.json'))
    assert session['view'] == before['active']['view']
    lab.RUN = work / 'isolated'
    lab.OUT = replay.OUT = work / 'observations'
    dump(lab.RUN / name / 'session.json', dict(session, db=str(db)))
    for i in range(1, len(HIST)):
        lab.enter(name, i)
    # replay.RUN retains the initial data and local keys, with no writes to the original session.
    for filename in ('0-sync.json', '0-initial.json', name + '-final.json'):
        shutil.copyfile(out / filename, lab.OUT / name / filename)
    replay.replay(name, work / 'fresh')
    assert load(RUN / name / 'session.json') == session
    dest.mkdir()
    for f in (lab.OUT / name).glob('*.json'):
        if not (out / f.name).exists() or f.name == 'replay.json':
            shutil.copyfile(f, dest / f.name)


def check(name):
    out = ROOT / name / 'observations' / name
    dest = ROOT / name / 'rollback'
    rows = load(dest / 'replay.json')
    assert rows[:1] == load(out / 'replay.json')
    assert [r['rev'] for r in rows] == HIST
    original = load(out / (name + '-final.json'))
    ids = {r['id'] for r in checked_claims(original).values() if r['active']}
    assert original['check']['truth'] == 'FALSE' and len(ids) >= 3
    for i, row in enumerate(rows):
        assert row['index'] == i and row['full'] == row['incremental'] and row['noopParsed'] == 0
        if i == 0:
            continue
        assert not row['full']['events']
        state = load(dest / f'{i}-initial.json')
        sync = load(dest / f'{i}-sync.json')['result']
        ref = load(ROOT / 'observations/stock' / f'{i}-sync.json')['result']
        for k in ['files', 'parsed', 'symbols', 'revision', 'snapshot']:
            assert sync[k] == ref[k], (i, k)
        assert sync['revision'] == HIST[i] and sync['stale'] == (len(ids) if i == 1 else 0)
        assert not state['active']['items'] and not state['writes']['edges']
        assert state['check']['truth'] == 'UNKNOWN' and state['trace'][3]['exit'] == 3
        assert sync['view'] == state['check']['view'] == state['claimList']['view']
        (summary,) = state['summaries']
        assert summary['effects']['total'] == 0
        assert summary['export']['graph']['pathTruth'] == 'UNKNOWN'
        facts = checked_claims(state).values()
        assert {r['id'] for r in facts} == ids
        assert all(
            r['review'] == 'confirmed'
            and r['applicability'] == 'stale'
            and r['reasons'] == ['config']
            and not r['active']
            for r in facts
        )
    print(name, len(rows), 'states', len(ids), 'configuration withdrawals, no revival')


if __name__ == '__main__':
    if sys.argv[1:]:
        _, op, name = sys.argv
        assert op == '--collect' and name in ARMS
        with TemporaryDirectory() as tmp:
            collect(name, Path(tmp))
        check(name)
    else:
        for name in ARMS:
            check(name)
