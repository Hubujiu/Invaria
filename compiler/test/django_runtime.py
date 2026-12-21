"""Trusted fixtures only. Never executed by extract/check/pr."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import sys
from threading import Barrier

scenario = sys.argv[1]
sys.path[:0] = [str(Path.cwd() / name) for name in ('deps', 'src')]
import django
from django.conf import settings

settings.configure(
    INSTALLED_APPS=[],
    DATABASES={'default': {
        'ENGINE': 'django.db.backends.sqlite3', 'NAME': Path.cwd() / (scenario+'.sqlite3'),
        'OPTIONS': {'timeout': 15},
    }},
    SECRET_KEY='test-only',
    DEBUG=True,
)
django.setup()
from django.db import connection, connections
from ledger.models import Stock
from catalog.available import Available
from orders.checkout import Checkout

with connection.schema_editor() as editor:
    editor.create_model(Stock)
Stock.objects.create(sku='tea', quantity=12)
assert Available('tea') == 12
start = len(connection.queries)
success = Checkout('tea', 3)
queries = connection.queries[start:]
after = Available('tea')
report = dict(scenario=scenario, django=django.get_version(), sqlite=sqlite3.sqlite_version,
              initial=12, success=success, after=after, sql=[x['sql'] for x in queries])
if scenario == 'direct':
    assert not success and after == 0
elif scenario == 'privateCall':
    assert success and after == 9
    assert Checkout('tea', -2)
    report['afterNegative'] = Available('tea')
    assert report['afterNegative'] == 11
elif scenario == 'uncertain':
    assert success and after == 9
    # The same dynamic selector really can dispatch to the QuerySet writer.
    # Reserve refuses the negative quantity, but the bypass has already run.
    assert not Checkout('tea', -1)
    report['rowsAfterNegative'] = Stock.objects.filter(pk='tea').count()
    assert report['rowsAfterNegative'] == 0
else:
    assert success and after == 9
    assert not any(Checkout('tea', n) for n in [0, -1, 10])
    assert not Checkout('absent', 1)
    assert Available('tea') == 9

if scenario == 'good':
    assert len(queries) == 1 and queries[0]['sql'].startswith('UPDATE ')
    Stock.objects.create(sku='last', quantity=12)
    barrier = Barrier(8, timeout=15)

    def compete(_):
        try:
            barrier.wait()
            return [Checkout('last', 1) for _ in range(4)]
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=8) as pool:
        accepted = sum(sum(worker) for worker in pool.map(compete, range(8)))
    final = Available('last')
    report['concurrent'] = dict(workers=8, initial=12, requests=32, accepted=accepted, final=final)
    assert accepted == 12 and final == 0
connections.close_all()
print(json.dumps(report, sort_keys=True))
