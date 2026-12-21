"""Execution oracle for *only* the locked, trusted test fixture."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import sys
from threading import Barrier

# Run under python -ISB. The test creates these two directories and installs
# only hash-locked wheels and the reviewed application fixture.
sys.path[:0] = [str(Path.cwd() / name) for name in ('deps', 'src')]
# ruff: noqa: E402
import sqlalchemy as sa
from ledger.models import Base, Stock, engine
from catalog.lookup import Available
from orders.checkout import Checkout
import checks

Base.metadata.create_all(engine)
table = Stock.__table__
events = []


def capture(conn, cursor, stmt, params, ctx, many):
    events.append(' '.join(stmt.split()))


def reset():
    with engine.begin() as db:
        db.execute(table.delete())
        db.execute(table.insert(), {'sku': 'tea', 'quantity': 12})


records = []
for case in json.load(sys.stdin):
    reset()
    events.clear()
    sa.event.listen(engine, 'before_cursor_execute', capture)
    try:
        getattr(checks, case['id'])()
    finally:
        sa.event.remove(engine, 'before_cursor_execute', capture)
    with engine.connect() as db:
        left = db.scalar(sa.select(table.c.quantity).where(table.c.sku == 'tea'))
    operations = ' '.join(row.split()[0] for row in events)
    assert (operations, left) == (case['operations'], case['left']), (case, events, left)
    records.append(dict(id=case['id'], sql=list(events), remaining=left))

reset()
assert Available('tea') == 12
assert Checkout('tea', 3) and Available('tea') == 9
assert not any(Checkout('tea', n) for n in (0, -1, 10))
assert not Checkout('missing', 1)
assert Available('tea') == 9
reset()
start = Barrier(8)


def submit(i):
    if i < 8:
        start.wait(timeout=15)
    return Checkout('tea', 1)


with ThreadPoolExecutor(max_workers=8) as pool:
    accepted = sum(pool.map(submit, range(32)))
assert accepted == 12 and Available('tea') == 0
print(
    json.dumps(
        dict(
            sqlalchemy=sa.__version__,
            sqlite=sqlite3.sqlite_version,
            records=records,
            concurrent=dict(
                workers=8,
                requests=32,
                initial=12,
                accepted=accepted,
                rejected=32 - accepted,
                left=Available('tea'),
            ),
        )
    )
)
