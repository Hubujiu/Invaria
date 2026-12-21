"""Trace real SQLite activity from the trusted aiosqlite fixtures only."""

import asyncio
import json
from pathlib import Path
import sqlite3
import sys

sys.path[:0] = [str(Path.cwd().parent / 'deps'), str(Path.cwd())]
import aiosqlite  # noqa: E402 - from the isolated wheel installation only
import async_db  # noqa: E402 - generated from the reviewed fixtures above


async def forward(job):
    return await job


async def main(cases, update, method, filename):
    connect = sqlite3.connect
    statements, records = [], []

    def trace(statement):
        text = ' '.join(statement.split()).removesuffix(';')
        if text.split()[0].upper() not in {'BEGIN', 'ROLLBACK', 'COMMIT'}:
            statements.append(text)

    def observed(*args, **kwargs):
        connection = connect(*args, **kwargs)
        connection.set_trace_callback(trace)
        return connection

    audit = connect(filename)
    audit.execute('CREATE TABLE warehouse_stock(sku TEXT PRIMARY KEY,quantity INTEGER NOT NULL)')
    # Set up the trace on the worker's connection, outside the analyzed code.
    sqlite3.connect = observed
    try:
        for name in cases:
            with audit:
                audit.execute('DELETE FROM warehouse_stock')
                audit.execute("INSERT INTO warehouse_stock VALUES('tea',12)")
            statements.clear()
            await getattr(async_db, name)(forward, update, method, filename)
            row = audit.execute("SELECT quantity FROM warehouse_stock WHERE sku='tea'").fetchone()
            records.append(
                dict(
                    id=name,
                    sql=statements.copy(),
                    remaining=row[0] if row else None,
                    operation=' '.join(s.split()[0].upper() for s in statements),
                )
            )
    finally:
        sqlite3.connect = connect
        audit.close()
    print(json.dumps(dict(sqlite=sqlite3.sqlite_version, aiosqlite=aiosqlite.__version__, records=records)))


asyncio.run(main(**json.load(sys.stdin)))
