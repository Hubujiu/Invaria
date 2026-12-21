"""Run only repository-authored async probes with the pinned async driver."""

import asyncio
import json
from pathlib import Path
import sqlite3
import sys

sys.path[:0] = [str(Path.cwd().parent / 'deps'), str(Path.cwd() / 'src')]
# ruff: noqa: E402
import aiosqlite
import sqlalchemy as sa
import async_checks as probes
from inventory import api
from orders import checkout
from ledger.models import Base, Stock, engine


async def forward(job):
    return await job


async def run(cases, callers):
    Base.metadata.create_all(engine)
    records = []
    chains = []
    stmts = []

    def capture(conn, cursor, statement, params, context, many):
        stmts.append(' '.join(statement.split()))

    target = probes.pool.sync_engine
    sa.event.listen(target, 'before_cursor_execute', capture)
    sa.event.listen(api.pool.sync_engine, 'before_cursor_execute', capture)
    try:
        for case in cases:
            with engine.begin() as conn:
                conn.execute(Stock.__table__.delete())
                conn.execute(Stock.__table__.insert(), {'sku': 'tea', 'quantity': 12})
            stmts.clear()
            await getattr(probes, case['id'])(forward)
            with engine.connect() as conn:
                remaining = conn.scalar(sa.select(Stock.quantity).where(Stock.sku == 'tea'))
            observed = ' '.join(s.split()[0] for s in stmts)
            assert (observed, remaining) == (case['operations'], case['left']), (case, stmts, remaining)
            records.append(dict(id=case['id'], sql=stmts.copy(), remaining=remaining))
        for case in callers:
            with engine.begin() as conn:
                conn.execute(Stock.__table__.update().values(quantity=12))
            stmts.clear()
            await getattr(checkout, 'checkout_' + case['id'])(forward)
            with engine.connect() as conn:
                remaining = conn.scalar(sa.select(Stock.quantity).where(Stock.sku == 'tea'))
            assert all(s.startswith('UPDATE warehouse_stock ') for s in stmts), stmts
            assert remaining == (11 if case['runs'] else 12)
            chains.append(dict(id=case['id'], sql=stmts.copy(), remaining=remaining))
    finally:
        sa.event.remove(target, 'before_cursor_execute', capture)
        sa.event.remove(api.pool.sync_engine, 'before_cursor_execute', capture)
        await api.pool.dispose()
        await probes.pool.dispose()
        engine.dispose()

    print(
        json.dumps(
            dict(
                sqlalchemy=sa.__version__,
                aiosqlite=aiosqlite.__version__,
                sqlite=sqlite3.sqlite_version,
                records=records,
                callers=chains,
            )
        )
    )


asyncio.run(run(**json.load(sys.stdin)))
