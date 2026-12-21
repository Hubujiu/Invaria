"""Trusted, isolated stdin/stdout adapter. Do not import or run the input project."""
import hashlib
import json
import sys
from pathlib import Path

here = Path(__file__).resolve().parent
lock = here.parent / "analysis.lock"
version = hashlib.sha256(lock.read_bytes()).hexdigest()[:16]
deps = here.parents[2] / ".invaria" / sys.implementation.cache_tag / version
if not deps.is_dir():
    sys.exit("Missing pinned analyzers. Run python3 -I compiler/setup.py from the trusted checkout.")
sys.path[:0] = [str(here), str(deps)]
profile = sys.argv[1]
if profile == "clang":
    from clang_facts import extract
elif profile == "cgo":
    from cgo_declarations import extract
elif profile == "sql" or profile == "sql-batch":
    from sql_facts import extract as schema, queries
    def extract(name, data):
        return schema(data) if name == 'sql' else queries(data)
else:
    from syntax import extract

print(json.dumps(extract(profile, json.load(sys.stdin)), ensure_ascii=False))
