"""Build a PostgreSQL catalog from the pinned migrations, never from application data."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

from saleor_env import root, repo, pin, check_tree, prepare
from saleor_database import postgres

def write_gzip(file, data):
    payload = json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    file.write_bytes(gzip.compress(payload, mtime=0))

def schema_proof():
    from django.db import connection
    from django.core.management import call_command
    from django.apps import apps
    print("Applying Saleor migrations to a new local cluster", flush=True)
    call_command("migrate", verbosity=0, interactive=False)
    tables = sorted([m._meta.db_table for m in apps.get_models(include_auto_created=True)
                     if m.__module__.startswith("saleor.") and not m._meta.proxy])
    queries = json.loads(subprocess.check_output(["node", "--input-type=module", "-e",
      "import {workbenchSQL} from './lib/workbench.mjs';import{readFileSync}from'node:fs';"
      "console.log(JSON.stringify(JSON.parse(readFileSync(0,'utf8')).map(t=>workbenchSQL('postgres',t))))"],
      input=json.dumps(tables).encode(), cwd=root))
    result = {}
    with connection.cursor() as c:
        c.execute('SELECT current_setting(%s)', ['server_version'])
        version=c.fetchone()[0]
        c.execute("SELECT COUNT(*) FROM django_migrations")
        applied=c.fetchone()[0]
        for name,sql in zip(tables,queries,strict=True):
            c.execute(sql)
            cols=[item.name for item in c.description]
            raw=c.fetchall()
            if not raw:
                raise RuntimeError("Missing migrated table "+name)
            result[name]={"columns":cols,"rows":[dict(zip(cols,row,strict=True)) for row in raw],"truncated":False}
    write_gzip(root/"vendor/saleor-postgres.json.gz", {"pin":pin,"engine":"PostgreSQL "+version,"migrations":applied,
        "tables":result,"queryHash":hashlib.sha256("\n".join(queries).encode()).hexdigest()})
    print("Captured",len(tables),"tables after",applied,"migrations",flush=True)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--pg-bin",required=True)
    args=parser.parse_args()
    check_tree()
    with postgres(args.pg_bin) as url:
        prepare(database=url,tests=True)
        import django
        django.setup()
        import saleor.urls  # load the GraphQL types before migration imports, as manage.py does
        from django.db import connections
        try:
            schema_proof()
        finally:
            connections.close_all()

if __name__=="__main__":
    main()
